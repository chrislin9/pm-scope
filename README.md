# PM Scope

A GitHub Pages dashboard of the **top Polymarket US markets under a daily volume threshold**.
Pick a threshold (e.g. $10K) to see every market whose volume for the trade date is below it,
ranked from the highest volume down, plus a distribution of where those markets fall.

Data comes from the exchange's public reports, refreshed by a scheduled GitHub Actions job:

| Source | What it adds | Published |
|---|---|---|
| [Time & Sales](https://www.polymarketexchange.com/time-and-sales.html) | every trade → dollar volume (Σ price × qty), contracts, trade count, VWAP, day range, last price | ~6:30 PM ET |
| [Daily Market Report](https://www.polymarketexchange.com/daily-market-report.html) | market descriptions, open interest, settlement price | ~11 PM–midnight ET |

A trade date runs 5 PM–5 PM ET. Both index pages are JavaScript shells over
`/files/<report>/manifest.json`, so the builder reads those manifests and streams the CSVs
(~640 MB and ~90 MB per day) without storing them. Ranking simply uses each leg's built
dollar volume; the builder does not cross-check Daily Market Report contract volumes
against Time & Sales.

## Market drill-down

Click any market in the list to open a panel with:

- **The market and all its legs.** Each leg (contract) has every Daily Market Report column:
  report ID, maturity, strike, open interest, trade/block/EFP/EFR/threshold/other volume,
  bid/offer/trade ranges and settlement price. Each also shows its Time & Sales dollar volume,
  trade count, VWAP and low/high. Big markets (whole-game player props run to ~400 legs) get a
  filter and a "traded only" toggle. Legs CSV export.
- **The selected leg's trades.** Every field for the leg, a price chart and a volume chart for its
  active hours, and the trade list (time to the millisecond in ET, price, contracts, notional) with
  CSV export. Links go to the full upstream CSVs.

The panel URL is shareable (`?leg=<symbol>&gs=<shard>`).

How it's built and its limits:

- **Market = symbol stem.** The reports have no market ID, so legs are grouped by the symbol up to its
  date token (`asc-nba-den-det-2026-11-30-pos-3pt5` → market `asc-nba-den-det-2026-11-30`). Symbols
  without a date fall back to shared prefixes. Combination contracts (`crossd-*`) don't name their
  component markets, so each stands alone.
- **Trades.** Each leg keeps its most recent 1,000 trades (`--trades-cap`). Older trades are rolled into
  5-minute bars, so the charts still cover the whole day. Individual trades are kept for the latest
  3 trade dates (`--trade-days`). Older days keep the legs and stats. That keeps the site around
  ~220 MB (Pages allows 1 GB). Each click loads one ~50–250 KB shard.
- **A quirk in the report.** Its *Offer* and *Trade* price columns are 0 for every traded contract,
  and its *Low/High Bid* columns equal the day's lowest/highest Time & Sales trade price for
  ~99.9% of contracts. The panel shows the report's own column names and notes this per market
  with the actual match count.

## Setup (one time)

1. Push this repository to GitHub.
2. **Settings → Pages → Build and deployment → Source: GitHub Actions.**
3. **Actions → Update dashboard → Run workflow.** The first run backfills the last 7 trade dates
   (a few minutes). The site will be at `https://<user>.github.io/<repo>/`.

After that, the schedule takes over.

## How updates work

- `.github/workflows/update.yml` runs several times a day around the upstream publish times
  (plus on pushes to `site/`, `scripts/`, or the workflow).
- `scripts/build_data.py` compares upstream ETags with what the live site was built from.
  If nothing changed, it exits in seconds and nothing is deployed. Otherwise it rebuilds only the
  changed days and carries the rest over from the live site, so **no data is ever committed to git**.
- If a day's Time & Sales is out but its Daily Market Report isn't yet, the day is built with
  descriptions from the previous report and flagged. It's rebuilt automatically when the report lands.
- Each scheduled run re-enables the workflow through the API so GitHub's 60-day inactivity rule
  doesn't switch the schedule off.

### Manual run button

The dashboard checks the upstream manifests from your browser (they allow CORS). When newer data
is out than what's deployed, it shows a banner. **Run update** (top right, or in the banner) offers two options:

1. **Open the workflow on GitHub** and click *Run workflow* (needs write access to the repo).
2. **Run it from the page**: paste a
   [fine-grained token](https://github.com/settings/personal-access-tokens/new) scoped to this
   repository with **Actions: Read and write**. It's kept only in your browser's localStorage. The page
   then dispatches the workflow, follows the run, and reloads when the new data is live.
   (A static site can't hold a secret, so the token never goes into the site.)

Tick *Rebuild even if the upstream reports haven't changed* to force a rebuild of the latest day.

## Dashboard notes

- **Threshold** is strict ("under $10,000"), applied to dollar volume or contracts (toggle).
  Threshold, measure, filters, and date are kept in the URL, so links are shareable.
- **Category and Product** filters narrow the list (Sports, Politics, Culture, Crypto,
  Finance & economics, Tech & AI, Weather & climate, Other). The reports publish no category,
  so it is derived in the browser from each symbol's product/league tokens
  ([classify.js](site/classify.js)); combination contracts count as Other. Products are listed A–Z.
- **Volume per** chooses what the threshold applies to. *Each leg* (default) lists legs whose
  own volume is below the threshold. *Whole market* lists one row per market, ranked by the
  total volume summed across all of its legs — a market appears only when that sum is below
  the threshold, even if every leg alone would pass (e.g. legs of $600 + $600 fail a $1,000
  whole-market query). It works with either measure (dollars or contracts) and with the
  category, product, and search filters; a market matches a search when any of its legs does.
- **Search** has two scopes. *All text* matches symbol + description as before. *People in legs*
  matches only each leg's named person — a last name is enough (`burrow`, `towns`, `trump`) —
  including legs whose description is just a line ("40.5 Passing TDs"), where the name is
  recovered from the symbol's person code. Tick *Include legs that didn't trade* to also scan
  every leg in the day's market shards. The same person matching powers the leg filter inside
  a market's detail view.
- **Combination contracts** (`crossd-*`, multi-leg parlays with opaque IDs) are about 90% of all traded
  symbols, so they're hidden by default. Turning on *Include combos* adds those with at least $1,000
  of dollar volume. Smaller ones appear only in the day totals.
- Prices are per $1 contract and shown in cents. *Download CSV* exports the current list.

## Local development

```bash
python3 scripts/build_data.py --out _site --keep-days 1   # stdlib only, ~45 s per day
cp -R site/. _site/
python3 -m http.server -d _site 8000                      # http://localhost:8000
```

Useful flags: `--prev-url <live site>` (carry over built days), `--force`, `--keep-days N`,
`--trade-days N`, `--trades-cap N`, `--combo-min-usd X`, and `--base file:///path/to/mirror` for offline testing.
