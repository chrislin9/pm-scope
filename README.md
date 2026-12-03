# 🔭 PM Scope — Polymarket US markets under a volume threshold

**Live dashboard: https://chrislin9.github.io/pm-scope/**

PM Scope lists the **top Polymarket US markets by last session's trading volume that are still below a threshold you set**. For example, set the threshold to `10k` and you get every market ranked by dollar volume that traded **less than $10,000** in the last session — the biggest qualifying markets sit at the top, just under $10k.

Data comes from Polymarket Exchange's two official end-of-day reports — the [Daily Market Report](https://www.polymarketexchange.com/daily-market-report.html) and [Time & Sales](https://www.polymarketexchange.com/time-and-sales.html). A scheduled GitHub Actions job downloads the newest CSVs, joins them, and redeploys this GitHub Pages site. No server, no database, no API keys.

## Using the dashboard

| Control | What it does |
|---|---|
| **Volume must be below** | Your ceiling. Type `10000`, `10k`, or `1.5m`, use the log slider ($100–$1,000,000), or tap a preset chip. "Below" is strict: `volume < threshold`. |
| **$ volume / Contracts toggle** | Which volume to threshold and rank by. `$ volume` = Σ(price × quantity) from Time & Sales. `Contracts` = Daily Market Report contract volume. Both columns are always shown. |
| **Minimum volume** | Floor in the same units, to hide dust (most contracts trade only a few dollars a day). |
| **Search** | Filters description + symbol (e.g. `bitcoin`, `aec-nba`). |
| **Show top / Sort by** | Row limit (25–500) and ranking (volume, trades, or open interest). |
| **Hide combo contracts** | Removes `crossd-*` combination contracts, which often print single round-size trades. |
| **Download CSV** | Exports all matching markets (up to 10,000) with settlement price and full fields. |
| **Click a market** | Opens the market detail view (below). |

Rows are **one contract (symbol) each** — one outcome of an event — because that is the granularity the exchange reports at. Only contracts that actually traded in the session are included. Filters are saved in the URL, so views are shareable (e.g. `?thr=10000&metric=dv&limit=100`).

### Market detail view: legs, full report fields, and the trade tape

Clicking any market in the list opens its detail view (shareable via `?market=<symbol>&leg=<symbol>`):

- **All legs of the market** in one table — $ volume, contracts, trades, VWAP, last, settlement, open interest — including legs that did not trade this session (`no trades` badge). Legs are searchable and sorted by $ volume.
- **Per leg: every Daily Market Report field** exactly as published (Report ID, maturity date/time, strike, all six volume components, bid/offer/trade price ranges, open interest, settlement).
- **Per leg: its Time & Sales trades** — tape stats (trade count, $/contract volume, VWAP, open/high/low/last, first→last time, largest trade), a price chart, the trade-by-trade table (ET), and a CSV download of the stored tape. Snapshots store the **most recent 200 trades per leg** (98.6% of traded legs are fully covered at that cap in a typical session); busier legs also carry 30-minute bars across the whole session for the chart, and the view links the exchange's full Time & Sales CSV for every print.

**How legs are determined:** the exchange reports publish no market/event ID, so legs are inferred from symbol structure: contracts are grouped when their symbols share a prefix after dropping the final leg token past the first date in the symbol. That groups winner outcomes (`tec-mls-winner-2026-11-07-*`), line ladders (`tsc-nba-bos-dal-2026-11-30-*pt5`, with halves/quarters/team-totals as separate groups), strike ladders, and player-prop lines, while moneylines, crypto time-window contracts (`...-0545z`), and `crossd-*` combination contracts remain single-contract groups (a combination's component legs are not listed anywhere in the reports). Each detail view shows its inferred group key so the grouping is auditable.

## Keeping data fresh: automatic + manual runs

**Automatic:** [`.github/workflows/update-dashboard.yml`](.github/workflows/update-dashboard.yml) runs at **05:45 and 17:45 UTC daily**. The exchange posts Time & Sales at ~6:00 PM ET and the Daily Market Report at ~midnight ET, so the 05:45 UTC run (12:45 AM EST / 1:45 AM EDT) picks up each new trade date; the second run retries late postings and corrected files. GitHub can delay scheduled runs, and files are occasionally revised — hence the manual path:

**Manual (the button on the site):**

1. On the dashboard, click **↻ Check for new data**. Your browser reads the exchange's report manifests live and the status pill switches to **“Newer data available”** when the page is behind.
2. Click **▶ Run update on GitHub** — it opens this repo's workflow page.
3. Click **Run workflow → Run workflow** (optionally enter a specific `business_date`). You must be signed in to GitHub with **write access** to this repo — a static Pages site cannot start Actions runs by itself without exposing a token, so the button deep-links you to the one-click runner instead.
4. Wait for the run (a few minutes: the Time & Sales CSV alone is hundreds of MB), then reload the dashboard.

The same workflow also runs whenever `index.html`, `assets/`, or `scripts/` change on `main`, so code deploys always ship with fresh data. If a run fails (e.g. the exchange hasn't posted yet), the previously deployed snapshot stays live and its trade date remains visible at the top of the page.

## How it works

```text
polymarketexchange.com
  ├─ /files/daily-market-report/manifest.json ──► YYYYMMDD-daily-market-report.csv
  └─ /files/time-and-sales/manifest.json      ──► YYYYMMDD-time-and-sales.csv
                          │
        scripts/build_data.py  (Python 3 stdlib only, streams both CSVs)
          • picks latest Daily Market Report date (or --date)
          • joins the same-date Time & Sales file on Symbol
          • $ volume / trades / VWAP / last  ← Time & Sales
          • contract volume / OI / description / maturity ← Daily Market Report
          • groups symbols into markets (legs) by shared symbol prefix
                          │
                   data/markets.json  (columnar, gzip-friendly, sorted by $ volume)
                   data/details/NN.json × 64 shards — per market group: every
                     leg's remaining Daily Market Report fields + its trade tape
                     (recent 200 trades, 30-min bars when truncated). Shards
                     load lazily, only when a market is clicked.
                          │
        GitHub Actions ──► _site/ (index.html + assets/ + data/) ──► GitHub Pages
```

- The two files with the same date cover the same session (**17:00 ET → 17:00 ET**; e.g. `20261201` = Nov 30 17:00 ET to Dec 1 17:00 ET). If Time & Sales for that date is missing, the build falls back to the latest available file and flags `dateMismatchFallback` in the data and UI.
- **Contract volume** = Trade + Block + Exchange-for-Physical + Exchange-for-Risk + Threshold + Other volume columns from the Daily Market Report.
- A typical session currently has ~280k traded contracts, ~7M trades, and ~$119M total dollar volume; only ~1,300 markets exceed $10k, which is exactly why the “just below the threshold” view is useful. The full traded set ships in `markets.json` (compact columnar encoding; GitHub Pages gzips it) and is filtered entirely in your browser. Detail shards add every Daily Market Report leg (including untraded ones) and ~2.0M stored trades; each shard is ~2 MB raw and is fetched only on click.
- Data is deployed as a Pages **artifact**, not committed back to git — so the repo stays small and history stays clean.

## Run locally

```bash
git clone https://github.com/chrislin9/pm-scope.git
cd pm-scope

# Build real data (downloads ~100 MB Daily Market Report + ~650 MB Time & Sales)
python3 scripts/build_data.py --out data

# Or: a specific trade date / Daily Market Report only (faster, no $ volume)
python3 scripts/build_data.py --out data --date 2026-12-01
python3 scripts/build_data.py --out data --skip-ts

# Serve (fetch() needs http, not file://)
python3 -m http.server 8000
# open http://localhost:8000
```

## Tests

```bash
python3 -m unittest discover -s tests -v   # CSV parsers, join, date picking
node tests/app.test.js                     # threshold parsing + filter logic
```

Both also run inside the GitHub Actions workflow before every deploy; a failing test blocks publication and the last good snapshot stays live.

## Project layout

```text
index.html                              dashboard page
assets/app.js                           filtering, rendering, freshness check
assets/styles.css                       styling (no frameworks/CDNs)
scripts/build_data.py                   manifest → CSV → markets.json pipeline
tests/test_build_data.py, tests/app.test.js
.github/workflows/update-dashboard.yml  cron + manual dispatch + Pages deploy
data/markets.json                       generated locally only (git-ignored; in CI it is a deploy artifact)
```

## One-time GitHub setup (already done for this repo)

The workflow enables Pages with `actions/configure-pages` (`enablement: true`). If you fork this: push to `main`, then run **Actions → Update dashboard data → Run workflow** once. If your org blocks auto-enablement, set **Settings → Pages → Build and deployment → Source: GitHub Actions** manually. Also update the repo URL in `index.html` and the live link above (the dashboard derives its workflow links from the `*.github.io` hostname automatically).

## Limitations

- End-of-day data only (one snapshot = the latest completed session). There is no intraday feed on the exchange site to poll.
- The list is contract-level; the detail view groups contracts into markets by inferred symbol prefix (no official market ID exists in the reports), so an occasional grouping may split or merge differently from Polymarket's own UI. The inferred group key is always shown.
- Stored trade tapes are capped at the most recent 200 trades per leg (full-session stats and 30-minute bars are computed from the complete tape, and the detail view links the exchange CSV for every print).
- Polymarket US (the CFTC-regulated DCM at polymarketexchange.com) only — this is not polymarket.com (international) data.

Unofficial tool. Not affiliated with Polymarket. Not financial advice.
