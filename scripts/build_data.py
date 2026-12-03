#!/usr/bin/env python3
"""Build dashboard data from Polymarket US (Polymarket Exchange) daily reports.

Sources (the two report listing pages load these manifests in the browser):
  - Daily Market Report: https://www.polymarketexchange.com/daily-market-report.html
      manifest: /files/daily-market-report/manifest.json
      CSV per business date with per-contract volume, open interest, description.
  - Time & Sales:        https://www.polymarketexchange.com/time-and-sales.html
      manifest: /files/time-and-sales/manifest.json
      CSV per business date with every trade (time, symbol, price, quantity).

The two files for the same filename date cover the same trading session
(17:00 ET to 17:00 ET), so they join on Symbol:
  - contract volume  = DMR Trade + Block + EFP + EFR + Threshold + Other volume
  - dollar volume    = sum(Last Price * Last Quantity) over Time & Sales trades
  - trades / VWAP / last price come from Time & Sales.

Output:
  <out>/markets.json          columnar traded contracts, sorted by $ volume
  <out>/details/NN.json       64 shards (FNV-1a of group key) with, per market
                              group, every leg's full Daily Market Report fields
                              plus its Time & Sales tape (most recent 200 trades,
                              30-minute bars when truncated). Legs are inferred
                              by grouping symbols that share a prefix (see
                              group_key): the reports carry no market ID.

Usage:
  python3 scripts/build_data.py --out _site/data
  python3 scripts/build_data.py --out data --date 2026-12-01
  python3 scripts/build_data.py --out data --skip-ts            # DMR only
  python3 scripts/build_data.py --out data --dmr-file a.csv --ts-file b.csv
"""
from __future__ import annotations

import argparse
import csv
import io
import json
import re
import sys
import urllib.request
from collections import deque
from datetime import date, datetime, timezone
from pathlib import Path

BASE = "https://www.polymarketexchange.com"
DMR_MANIFEST = BASE + "/files/daily-market-report/manifest.json"
TS_MANIFEST = BASE + "/files/time-and-sales/manifest.json"
DMR_DIR = BASE + "/files/daily-market-report/"
TS_DIR = BASE + "/files/time-and-sales/"
USER_AGENT = "pm-scope-dashboard/1.0 (+https://github.com/chrislin9/pm-scope)"

DMR_VOLUME_COLUMNS = (
    "Trade Volume",
    "Block Volume",
    "Exchange for Physical Volume",
    "Exchange for Risk Volume",
    "Threshold Volume",
    "Other Volume",
)

DATE_IN_FILENAME = re.compile(r"^(\d{4})(\d{2})(\d{2})-")
DATE_ANYWHERE = re.compile(r"\d{4}-\d{2}-\d{2}")

DEFAULT_TAPE_CAP = 200       # most-recent trades stored per leg in detail shards
DEFAULT_DETAIL_SHARDS = 64
BAR_MS = 30 * 60 * 1000      # 30-minute bars, emitted only for truncated tapes
EPOCH_ORDINAL = date(1970, 1, 1).toordinal()


def log(*args):
    print(*args, file=sys.stderr, flush=True)


def open_url(url: str, timeout: int = 120):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    return urllib.request.urlopen(req, timeout=timeout)


def fetch_json(url: str) -> dict:
    with open_url(url, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8"))


def file_business_date(filename: str) -> str | None:
    """'20261201-daily-market-report.csv' -> '2026-12-01'."""
    m = DATE_IN_FILENAME.match(filename or "")
    if not m:
        return None
    return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"


def compact_date(iso_date: str) -> str:
    return iso_date.replace("-", "")


def pick_file(files: list[dict], want_date: str | None) -> dict | None:
    """Pick the manifest entry for want_date (ISO), else the newest dated entry."""
    dated = [f for f in files if file_business_date(f.get("filename", ""))]
    if not dated:
        return None
    dated.sort(key=lambda f: f["filename"], reverse=True)
    if want_date:
        for f in dated:
            if file_business_date(f["filename"]) == want_date:
                return f
        return None
    return dated[0]


def latest_date(files: list[dict]) -> str | None:
    dates = [file_business_date(f.get("filename", "")) for f in files]
    dates = [d for d in dates if d]
    return max(dates) if dates else None


def parse_float(value) -> float:
    try:
        return float(str(value).strip() or 0)
    except (TypeError, ValueError):
        return 0.0


def group_key(symbol: str) -> str:
    """Infer the market a contract belongs to: legs share a symbol prefix.

    The exchange reports have no market/event ID, so legs are grouped by
    dropping the final leg token after the first YYYY-MM-DD in the symbol:
      tec-mls-winner-2026-11-07-laf        -> tec-mls-winner-2026-11-07
      tsc-nba-bos-dal-2026-11-30-219pt5    -> tsc-nba-bos-dal-2026-11-30 (line ladder)
      astatc-...-td-bucirv-gte1            -> astatc-...-td-bucirv
    Symbols ending at the date (moneylines), time-window contracts
    (suffix 0545z), doubleheader games (dh2), and dateless symbols
    (crossd-* combos) are their own single-contract group.
    """
    m = DATE_ANYWHERE.search(symbol)
    if not m:
        return symbol
    prefix, suffix = symbol[: m.end()], symbol[m.end():]
    if not suffix:
        return symbol
    body = suffix[1:] if suffix.startswith("-") else suffix
    if DATE_ANYWHERE.fullmatch(body):
        return prefix
    toks = body.split("-")
    if len(toks) == 1:
        t = toks[0]
        if re.fullmatch(r"\d{4}z", t) or re.fullmatch(r"dh\d+", t):
            return symbol
        return prefix
    if len(toks) >= 3 and DATE_ANYWHERE.fullmatch("-".join(toks[-3:])):
        keep = toks[:-3]
    else:
        keep = toks[:-1]
    return prefix + ("-" + "-".join(keep) if keep else "")


def fnv1a_32(text: str) -> int:
    """FNV-1a 32-bit over UTF-8 bytes. Mirrored in assets/app.js for shard lookup."""
    h = 0x811C9DC5
    for b in text.encode("utf-8"):
        h ^= b
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def shard_index(group: str, shards: int) -> int:
    return fnv1a_32(group) % shards


_ts_base_cache: dict[str, int] = {}


def parse_ts_ms(value: str) -> int | None:
    """Parse a Time & Sales timestamp to epoch milliseconds (fast path).

    Format: 2026-12-01T17:00:00.074403055-05:00 (fraction may be absent or
    up to nanosecond digits; milliseconds are kept). Falls back to
    datetime.fromisoformat for unexpected shapes.
    """
    try:
        # value[0:10]=date, [11:19]=HH:MM:SS, offset is the last 6 chars.
        offset = value[-6:]
        cache_key = value[:10] + offset
        base = _ts_base_cache.get(cache_key)
        if base is None:
            y, mo, d = int(value[0:4]), int(value[5:7]), int(value[8:10])
            sign = 1 if offset[0] == "+" else -1
            off_s = sign * (int(offset[1:3]) * 3600 + int(offset[4:6]) * 60)
            base = ((date(y, mo, d).toordinal() - EPOCH_ORDINAL) * 86400 - off_s) * 1000
            _ts_base_cache[cache_key] = base
        secs = int(value[11:13]) * 3600 + int(value[14:16]) * 60 + int(value[17:19])
        ms = 0
        if len(value) > 19 and value[19] == ".":
            frac = value[20:-6]
            ms = int((frac + "000")[:3])
        return base + secs * 1000 + ms
    except (ValueError, IndexError):
        try:
            return int(datetime.fromisoformat(value).timestamp() * 1000)
        except ValueError:
            return None


def parse_dmr(text_stream) -> dict:
    """Parse a Daily Market Report CSV, keeping every column for every row.

    Returns traded contracts (volume > 0) for the markets list plus all
    contracts (including zero-volume legs) for the detail shards.
    """
    reader = csv.DictReader(text_stream)
    required = {"Symbol", "Description", "Business Date"}
    if not reader.fieldnames or not required.issubset(set(reader.fieldnames)):
        raise ValueError(f"Unexpected DMR columns: {reader.fieldnames}")
    contracts: dict[str, dict] = {}
    all_contracts: dict[str, dict] = {}
    total_rows = 0
    duplicates = 0
    business_dates = set()
    for row in reader:
        total_rows += 1
        symbol = (row.get("Symbol") or "").strip()
        if not symbol:
            continue
        business_dates.add((row.get("Business Date") or "").strip())
        volumes = [parse_float(row.get(col)) for col in DMR_VOLUME_COLUMNS]
        record = {
            "description": (row.get("Description") or "").strip(),
            "maturityDate": (row.get("Maturity Date") or "").strip(),
            "maturityTime": (row.get("Maturity Time") or "").strip(),
            "strikePrice": (row.get("Strike Price") or "").strip(),
            "reportId": (row.get("Report ID") or "").strip(),
            "openInterest": parse_float(row.get("Open Interest")),
            "contractVolume": sum(volumes),
            "volumes": volumes,
            "bidRange": [parse_float(row.get("Low Bid Price")), parse_float(row.get("High Bid Price"))],
            "offerRange": [parse_float(row.get("Low Offer Price")), parse_float(row.get("High Offer Price"))],
            "tradeRange": [parse_float(row.get("Low Trade Price")), parse_float(row.get("High Trade Price"))],
            "settlementPrice": parse_float(row.get("Settlement Price")),
        }
        if symbol in all_contracts:
            duplicates += 1
        all_contracts[symbol] = record
        if record["contractVolume"] > 0:
            contracts[symbol] = record
    return {
        "contracts": contracts,
        "allContracts": all_contracts,
        "totalRows": total_rows,
        "duplicateSymbols": duplicates,
        "businessDates": sorted(d for d in business_dates if d),
    }


def aggregate_ts(text_stream, tape_cap: int = DEFAULT_TAPE_CAP) -> dict:
    """Aggregate a Time & Sales CSV into per-symbol stats + capped trade tape.

    Per-symbol entry layout:
      [qty, dollar, count, lastPrice, firstMs, lastMs, hi, lo, biggest, tape, bars]
      biggest = (ms, price, qty) of the largest-$ trade
      tape    = deque of (ms, price, qty), most recent tape_cap trades
      bars    = {bucketStartMs: [open, high, low, close, dollar, count]}
    """
    reader = csv.reader(text_stream)
    header = next(reader, None)
    if not header or [h.strip() for h in header[:4]] != [
        "Transaction Time", "Symbol", "Last Price", "Last Quantity"
    ]:
        raise ValueError(f"Unexpected Time & Sales header: {header}")
    agg: dict[str, list] = {}
    trade_count = 0
    bad_rows = 0
    first_time = last_time = None
    for row in reader:
        if len(row) < 4:
            bad_rows += 1
            continue
        try:
            price = float(row[2])
            qty = float(row[3])
        except ValueError:
            bad_rows += 1
            continue
        symbol = row[1].strip()
        if not symbol:
            bad_rows += 1
            continue
        ms = parse_ts_ms(row[0])
        if ms is None:
            bad_rows += 1
            continue
        trade_count += 1
        if first_time is None:
            first_time = row[0]
        last_time = row[0]
        dollar = price * qty
        entry = agg.get(symbol)
        if entry is None:
            tape = deque(maxlen=tape_cap)
            tape.append((ms, price, qty))
            agg[symbol] = [qty, dollar, 1, price, ms, ms, price, price,
                           (ms, price, qty), tape, {(ms // BAR_MS) * BAR_MS: [price, price, price, price, dollar, 1]}]
            continue
        entry[0] += qty
        entry[1] += dollar
        entry[2] += 1
        entry[3] = price
        entry[5] = ms
        if price > entry[6]:
            entry[6] = price
        if price < entry[7]:
            entry[7] = price
        if dollar > entry[8][1] * entry[8][2]:
            entry[8] = (ms, price, qty)
        entry[9].append((ms, price, qty))
        bucket = (ms // BAR_MS) * BAR_MS
        bar = entry[10].get(bucket)
        if bar is None:
            entry[10][bucket] = [price, price, price, price, dollar, 1]
        else:
            if price > bar[1]:
                bar[1] = price
            if price < bar[2]:
                bar[2] = price
            bar[3] = price
            bar[4] += dollar
            bar[5] += 1
    return {
        "bySymbol": agg,
        "tradeCount": trade_count,
        "badRows": bad_rows,
        "firstTime": first_time,
        "lastTime": last_time,
    }


def join_markets(dmr: dict, ts: dict | None) -> tuple[list[dict], int, int]:
    """Join DMR contracts with Time & Sales aggregates on symbol."""
    ts_by_symbol = ts["bySymbol"] if ts else {}
    markets = []
    dmr_only = 0
    for symbol, rec in dmr["contracts"].items():
        ts_entry = ts_by_symbol.get(symbol)
        if ts_entry is None:
            dmr_only += 1
            markets.append({
                "symbol": symbol,
                "description": rec["description"],
                "maturityDate": rec["maturityDate"],
                "openInterest": rec["openInterest"],
                "contractVolume": rec["contractVolume"],
                "dollarVolume": None,
                "trades": 0,
                "vwap": None,
                "lastPrice": None,
                "settlementPrice": rec["settlementPrice"],
            })
            continue
        qty, dollar, count, last_price = ts_entry[0], ts_entry[1], ts_entry[2], ts_entry[3]
        markets.append({
            "symbol": symbol,
            "description": rec["description"],
            "maturityDate": rec["maturityDate"],
            "openInterest": rec["openInterest"],
            "contractVolume": rec["contractVolume"],
            "dollarVolume": dollar,
            "trades": count,
            "vwap": (dollar / qty) if qty > 0 else None,
            "lastPrice": last_price,
            "settlementPrice": rec["settlementPrice"],
        })
    # Highest dollar volume first; rows without a dollar volume go last by contracts.
    markets.sort(key=lambda m: (
        m["dollarVolume"] is None,
        -(m["dollarVolume"] if m["dollarVolume"] is not None else -1),
        -m["contractVolume"],
    ))
    ts_only = len(set(ts_by_symbol) - set(dmr["contracts"])) if ts else 0
    return markets, dmr_only, ts_only


def to_columnar(markets: list[dict]) -> dict:
    """Compact columnar encoding so the browser downloads one small gzipped file."""
    def r2(v):
        return None if v is None else round(float(v), 2)

    def r4(v):
        return None if v is None else round(float(v), 4)

    return {
        "s": [m["symbol"] for m in markets],
        "d": [m["description"] for m in markets],
        "m": [m["maturityDate"] for m in markets],
        "oi": [r2(m["openInterest"]) for m in markets],
        "cv": [r2(m["contractVolume"]) for m in markets],
        "dv": [r2(m["dollarVolume"]) for m in markets],
        "n": [m["trades"] for m in markets],
        "vw": [r4(m["vwap"]) for m in markets],
        "lp": [r4(m["lastPrice"]) for m in markets],
        "sp": [r4(m["settlementPrice"]) for m in markets],
    }


def assign_groups(markets: list[dict], all_contracts: dict) -> tuple[list[str], list[int], list[int]]:
    """Group-index every traded market row.

    Returns (group keys, per-row group index, per-group total leg count
    including zero-volume legs from the full Daily Market Report).
    """
    group_sizes: dict[str, int] = {}
    for symbol in all_contracts:
        g = group_key(symbol)
        group_sizes[g] = group_sizes.get(g, 0) + 1
    groups: list[str] = []
    index_of: dict[str, int] = {}
    per_row: list[int] = []
    for m in markets:
        g = group_key(m["symbol"])
        idx = index_of.get(g)
        if idx is None:
            idx = len(groups)
            index_of[g] = idx
            groups.append(g)
        per_row.append(idx)
    sizes = [group_sizes.get(g, 1) for g in groups]
    return groups, per_row, sizes


def _clean_num(v):
    """Round a float for compact JSON without losing reported precision."""
    f = float(v)
    return int(f) if f.is_integer() and abs(f) < 1e15 else round(f, 6)


def leg_detail(symbol: str, rec: dict, ts_entry, traded: bool) -> dict:
    """Detail-shard record for one leg: extra DMR columns + Time & Sales tape.

    Fields already in markets.json (description, open interest, ...) are only
    repeated under "base" for zero-volume legs, which the markets list omits.
    Keys: rid=Report ID, mt=Maturity Time, k=Strike Price, vol=[Trade, Block,
    EFP, EFR, Threshold, Other], bid/off/trp = [low, high] price ranges.
    Tape: n=total trades, qv/dv=Time & Sales qty/$ volume, f/l=first/last ms,
    hi/lo price extremes, big=[ms,price,qty] largest trade, t0=first stored ms,
    dt/p/q stored-trade columns (ms offset, price, qty), bars (truncated only).
    """
    leg = {
        "rid": rec["reportId"],
        "mt": rec["maturityTime"],
        "k": rec["strikePrice"],
        "vol": [_clean_num(v) for v in rec["volumes"]],
        "bid": [_clean_num(v) for v in rec["bidRange"]],
        "off": [_clean_num(v) for v in rec["offerRange"]],
        "trp": [_clean_num(v) for v in rec["tradeRange"]],
    }
    if not traded:
        leg["base"] = {
            "d": rec["description"],
            "m": rec["maturityDate"],
            "oi": _clean_num(rec["openInterest"]),
            "cv": _clean_num(rec["contractVolume"]),
            "sp": _clean_num(rec["settlementPrice"]),
        }
    if ts_entry is not None:
        qty, dollar, count = ts_entry[0], ts_entry[1], ts_entry[2]
        tape_list = list(ts_entry[9])
        t0 = tape_list[0][0] if tape_list else ts_entry[4]
        tape = {
            "n": count,
            "qv": _clean_num(qty),
            "dv": round(dollar, 2),
            "f": ts_entry[4],
            "l": ts_entry[5],
            "hi": _clean_num(ts_entry[6]),
            "lo": _clean_num(ts_entry[7]),
            "big": [ts_entry[8][0], _clean_num(ts_entry[8][1]), _clean_num(ts_entry[8][2])],
            "t0": t0,
            "dt": [t[0] - t0 for t in tape_list],
            "p": [_clean_num(t[1]) for t in tape_list],
            "q": [_clean_num(t[2]) for t in tape_list],
        }
        if count > len(tape_list):
            bars = sorted(ts_entry[10].items())
            b0 = bars[0][0]
            tape["bars"] = {
                "t0": b0,
                "b": [[(b - b0) // 60000, _clean_num(v[0]), _clean_num(v[1]), _clean_num(v[2]),
                       _clean_num(v[3]), round(v[4], 2), v[5]] for b, v in bars],
            }
        leg["tape"] = tape
    return leg


def build_details(dmr: dict, ts: dict | None, shards: int) -> tuple[dict, dict]:
    """Build detail shards: {shardIndex: {groupKey: {"legs": {symbol: leg}}}}."""
    ts_by_symbol = ts["bySymbol"] if ts else {}
    traded = dmr["contracts"]
    out: dict[int, dict] = {}
    stored_trades = 0
    truncated_symbols = 0
    multi_groups = set()
    group_counts: dict[str, int] = {}
    for symbol, rec in dmr["allContracts"].items():
        g = group_key(symbol)
        group_counts[g] = group_counts.get(g, 0) + 1
        if group_counts[g] == 2:
            multi_groups.add(g)
        leg = leg_detail(symbol, rec, ts_by_symbol.get(symbol), symbol in traded)
        if "tape" in leg:
            stored_trades += len(leg["tape"]["dt"])
            if leg["tape"]["n"] > len(leg["tape"]["dt"]):
                truncated_symbols += 1
        shard = out.setdefault(shard_index(g, shards), {})
        shard.setdefault(g, {"legs": {}})["legs"][symbol] = leg
    stats = {
        "detailGroups": len(group_counts),
        "multiLegGroups": len(multi_groups),
        "detailLegs": len(dmr["allContracts"]),
        "tapeTradesStored": stored_trades,
        "tapeTruncatedSymbols": truncated_symbols,
    }
    return out, stats


def stream_csv(url_or_path: str, is_url: bool, timeout: int = 900):
    """Yield a text stream for a remote or local CSV (context manager friendly)."""
    if is_url:
        resp = open_url(url_or_path, timeout=timeout)
        return io.TextIOWrapper(resp, encoding="utf-8", newline="")
    return open(url_or_path, encoding="utf-8", newline="")


def build(args) -> dict:
    want_date = args.date  # ISO YYYY-MM-DD or None
    dmr_meta = ts_meta = None
    upstream = {"dmrLatestDate": None, "tsLatestDate": None}

    if args.dmr_file:
        dmr_source, dmr_is_url = args.dmr_file, False
        dmr_label = args.dmr_file
    else:
        log(f"Fetching DMR manifest: {DMR_MANIFEST}")
        dmr_manifest = fetch_json(DMR_MANIFEST)
        upstream["dmrLatestDate"] = latest_date(dmr_manifest.get("files", []))
        dmr_meta = pick_file(dmr_manifest.get("files", []), want_date)
        if not dmr_meta:
            raise SystemExit(f"No Daily Market Report found for date={want_date or 'latest'}")
        dmr_source, dmr_is_url = DMR_DIR + dmr_meta["filename"], True
        dmr_label = dmr_source

    log(f"Reading Daily Market Report: {dmr_label}")
    with stream_csv(dmr_source, dmr_is_url) as stream:
        dmr = parse_dmr(stream)
    business_date = (dmr["businessDates"][-1] if dmr["businessDates"] else want_date)
    log(f"  business date={business_date} rows={dmr['totalRows']} "
        f"traded contracts={len(dmr['contracts'])} all contracts={len(dmr['allContracts'])}")

    ts = None
    ts_date_mismatch = False
    if args.skip_ts:
        log("Skipping Time & Sales (--skip-ts); dollar volume will be unavailable.")
    else:
        if args.ts_file:
            ts_source, ts_is_url = args.ts_file, False
            ts_label = args.ts_file
        else:
            log(f"Fetching Time & Sales manifest: {TS_MANIFEST}")
            ts_manifest = fetch_json(TS_MANIFEST)
            upstream["tsLatestDate"] = latest_date(ts_manifest.get("files", []))
            ts_meta = pick_file(ts_manifest.get("files", []), business_date)
            if not ts_meta:
                ts_meta = pick_file(ts_manifest.get("files", []), None)
                ts_date_mismatch = True
                log("  WARNING: no Time & Sales file for the DMR date; "
                    f"falling back to latest available ({ts_meta['filename'] if ts_meta else 'none'}).")
            if not ts_meta:
                raise SystemExit("No Time & Sales report found")
            ts_source, ts_is_url = TS_DIR + ts_meta["filename"], True
            ts_label = ts_source
        log(f"Reading Time & Sales: {ts_label} (large file, streaming...)")
        with stream_csv(ts_source, ts_is_url) as stream:
            ts = aggregate_ts(stream, tape_cap=args.tape_cap)
        log(f"  trades={ts['tradeCount']} symbols={len(ts['bySymbol'])} "
            f"window={ts['firstTime']} .. {ts['lastTime']}")

    markets, dmr_only, ts_only = join_markets(dmr, ts)
    total_dv = sum(m["dollarVolume"] for m in markets if m["dollarVolume"] is not None)
    total_cv = sum(m["contractVolume"] for m in markets)
    groups, per_row_gi, group_sizes = assign_groups(markets, dmr["allContracts"])
    detail_shards, detail_stats = build_details(dmr, ts, args.detail_shards)
    log(f"  groups={detail_stats['detailGroups']:,} multi-leg={detail_stats['multiLegGroups']:,} "
        f"tape trades stored={detail_stats['tapeTradesStored']:,} "
        f"truncated symbols={detail_stats['tapeTruncatedSymbols']}")

    columns = to_columnar(markets)
    columns["gi"] = per_row_gi
    payload = {
        "schemaVersion": 2,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "businessDate": business_date,
        "definitions": {
            "dollarVolume": "Sum of Last Price x Last Quantity over Time & Sales trades for the session.",
            "contractVolume": "Daily Market Report Trade + Block + EFP + EFR + Threshold + Other volume (contracts).",
            "columns": "s=symbol d=description m=maturityDate oi=openInterest cv=contractVolume dv=dollarVolume n=trades vw=vwap lp=lastPrice sp=settlementPrice gi=groupIndex into groups[]",
            "groups": "Inferred market grouping: symbols sharing a prefix (final leg token after the first date dropped) are legs of one market. groupSizes counts every Daily Market Report leg of the group, including zero-volume legs that appear only in the detail shards.",
            "details": "data/details/NN.json, NN = fnv1a32(groupKey) % shards, zero-padded. Each shard maps groupKey -> {legs: {symbol: {rid,mt,k,vol,bid,off,trp,base?,tape?}}}. Tape stores the most recent tapeCap trades (dt=ms offset from t0) plus 30-minute bars when truncated.",
        },
        "details": {
            "shards": args.detail_shards,
            "pattern": "data/details/{shard:02d}.json",
            "hash": "fnv1a32(groupKey) % shards",
            "tapeCap": args.tape_cap,
            "barMinutes": 30,
        },
        "groups": groups,
        "groupSizes": group_sizes,
        "sources": {
            "dailyMarketReport": {
                "page": BASE + "/daily-market-report.html",
                "manifest": DMR_MANIFEST,
                "file": dmr_meta,
                "url": dmr_source if dmr_is_url else None,
            },
            "timeAndSales": {
                "page": BASE + "/time-and-sales.html",
                "manifest": TS_MANIFEST,
                "file": ts_meta,
                "url": (TS_DIR + ts_meta["filename"]) if ts_meta else None,
                "skipped": bool(args.skip_ts),
                "dateMismatchFallback": ts_date_mismatch,
                "tradeCount": ts["tradeCount"] if ts else 0,
                "windowFirst": ts["firstTime"] if ts else None,
                "windowLast": ts["lastTime"] if ts else None,
            },
        },
        "upstreamLatestAtBuild": upstream,
        "stats": {
            "dmrTotalRows": dmr["totalRows"],
            "tradedContracts": len(dmr["contracts"]),
            "marketsInFile": len(markets),
            "dmrOnlyNoTsMatch": dmr_only,
            "tsOnlyNoDmrMatch": ts_only,
            "totalDollarVolume": round(total_dv, 2),
            "totalContractVolume": round(total_cv, 2),
            **detail_stats,
        },
        "markets": columns,
    }
    return payload, detail_shards


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", default="data", help="Output directory (default: data)")
    parser.add_argument("--date", default=None, help="Business date YYYY-MM-DD (default: latest)")
    parser.add_argument("--dmr-file", default=None, help="Use a local DMR CSV instead of downloading")
    parser.add_argument("--ts-file", default=None, help="Use a local Time & Sales CSV instead of downloading")
    parser.add_argument("--skip-ts", action="store_true", help="Skip Time & Sales (no dollar volume)")
    parser.add_argument("--tape-cap", type=int, default=DEFAULT_TAPE_CAP,
                        help=f"Most-recent trades stored per leg in detail shards (default {DEFAULT_TAPE_CAP})")
    parser.add_argument("--detail-shards", type=int, default=DEFAULT_DETAIL_SHARDS,
                        help=f"Number of detail shard files (default {DEFAULT_DETAIL_SHARDS})")
    args = parser.parse_args(argv)

    payload, detail_shards = build(args)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / "markets.json"
    text = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    out_path.write_text(text, encoding="utf-8")
    import gzip
    gz_size = len(gzip.compress(text.encode("utf-8")))
    log(f"Wrote {out_path}: {len(text):,} bytes ({gz_size:,} gzipped), "
        f"businessDate={payload['businessDate']}, markets={payload['stats']['marketsInFile']:,}")

    details_dir = out_dir / "details"
    details_dir.mkdir(parents=True, exist_ok=True)
    total_detail_bytes = 0
    for idx in range(args.detail_shards):
        shard_payload = {
            "businessDate": payload["businessDate"],
            "groups": detail_shards.get(idx, {}),
        }
        shard_text = json.dumps(shard_payload, separators=(",", ":"), ensure_ascii=False)
        (details_dir / f"{idx:02d}.json").write_text(shard_text, encoding="utf-8")
        total_detail_bytes += len(shard_text)
    log(f"Wrote {args.detail_shards} detail shards in {details_dir}: {total_detail_bytes:,} bytes total")
    print(payload["businessDate"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
