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

Output: <out>/markets.json (columnar, sorted by dollar volume descending).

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
from datetime import datetime, timezone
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


def parse_dmr(text_stream) -> dict:
    """Parse a Daily Market Report CSV into {symbol: record}. Only traded rows kept."""
    reader = csv.DictReader(text_stream)
    required = {"Symbol", "Description", "Business Date"}
    if not reader.fieldnames or not required.issubset(set(reader.fieldnames)):
        raise ValueError(f"Unexpected DMR columns: {reader.fieldnames}")
    contracts: dict[str, dict] = {}
    total_rows = 0
    business_dates = set()
    for row in reader:
        total_rows += 1
        symbol = (row.get("Symbol") or "").strip()
        if not symbol:
            continue
        business_dates.add((row.get("Business Date") or "").strip())
        contract_volume = sum(parse_float(row.get(col)) for col in DMR_VOLUME_COLUMNS)
        if contract_volume <= 0:
            continue
        contracts[symbol] = {
            "description": (row.get("Description") or "").strip(),
            "maturityDate": (row.get("Maturity Date") or "").strip(),
            "openInterest": parse_float(row.get("Open Interest")),
            "contractVolume": contract_volume,
            "settlementPrice": parse_float(row.get("Settlement Price")),
        }
    return {
        "contracts": contracts,
        "totalRows": total_rows,
        "businessDates": sorted(d for d in business_dates if d),
    }


def aggregate_ts(text_stream) -> dict:
    """Aggregate a Time & Sales CSV into per-symbol volume stats."""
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
        trade_count += 1
        if first_time is None:
            first_time = row[0]
        last_time = row[0]
        entry = agg.get(symbol)
        if entry is None:
            agg[symbol] = [qty, price * qty, 1, price]
        else:
            entry[0] += qty
            entry[1] += price * qty
            entry[2] += 1
            entry[3] = price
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
        qty, dollar, count, last_price = ts_entry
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
        f"traded contracts={len(dmr['contracts'])}")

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
            ts = aggregate_ts(stream)
        log(f"  trades={ts['tradeCount']} symbols={len(ts['bySymbol'])} "
            f"window={ts['firstTime']} .. {ts['lastTime']}")

    markets, dmr_only, ts_only = join_markets(dmr, ts)
    total_dv = sum(m["dollarVolume"] for m in markets if m["dollarVolume"] is not None)
    total_cv = sum(m["contractVolume"] for m in markets)

    payload = {
        "schemaVersion": 1,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "businessDate": business_date,
        "definitions": {
            "dollarVolume": "Sum of Last Price x Last Quantity over Time & Sales trades for the session.",
            "contractVolume": "Daily Market Report Trade + Block + EFP + EFR + Threshold + Other volume (contracts).",
            "columns": "s=symbol d=description m=maturityDate oi=openInterest cv=contractVolume dv=dollarVolume n=trades vw=vwap lp=lastPrice sp=settlementPrice",
        },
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
        },
        "markets": to_columnar(markets),
    }
    return payload


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", default="data", help="Output directory (default: data)")
    parser.add_argument("--date", default=None, help="Business date YYYY-MM-DD (default: latest)")
    parser.add_argument("--dmr-file", default=None, help="Use a local DMR CSV instead of downloading")
    parser.add_argument("--ts-file", default=None, help="Use a local Time & Sales CSV instead of downloading")
    parser.add_argument("--skip-ts", action="store_true", help="Skip Time & Sales (no dollar volume)")
    args = parser.parse_args(argv)

    payload = build(args)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / "markets.json"
    text = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    out_path.write_text(text, encoding="utf-8")
    import gzip
    gz_size = len(gzip.compress(text.encode("utf-8")))
    log(f"Wrote {out_path}: {len(text):,} bytes ({gz_size:,} gzipped), "
        f"businessDate={payload['businessDate']}, markets={payload['stats']['marketsInFile']:,}")
    print(payload["businessDate"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
