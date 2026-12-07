#!/usr/bin/env python3
"""Build the PM Scope dashboard data from Polymarket US public reports.

Sources (both published by Polymarket US at https://www.polymarketexchange.com):

* Time & Sales (``/files/time-and-sales/YYYYMMDD-time-and-sales.csv``) - every
  trade of the trade date: ``Transaction Time, Symbol, Last Price, Last Quantity``.
  Published ~6 PM ET. Used for dollar volume (sum of price x quantity), trade
  counts, VWAP, the day's price range, and the per-leg trade lists.
* Daily Market Report (``/files/daily-market-report/YYYYMMDD-daily-market-report.csv``)
  - one row per contract (leg) with description, maturity, strike, open interest,
  volumes, bid/offer/trade ranges and settlement price. Published ~midnight ET.
  If the report for a date is not out yet, the most recent earlier report is
  used and the day is flagged.

Both index pages load their file lists from ``manifest.json``, so that is what
we read instead of scraping the (JavaScript-rendered) HTML.

Output (under ``<out>/data``):

* ``index.json`` - the days available and where they came from.
* ``<date>.json`` - one row per listed leg (symbol) with volume stats, plus
  the day's market ``groups``/``group_sizes`` so the dashboard can total all
  legs of a market (each row carries its group index).
* ``<date>/g/<n>.json`` - market groups ("markets" and their legs) with every
  Daily Market Report column per leg, sharded by group.
* ``<date>/t/<n>.json`` - per-leg trades (the most recent ``--trades-cap``; older
  ones are rolled into 5-minute bars so the full-day chart stays complete),
  sharded by symbol. Only kept for the latest ``--trade-days`` dates.

The script keeps a rolling window of days. Days already built are carried over
from the currently deployed site (``--prev-url``) and only rebuilt when the
upstream files change (ETag), so scheduled runs are cheap when nothing is new.

Only the Python standard library is used.
"""

from __future__ import annotations

import argparse
import collections
import concurrent.futures
import csv
import datetime as dt
import http.client
import io
import json
import os
import re
import shutil
import sys
import time
import urllib.error
import urllib.request
from typing import Any, Callable

SCHEMA_VERSION = 2
DEFAULT_BASE = "https://www.polymarketexchange.com"
TAS = "time-and-sales"
DMR = "daily-market-report"
COMBO_PREFIX = "crossd-"
USER_AGENT = "pm-scope-dashboard/1.0 (+https://github.com/)"
FILENAME_DATE = re.compile(r"^(\d{4})(\d{2})(\d{2})-")
GROUP_SHARDS = 128
TRADE_SHARDS = 256
BAR_MS = 5 * 60 * 1000

# Columns of each row in data/<date>.json (kept positional to keep files small).
COLUMNS = [
    "symbol",
    "description",
    "usd",  # dollar volume: sum(price * quantity) from Time & Sales
    "contracts",  # contracts traded: sum(quantity)
    "trades",  # number of prints in Time & Sales
    "vwap",
    "low",
    "high",
    "last",
    "open_interest",  # from the Daily Market Report (null if unavailable)
    "settle",  # settlement price from the Daily Market Report
    "group_shard",  # which data/<date>/g/<n>.json holds this market's legs
    "group",  # index into the day's "groups" list (the market this leg belongs to)
]

# Daily Market Report columns kept per leg: (output name, CSV header, type).
DMR_FIELDS = [
    ("report_id", "Report ID", "int"),
    ("maturity_date", "Maturity Date", "str"),
    ("maturity_time", "Maturity Time", "str"),
    ("strike", "Strike Price", "num"),
    ("description", "Description", "str"),
    ("open_interest", "Open Interest", "num"),
    ("trade_volume", "Trade Volume", "num"),
    ("block_volume", "Block Volume", "num"),
    ("efp_volume", "Exchange for Physical Volume", "num"),
    ("efr_volume", "Exchange for Risk Volume", "num"),
    ("threshold_volume", "Threshold Volume", "num"),
    ("other_volume", "Other Volume", "num"),
    ("low_bid", "Low Bid Price", "num"),
    ("high_bid", "High Bid Price", "num"),
    ("low_offer", "Low Offer Price", "num"),
    ("high_offer", "High Offer Price", "num"),
    ("low_trade", "Low Trade Price", "num"),
    ("high_trade", "High Trade Price", "num"),
    ("settle", "Settlement Price", "num"),
]
# Columns of each leg row in a group shard: symbol, the DMR fields, then Time & Sales stats.
LEG_COLUMNS = (
    ["symbol"] + [f[0] for f in DMR_FIELDS]
    + ["usd", "contracts", "trades", "vwap", "low", "high", "first_ms", "last_ms", "trade_shard"]
)

# A symbol's market ("event") is everything up to and including its date token, e.g.
# asc-nba-den-det-2026-11-30-pos-3pt5 -> asc-nba-den-det-2026-11-30 (leg "pos-3pt5").
SYMBOL_DATE = re.compile(r"^(.*?-(?:\d{4}-\d{2}-\d{2}|\d{2}-\d{2}-\d{4}))(?:-.+)?$")


def log(msg: str) -> None:
    print(f"[{dt.datetime.now(dt.timezone.utc):%H:%M:%S}] {msg}", file=sys.stderr, flush=True)


# --------------------------------------------------------------------------- HTTP

def open_url(url: str, timeout: float = 120, attempts: int = 4):
    """Open a URL with retries for transient failures. 404s are raised immediately."""
    last: Exception | None = None
    for attempt in range(attempts):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            return urllib.request.urlopen(req, timeout=timeout)
        except urllib.error.HTTPError as e:
            if e.code in (401, 403, 404, 410):
                raise
            last = e
        except (urllib.error.URLError, TimeoutError, ConnectionError, http.client.HTTPException) as e:
            last = e
        wait = 5 * 2**attempt
        log(f"  fetch failed ({last}); retrying in {wait}s: {url}")
        time.sleep(wait)
    assert last is not None
    raise last


def fetch_json(url: str, timeout: float = 60) -> Any:
    with open_url(url, timeout=timeout) as resp:
        return json.load(resp)


def try_fetch_json(url: str) -> Any | None:
    try:
        return fetch_json(url, timeout=30)
    except Exception as e:  # noqa: BLE001 - a missing/unreachable previous site is expected
        log(f"  could not fetch {url}: {e}")
        return None


def stream_csv(url: str, handler: Callable[[Any], Any], attempts: int = 3) -> Any:
    """Stream a (large) CSV straight from the network into ``handler(csv.reader)``.

    The whole download is retried if the connection drops mid-stream; ``handler``
    must therefore build its state from scratch on every call.
    """
    for attempt in range(attempts):
        resp = open_url(url, timeout=300)  # has its own retries; failures here propagate
        try:
            with resp:
                text = io.TextIOWrapper(resp, encoding="utf-8-sig", newline="")
                return handler(csv.reader(text))
        except (OSError, http.client.HTTPException) as e:
            if attempt == attempts - 1:
                raise
            log(f"  stream interrupted ({e}); restarting download")
            time.sleep(10 * (attempt + 1))
    raise RuntimeError("unreachable")


# ----------------------------------------------------------------------- manifests

def file_url(base: str, kind: str, entry: dict) -> str:
    url = f"{base}/files/{kind}/{entry['filename']}"
    # Cache-bust with the ETag like the upstream page does (not possible for file:// tests).
    return f"{url}?v={entry['eTag']}" if entry.get("eTag") and not url.startswith("file:") else url


def load_manifest(base: str, kind: str) -> dict[str, dict]:
    """Return {YYYY-MM-DD: manifest entry} for a report type."""
    data = fetch_json(f"{base}/files/{kind}/manifest.json")
    out: dict[str, dict] = {}
    for entry in data.get("files", []):
        m = FILENAME_DATE.match(entry.get("filename", ""))
        if m:
            out[f"{m[1]}-{m[2]}-{m[3]}"] = entry
    return out


def source_info(entry: dict, date: str | None = None) -> dict:
    info = {
        "file": entry["filename"],
        "etag": entry.get("eTag"),
        "lastModified": entry.get("lastModified"),
        "size": entry.get("size"),
    }
    if date:
        info["date"] = date
    return info


# ------------------------------------------------------------------------- helpers

def num(s: str) -> float | None:
    try:
        return float(s)
    except (TypeError, ValueError):
        return None


def rnd(x: float | None, digits: int):
    """Round for compact JSON: integers lose their '.0'."""
    if x is None:
        return None
    v = round(x, digits)
    return int(v) if v == int(v) else v


def fnv1a(s: str) -> int:
    h = 0x811C9DC5
    for b in s.encode("utf-8"):
        h = ((h ^ b) * 0x01000193) & 0xFFFFFFFF
    return h


def is_combo(sym: str) -> bool:
    return sym.startswith(COMBO_PREFIX)


def group_keys(symbols: set[str]) -> dict[str, str]:
    """Map each symbol to its market (group of legs).

    No market id is published, so it is derived from the symbol: everything up to
    the date token when there is one, otherwise the symbol minus its last segment
    when siblings share that stem (ipcc-2026ipos-canva / -stripe), else the symbol
    itself. Combination contracts are always their own market.
    """
    singles = [s for s in symbols if not is_combo(s)]
    stems = collections.Counter(s.rsplit("-", 1)[0] for s in singles if "-" in s)
    out = {}
    for s in symbols:
        if is_combo(s):
            out[s] = s
            continue
        m = SYMBOL_DATE.match(s)
        if m:
            out[s] = m.group(1)
        else:
            stem = s.rsplit("-", 1)[0]
            out[s] = stem if "-" in s and stems[stem] > 1 else s
    return out


class TimestampParser:
    """Parse '2026-11-30T17:00:00.038371056-05:00' to epoch ms, caching per second."""

    def __init__(self) -> None:
        self.cache: dict[str, int] = {}

    def ms(self, ts: str) -> int:
        base, rest = ts[:19], ts[19:]
        if rest.endswith("Z"):
            off, body = "+00:00", rest[:-1]
        elif len(rest) >= 6 and rest[-3] == ":" and rest[-6] in "+-":
            off, body = rest[-6:], rest[:-6]
        else:
            off, body = "+00:00", rest
        key = base + off
        sec = self.cache.get(key)
        if sec is None:
            sec = int(dt.datetime.fromisoformat(base + off).timestamp())
            self.cache[key] = sec
        frac = int((body[1:4] + "000")[:3]) if body.startswith(".") else 0
        return sec * 1000 + frac


# ------------------------------------------------------------------------- parsing

def column_index(header: list[str], *names: str) -> list[int]:
    lookup = {h.strip().lower(): i for i, h in enumerate(header)}
    missing = [n for n in names if n.lower() not in lookup]
    if missing:
        raise ValueError(f"CSV is missing expected columns {missing}; header was {header}")
    return [lookup[n.lower()] for n in names]


def aggregate_time_and_sales(reader, keep_trades: bool, cap: int) -> dict:
    """Aggregate trades per symbol (rows are published in chronological order).

    With ``keep_trades`` the most recent ``cap`` trades of each symbol are kept;
    trades pushed out of that window are rolled into 5-minute OHLCV bars.
    """
    header = next(reader, None)
    empty = {"agg": {}, "trades": {}, "bars": {}, "rows": 0, "skipped": 0,
             "start": None, "end": None, "anchor_ms": None}
    if header is None:
        return empty
    i_t, i_s, i_p, i_q = column_index(header, "Transaction Time", "Symbol", "Last Price", "Last Quantity")
    width = max(i_t, i_s, i_p, i_q)
    parser = TimestampParser()
    # symbol -> [contracts, usd, trades, low, high, last, first_ms, last_ms]
    agg: dict[str, list] = {}
    trades: dict[str, collections.deque] = {}
    bars: dict[str, dict[int, list]] = {}
    rows = skipped = 0
    start = end = None
    anchor = None
    for row in reader:
        if len(row) <= width:
            if row:
                skipped += 1
            continue
        try:
            p = float(row[i_p])
            q = float(row[i_q])
            ms = parser.ms(row[i_t])
        except ValueError:
            skipped += 1
            continue
        rows += 1
        if anchor is None:
            start = row[i_t]
            anchor = ms - ms % 60000
        end = row[i_t]
        sym = row[i_s]
        a = agg.get(sym)
        if a is None:
            agg[sym] = [q, p * q, 1, p, p, p, ms, ms]
        else:
            a[0] += q
            a[1] += p * q
            a[2] += 1
            if p < a[3]:
                a[3] = p
            if p > a[4]:
                a[4] = p
            a[5] = p
            a[7] = ms
        if keep_trades:
            dq = trades.get(sym)
            if dq is None:
                dq = trades[sym] = collections.deque(maxlen=cap)
            elif len(dq) == cap:
                o_ms, o_p, o_q = dq[0]  # about to be evicted: roll into its bar
                sb = bars.setdefault(sym, {})
                k = (o_ms - anchor) // BAR_MS
                b = sb.get(k)
                if b is None:
                    sb[k] = [o_p, o_p, o_p, o_p, o_q, 1]
                else:
                    if o_p > b[1]:
                        b[1] = o_p
                    if o_p < b[2]:
                        b[2] = o_p
                    b[3] = o_p
                    b[4] += o_q
                    b[5] += 1
            dq.append((ms, p, q))
    return {"agg": agg, "trades": trades, "bars": bars, "rows": rows, "skipped": skipped,
            "start": start, "end": end, "anchor_ms": anchor}


def read_daily_market_report(reader) -> dict:
    """Every Daily Market Report row: symbol -> tuple of DMR_FIELDS values."""
    header = next(reader, None)
    if header is None:
        return {"legs": {}, "business_date": None}
    lookup = {h.strip().lower(): i for i, h in enumerate(header)}
    (i_s,) = column_index(header, "Symbol")
    i_bd = lookup.get("business date")
    idx = [(lookup.get(h.lower()), kind) for _, h, kind in DMR_FIELDS]
    legs: dict[str, tuple] = {}
    business_date = None
    for row in reader:
        if len(row) <= i_s:
            continue
        vals = []
        for i, kind in idx:
            v = row[i] if i is not None and i < len(row) else None
            if kind == "num":
                v = rnd(num(v), 6) if v not in (None, "") else None
            elif kind == "int":
                v = int(v) if v and v.isdigit() else None
            else:
                v = v.strip() if v else ""
            vals.append(v)
        legs[row[i_s]] = tuple(vals)
        if business_date is None and i_bd is not None and i_bd < len(row):
            business_date = row[i_bd]
    return {"legs": legs, "business_date": business_date}


# -------------------------------------------------------------------------- build

DMR_IDX = {name: i for i, (name, _, _) in enumerate(DMR_FIELDS)}


def build_day(base: str, date: str, tas_entry: dict, dmr_choice: tuple[str, dict] | None,
              combo_min: float, keep_trades: bool, cap: int, data_dir: str) -> dict:
    t0 = time.time()
    log(f"{date}: streaming Time & Sales {tas_entry['filename']} ({(tas_entry.get('size') or 0) / 1e6:.0f} MB)"
        f"{'' if keep_trades else ' (stats only)'}")
    tas = stream_csv(file_url(base, TAS, tas_entry), lambda r: aggregate_time_and_sales(r, keep_trades, cap))
    agg = tas["agg"]
    anchor = tas["anchor_ms"]
    log(f"{date}: {tas['rows']:,} trades across {len(agg):,} symbols ({time.time() - t0:.0f}s)")

    dmr_legs: dict[str, tuple] = {}
    dmr_meta = None
    if dmr_choice:
        dmr_date, dmr_entry = dmr_choice
        log(f"{date}: reading Daily Market Report {dmr_entry['filename']}")
        dmr_legs = stream_csv(file_url(base, DMR, dmr_entry), read_daily_market_report)["legs"]
        dmr_meta = source_info(dmr_entry, dmr_date)
        dmr_meta["fallback"] = dmr_date != date
        # No DMR/Time & Sales cross-check: ranking uses each leg's dollar
        # volume as built, without verifying DMR contract volumes match.

    # Which symbols get published: every single (non-combo) contract in either
    # report, plus combination contracts above the dollar-volume floor.
    listed_combos = {s for s, a in agg.items() if is_combo(s) and a[1] >= combo_min}
    published = {s for s in agg if not is_combo(s)} | {s for s in dmr_legs if not is_combo(s)} | listed_combos
    groups = group_keys(published)
    gshard = {g: fnv1a(g) % GROUP_SHARDS for g in set(groups.values())}
    # Market list for whole-market queries in the dashboard: rows carry an
    # index into this list, with the published leg count per market.
    group_list = sorted(set(groups.values()))
    group_idx = {g: i for i, g in enumerate(group_list)}
    size_counts = collections.Counter(groups.values())
    group_sizes = [size_counts[g] for g in group_list]

    # ---- market list
    rows = []
    combos = {"count": 0, "usd": 0.0, "contracts": 0.0, "trades": 0, "included": len(listed_combos)}
    total_usd = total_contracts = 0.0
    total_trades = 0
    i_desc, i_oi, i_set = DMR_IDX["description"], DMR_IDX["open_interest"], DMR_IDX["settle"]
    for sym, (qty, usd, n, low, high, last, _f, _l) in agg.items():
        total_usd += usd
        total_contracts += qty
        total_trades += n
        if is_combo(sym):
            combos["count"] += 1
            combos["usd"] += usd
            combos["contracts"] += qty
            combos["trades"] += n
            if sym not in listed_combos:
                continue
        leg = dmr_legs.get(sym)
        desc = "" if is_combo(sym) or not leg else leg[i_desc]  # combos: always the same boilerplate
        rows.append([
            sym, desc, rnd(usd, 2), rnd(qty, 2), n,
            rnd(usd / qty if qty else None, 4), rnd(low, 4), rnd(high, 4), rnd(last, 4),
            leg[i_oi] if leg else None, leg[i_set] if leg else None, gshard[groups[sym]],
            group_idx[groups[sym]],
        ])
    rows.sort(key=lambda r: (-r[2], r[0]))

    # ---- market groups (legs with every DMR column), sharded by group
    day_dir = os.path.join(data_dir, date)
    if os.path.isdir(day_dir):
        shutil.rmtree(day_dir)
    by_group: dict[str, list] = collections.defaultdict(list)
    blank = (None,) * len(DMR_FIELDS)
    for sym in published:
        a = agg.get(sym)
        stats = [rnd(a[1], 2), rnd(a[0], 2), a[2], rnd(a[1] / a[0] if a[0] else None, 4),
                 rnd(a[3], 6), rnd(a[4], 6), a[6] - anchor, a[7] - anchor] if a else [0, 0, 0, None, None, None, None, None]
        tshard = fnv1a(sym) % TRADE_SHARDS if (a and keep_trades) else None
        by_group[groups[sym]].append([sym, *dmr_legs.get(sym, blank), *stats, tshard])
    shards: list[dict] = [{} for _ in range(GROUP_SHARDS)]
    i_rid = 1 + DMR_IDX["report_id"]
    for g, legs in by_group.items():
        legs.sort(key=lambda r: (r[i_rid] is None, r[i_rid] or 0, r[0]))
        shards[gshard[g]][g] = legs
    group_meta = {"schema": SCHEMA_VERSION, "date": date, "anchor_ms": anchor, "dmr": dmr_meta,
                  "columns": LEG_COLUMNS}
    for i, sh in enumerate(shards):
        write_json(os.path.join(day_dir, "g", f"{i}.json"), {**group_meta, "groups": sh})

    # ---- per-leg trades, sharded by symbol
    trades_total_kept = 0
    if keep_trades:
        tshards: list[dict] = [{} for _ in range(TRADE_SHARDS)]
        for sym, dq in tas["trades"].items():
            if sym not in published:
                continue
            t, p, q = [], [], []
            prev = 0
            for ms, pp, qq in dq:
                rel = ms - anchor
                t.append(rel - prev)  # delta-encoded ms since the previous trade
                prev = rel
                p.append(rnd(pp, 6))
                q.append(rnd(qq, 4))
            entry = {"n": agg[sym][2], "t": t, "p": p, "q": q}
            sb = tas["bars"].get(sym)
            if sb:
                entry["b"] = [[k, rnd(o, 6), rnd(h, 6), rnd(lo, 6), rnd(c, 6), rnd(v, 4), cnt]
                              for k, (o, h, lo, c, v, cnt) in sorted(sb.items())]
            trades_total_kept += len(t)
            tshards[fnv1a(sym) % TRADE_SHARDS][sym] = entry
        meta = {"schema": SCHEMA_VERSION, "date": date, "anchor_ms": anchor, "bar_ms": BAR_MS, "cap": cap}
        for i, sh in enumerate(tshards):
            write_json(os.path.join(day_dir, "t", f"{i}.json"), {**meta, "legs": sh})

    totals = {
        "markets": len(agg),
        "usd": round(total_usd, 2),
        "contracts": round(total_contracts, 2),
        "trades": total_trades,
        "rows": len(rows),
        "groups": len(by_group),
        "legs": len(published),
        "combos": {k: round(v, 2) if isinstance(v, float) else v for k, v in combos.items()},
    }
    log(f"{date}: built {len(rows):,} rows, {len(by_group):,} markets / {len(published):,} legs, "
        f"{trades_total_kept:,} trades kept, ${total_usd:,.0f} total ({time.time() - t0:.0f}s)")
    day = {
        "schema": SCHEMA_VERSION,
        "date": date,
        "generated": now_iso(),
        "sources": {"tas": source_info(tas_entry, date), "dmr": dmr_meta},
        "window": {"start": tas["start"], "end": tas["end"]},
        "anchor_ms": anchor,
        "shards": {"group": GROUP_SHARDS, "trade": TRADE_SHARDS if keep_trades else 0},
        "trades_cap": cap if keep_trades else 0,
        "trades_skipped": tas["skipped"],
        "combo_min_usd": combo_min,
        "totals": totals,
        "columns": COLUMNS,
        "rows": rows,
        "groups": group_list,
        "group_sizes": group_sizes,
    }
    write_json(os.path.join(data_dir, f"{date}.json"), day)
    return index_entry(day)


INDEX_KEYS = ("schema", "date", "generated", "sources", "window", "anchor_ms", "shards", "trades_cap", "totals")


def index_entry(day: dict) -> dict:
    entry = {k: day.get(k) for k in INDEX_KEYS}
    entry["file"] = f"data/{day['date']}.json"
    return entry


def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def pick_dmr(dmr_manifest: dict[str, dict], date: str) -> tuple[str, dict] | None:
    """DMR for the date itself, else the most recent earlier one (for descriptions)."""
    if date in dmr_manifest:
        return date, dmr_manifest[date]
    earlier = [d for d in dmr_manifest if d < date]
    return (max(earlier), dmr_manifest[max(earlier)]) if earlier else None


def is_current(prev_day: dict | None, tas_entry: dict, dmr_manifest: dict, date: str) -> bool:
    """Whether a previously built day still reflects the upstream files."""
    if not prev_day or prev_day.get("schema") != SCHEMA_VERSION:
        return False
    src = prev_day.get("sources") or {}
    if (src.get("tas") or {}).get("etag") != tas_entry.get("eTag"):
        return False
    prev_dmr = src.get("dmr") or {}
    if date in dmr_manifest:
        return prev_dmr.get("date") == date and prev_dmr.get("etag") == dmr_manifest[date].get("eTag")
    return True  # same-day DMR still not published; nothing new to pick up


def carry_over(prev_url: str, prev: dict, out_dir: str, with_trades: bool) -> dict | None:
    """Copy a built day (list + shards) from the deployed site. Returns its index entry."""
    if not prev_url:
        return None
    date = prev["date"]
    base = prev_url.rstrip("/")
    shards = prev.get("shards") or {}
    paths = [f"data/{date}.json"] + [f"data/{date}/g/{i}.json" for i in range(shards.get("group", 0))]
    keep_trades = with_trades and shards.get("trade", 0) > 0
    if keep_trades:
        paths += [f"data/{date}/t/{i}.json" for i in range(shards["trade"])]
    version = prev.get("generated", "")

    def get(path: str) -> tuple[str, bytes]:
        with open_url(f"{base}/{path}?v={version}", timeout=60, attempts=3) as resp:
            return path, resp.read()

    day_dir = os.path.join(out_dir, "data", date)
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
            for path, data in pool.map(get, paths):
                if path.endswith(f"{date}.json"):
                    day = json.loads(data)
                    if day.get("date") != date or day.get("schema") != SCHEMA_VERSION:
                        raise ValueError(f"unexpected content in {path}")
                dest = os.path.join(out_dir, path)
                os.makedirs(os.path.dirname(dest), exist_ok=True)
                with open(dest, "wb") as f:
                    f.write(data)
    except Exception as e:  # noqa: BLE001 - fall back to rebuilding the day
        log(f"{date}: carry-over failed ({e}); will rebuild")
        shutil.rmtree(day_dir, ignore_errors=True)
        return None
    entry = dict(prev)
    if not keep_trades:
        entry["shards"] = {**shards, "trade": 0}
        entry["trades_cap"] = 0
    return entry


def write_json(path: str, obj: Any) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, separators=(",", ":"), ensure_ascii=False)
    os.replace(tmp, path)


def set_output(name: str, value: str) -> None:
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a", encoding="utf-8") as f:
            f.write(f"{name}={value}\n")
    log(f"output {name}={value}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default="_site", help="site output directory (data/ is written inside)")
    ap.add_argument("--base", default=DEFAULT_BASE, help="upstream base URL (file:// works for testing)")
    ap.add_argument("--prev-url", default="", help="URL of the deployed site to carry built days over from")
    ap.add_argument("--keep-days", type=int, default=7, help="number of most recent trade dates to keep")
    ap.add_argument("--trade-days", type=int, default=3,
                    help="keep per-leg trade lists for this many most recent dates (older days keep stats/legs)")
    ap.add_argument("--trades-cap", type=int, default=1000,
                    help="most recent trades kept per leg; earlier ones are kept as 5-minute bars")
    ap.add_argument("--max-builds", type=int, default=7, help="max days to (re)build in one run")
    ap.add_argument("--combo-min-usd", type=float, default=1000.0,
                    help="combination (crossd-*) contracts below this dollar volume are summarized, not listed")
    ap.add_argument("--force", action="store_true", help="rebuild the latest day even if unchanged")
    ap.add_argument("--always-deploy", action="store_true", help="report changed=true even if no data changed")
    args = ap.parse_args(argv)

    base = args.base.rstrip("/")
    data_dir = os.path.join(args.out, "data")

    log("loading upstream manifests")
    tas_manifest = load_manifest(base, TAS)
    dmr_manifest = load_manifest(base, DMR)
    if not tas_manifest:
        log("Time & Sales manifest is empty; nothing to do")
        return 1
    window = sorted(tas_manifest, reverse=True)[: args.keep_days]
    trade_window = set(window[: args.trade_days])
    log(f"latest Time & Sales: {window[0]}; latest Daily Market Report: {max(dmr_manifest, default='none')}")

    prev_index = None
    prev_days: dict[str, dict] = {}
    if args.prev_url:
        prev_index = try_fetch_json(f"{args.prev_url.rstrip('/')}/data/index.json?t={int(time.time())}")
        if prev_index and prev_index.get("schema") == SCHEMA_VERSION:
            prev_days = {d["date"]: d for d in prev_index.get("days", []) if d.get("date")}
    prev_dates = set(prev_days)

    # Plan first, so a run with nothing new exits before downloading anything else.
    current = {
        d for d in window
        if not (args.force and d == window[0]) and is_current(prev_days.get(d), tas_manifest[d], dmr_manifest, d)
    }
    drops_trades = any((prev_days[d].get("shards") or {}).get("trade") and d not in trade_window for d in current)
    if (current == set(window) and prev_dates == set(window) and not drops_trades
            and not args.always_deploy):
        log("everything is up to date; nothing to build or deploy")
        set_output("changed", "false")
        set_output("latest", window[0])
        set_output("builds", "0")
        return 0

    days: dict[str, dict] = {}
    builds = 0
    for date in window:  # newest first, so the latest day wins if --max-builds bites
        prev = prev_days.get(date)
        if date in current or (prev and prev.get("schema") == SCHEMA_VERSION and builds >= args.max_builds):
            # When the build budget is exhausted a stale day beats a missing one;
            # the next run refreshes it.
            entry = carry_over(args.prev_url, prev, args.out, with_trades=date in trade_window)
            if entry:
                days[date] = entry
                log(f"{date}: {'up to date' if date in current else 'stale (max builds reached)'}, carried over")
                continue
        if builds >= args.max_builds:
            log(f"{date}: skipped (max builds reached)")
            continue
        try:
            days[date] = build_day(base, date, tas_manifest[date], pick_dmr(dmr_manifest, date),
                                   args.combo_min_usd, date in trade_window, args.trades_cap, data_dir)
        except Exception as e:  # noqa: BLE001 - one bad day should not sink the others
            if date == window[0]:
                raise
            log(f"{date}: build failed ({e!r}); skipping")
            shutil.rmtree(os.path.join(data_dir, date), ignore_errors=True)
            continue
        builds += 1

    ordered = [days[d] for d in sorted(days, reverse=True)]
    index = {
        "schema": SCHEMA_VERSION,
        "generated": now_iso(),
        "repo": os.environ.get("GITHUB_REPOSITORY", ""),
        "branch": os.environ.get("GITHUB_REF_NAME", "main"),
        "workflow": "update.yml",
        "upstream": base,
        "combo_min_usd": args.combo_min_usd,
        "trade_days": args.trade_days,
        "trades_cap": args.trades_cap,
        "latest": ordered[0]["date"] if ordered else None,
        "upstream_latest": {"tas": max(tas_manifest), "dmr": max(dmr_manifest, default=None)},
        "days": ordered,
    }
    write_json(os.path.join(data_dir, "index.json"), index)

    set_output("changed", "true")
    set_output("latest", index["latest"] or "")
    set_output("builds", str(builds))
    return 0


if __name__ == "__main__":
    sys.exit(main())
