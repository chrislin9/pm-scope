"""Unit tests for scripts/build_data.py (schema 2) using tiny in-memory fixtures.

Run: python3 -m unittest discover -s tests -v

These tests were rewritten when the builder moved from the single
``data/markets.json`` output to the per-day index/rows/shards layout that
``site/app.js`` consumes. The old function names (``parse_dmr``,
``aggregate_ts``, ``group_key``, ...) no longer exist; the current API is
``read_daily_market_report``, ``aggregate_time_and_sales``, ``group_keys``,
``TimestampParser``, ``load_manifest`` (file:// works), and ``main``.
"""
import csv
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import build_data as bd

DMR_HEADER = (
    "Report ID,Business Date,Symbol,Maturity Date,Maturity Time,Strike Price,Description,"
    "Open Interest,Trade Volume,Block Volume,Exchange for Physical Volume,"
    "Exchange for Risk Volume,Threshold Volume,Other Volume,Low Bid Price,High Bid Price,"
    "Low Offer Price,High Offer Price,Low Trade Price,High Trade Price,Settlement Price"
)

DMR_CSV = "\n".join([
    DMR_HEADER,
    # DMR trade volume (999) deliberately disagrees with Time & Sales (30):
    # the builder must not cross-check the two reports.
    '1,2026-12-01,tsc-x-a-b-2026-11-30-10pt5,2027-01-01,16:20:09-05:00,1,"Over 10.5, total",1000,999,5,0,0,0,0,0.1,0.2,0,0,0,0,0.15',
    '2,2026-12-01,tsc-x-a-b-2026-11-30-20pt5,2027-01-01,16:20:09-05:00,2,Over 20.5,2000,0,0,0,0,0,0,0.1,0.2,0,0,0,0,0.50',
]) + "\n"

TAS_CSV = "\n".join([
    "Transaction Time,Symbol,Last Price,Last Quantity",
    "2026-11-30T17:00:00-05:00,tsc-x-a-b-2026-11-30-10pt5,0.50,10",
    "2026-11-30T17:01:00-05:00,tsc-x-a-b-2026-11-30-10pt5,0.60,20",
    "2026-11-30T17:02:00-05:00,crossd-abc123,0.10,5",
    "bad,row",
]) + "\n"


def reader(text: str):
    return csv.reader(io.StringIO(text))


class TestHelpers(unittest.TestCase):
    def test_fnv1a_vectors(self):
        # Keep in sync with the vectors asserted in tests/app.test.js.
        self.assertEqual(bd.fnv1a(""), 0x811C9DC5)
        self.assertEqual(bd.fnv1a("a"), 0xE40C292C)
        self.assertEqual(bd.fnv1a("tsc-nba-bos-dal-2026-11-30") % 64, 60)
        self.assertEqual(bd.fnv1a("tec-mls-winner-2026-11-07") % 64, 32)

    def test_num_rnd_combo(self):
        self.assertEqual(bd.num("2.5"), 2.5)
        self.assertIsNone(bd.num(""))
        self.assertIsNone(bd.num(None))
        self.assertIsNone(bd.rnd(None, 2))
        self.assertEqual(bd.rnd(2.0, 2), 2)  # integers lose their ".0"
        self.assertEqual(bd.rnd(2.345, 2), 2.35 if round(2.345, 2) == 2.35 else round(2.345, 2))
        self.assertTrue(bd.is_combo("crossd-abc"))
        self.assertFalse(bd.is_combo("tsc-abc"))

    def test_timestamp_parser(self):
        from datetime import datetime
        parser = bd.TimestampParser()
        for raw in ["2026-12-01T17:00:00.074403055-05:00",
                    "2026-12-01T17:00:00-04:00",
                    "2026-11-30T17:00:00.5-05:00"]:
            expected = int(datetime.fromisoformat(raw).timestamp() * 1000)
            self.assertEqual(parser.ms(raw), expected, raw)
        with self.assertRaises(ValueError):
            parser.ms("not-a-time")


class TestGrouping(unittest.TestCase):
    def test_group_keys_date_stem(self):
        # Market = symbol up to and including its date token (README).
        out = bd.group_keys({
            "tsc-nba-bos-dal-2026-11-30-219pt5",
            "asc-nba-den-det-2026-11-30-pos-3pt5",
            "aec-nfl-car-tb-2026-11-30",
            "cpc-btc-updown-5m-2026-12-01-0545z",
        })
        self.assertEqual(out["tsc-nba-bos-dal-2026-11-30-219pt5"], "tsc-nba-bos-dal-2026-11-30")
        self.assertEqual(out["asc-nba-den-det-2026-11-30-pos-3pt5"], "asc-nba-den-det-2026-11-30")
        self.assertEqual(out["aec-nfl-car-tb-2026-11-30"], "aec-nfl-car-tb-2026-11-30")
        self.assertEqual(out["cpc-btc-updown-5m-2026-12-01-0545z"], "cpc-btc-updown-5m-2026-12-01")

    def test_group_keys_fallbacks(self):
        out = bd.group_keys({"ipcc-2026ipos-canva", "ipcc-2026ipos-stripe",
                             "nclphc-congress-senmajldr-120-chusch", "crossd-a0450fed34889953"})
        # No date token: siblings share the stem, singles stand alone.
        self.assertEqual(out["ipcc-2026ipos-canva"], "ipcc-2026ipos")
        self.assertEqual(out["ipcc-2026ipos-stripe"], "ipcc-2026ipos")
        self.assertEqual(out["nclphc-congress-senmajldr-120-chusch"],
                         "nclphc-congress-senmajldr-120-chusch")
        # Combination contracts are always their own market.
        self.assertEqual(out["crossd-a0450fed34889953"], "crossd-a0450fed34889953")


class TestParsers(unittest.TestCase):
    def test_read_daily_market_report_keeps_every_leg(self):
        dmr = bd.read_daily_market_report(reader(DMR_CSV))
        self.assertEqual(dmr["business_date"], "2026-12-01")
        # Every leg is kept, including the zero-volume one.
        self.assertEqual(set(dmr["legs"]),
                         {"tsc-x-a-b-2026-11-30-10pt5", "tsc-x-a-b-2026-11-30-20pt5"})
        leg = dmr["legs"]["tsc-x-a-b-2026-11-30-10pt5"]
        self.assertEqual(leg[bd.DMR_IDX["report_id"]], 1)
        self.assertEqual(leg[bd.DMR_IDX["description"]], "Over 10.5, total")
        self.assertEqual(leg[bd.DMR_IDX["trade_volume"]], 999)
        self.assertEqual(leg[bd.DMR_IDX["block_volume"]], 5)
        self.assertEqual(leg[bd.DMR_IDX["open_interest"]], 1000)
        self.assertEqual(leg[bd.DMR_IDX["settle"]], 0.15)
        self.assertEqual(dmr["legs"]["tsc-x-a-b-2026-11-30-20pt5"][bd.DMR_IDX["trade_volume"]], 0)

    def test_aggregate_time_and_sales(self):
        tas = bd.aggregate_time_and_sales(reader(TAS_CSV), keep_trades=True, cap=1000)
        self.assertEqual(tas["rows"], 3)
        self.assertEqual(tas["skipped"], 1)  # the "bad,row" line
        # agg layout: [contracts, usd, trades, low, high, last, first_ms, last_ms]
        qty, usd, count, low, high, last, first_ms, last_ms = tas["agg"]["tsc-x-a-b-2026-11-30-10pt5"]
        self.assertAlmostEqual(qty, 30)
        self.assertAlmostEqual(usd, 0.5 * 10 + 0.6 * 20)
        self.assertEqual(count, 2)
        self.assertAlmostEqual(low, 0.50)
        self.assertAlmostEqual(high, 0.60)
        self.assertAlmostEqual(last, 0.60)
        self.assertLess(first_ms, last_ms)
        self.assertEqual(len(tas["trades"]["tsc-x-a-b-2026-11-30-10pt5"]), 2)

    def test_trade_cap_rolls_evicted_trades_into_bars(self):
        rows = ["Transaction Time,Symbol,Last Price,Last Quantity"]
        for i in range(10):
            rows.append(f"2026-11-30T17:{i:02d}:00-05:00,leg-x,{0.1 * (i + 1):.2f},1")
        tas = bd.aggregate_time_and_sales(reader("\n".join(rows) + "\n"), keep_trades=True, cap=3)
        self.assertEqual(tas["agg"]["leg-x"][2], 10)  # full trade count kept
        kept = list(tas["trades"]["leg-x"])
        self.assertEqual([round(p, 2) for _ms, p, _q in kept], [0.80, 0.90, 1.00])  # most recent 3
        bars = tas["bars"]["leg-x"]
        self.assertTrue(bars)  # the 7 evicted trades became 5-minute bars
        self.assertEqual(sum(b[5] for b in bars.values()), 7)

    def test_unexpected_headers_raise(self):
        with self.assertRaises(ValueError):
            bd.read_daily_market_report(reader("a,b,c\n1,2,3\n"))
        with self.assertRaises(ValueError):
            bd.aggregate_time_and_sales(reader("a,b,c\n1,2,3\n"), keep_trades=False, cap=0)

    def test_pick_dmr_fallback(self):
        manifest = {"2026-11-30": {"filename": "a.csv"}, "2026-12-02": {"filename": "b.csv"}}
        self.assertEqual(bd.pick_dmr(manifest, "2026-12-02"), ("2026-12-02", {"filename": "b.csv"}))
        # Same-day report not out yet: most recent earlier one is used.
        self.assertEqual(bd.pick_dmr(manifest, "2026-12-01"), ("2026-11-30", {"filename": "a.csv"}))
        self.assertIsNone(bd.pick_dmr(manifest, "2026-11-01"))
        self.assertIsNone(bd.pick_dmr({}, "2026-12-01"))


class TestManifestAndBuild(unittest.TestCase):
    """End-to-end over a tiny file:// mirror of the upstream reports."""

    def _mirror(self, root: Path) -> str:
        tas_dir = root / "files" / "time-and-sales"
        dmr_dir = root / "files" / "daily-market-report"
        tas_dir.mkdir(parents=True)
        dmr_dir.mkdir(parents=True)
        (tas_dir / "20261201-time-and-sales.csv").write_text(TAS_CSV)
        (dmr_dir / "20261201-daily-market-report.csv").write_text(DMR_CSV)
        (tas_dir / "manifest.json").write_text(json.dumps({"files": [
            {"filename": "20261201-time-and-sales.csv", "eTag": "t1", "lastModified": "2026-12-01", "size": 1},
            {"filename": "not-a-report.txt"}]}))
        (dmr_dir / "manifest.json").write_text(json.dumps({"files": [
            {"filename": "20261201-daily-market-report.csv", "eTag": "d1", "lastModified": "2026-12-02", "size": 1}]}))
        return root.as_uri()

    def test_load_manifest_parses_dates(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = self._mirror(Path(tmp))
            manifest = bd.load_manifest(base, bd.TAS)
            # Only YYYYMMDD-prefixed files become trade dates.
            self.assertEqual(set(manifest), {"2026-12-01"})
            self.assertEqual(manifest["2026-12-01"]["eTag"], "t1")

    def test_main_builds_day_index_rows_and_shards(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            base = self._mirror(root / "mirror")
            out = root / "site"
            rc = bd.main(["--out", str(out), "--base", base, "--keep-days", "1"])
            self.assertEqual(rc, 0)

            index = json.loads((out / "data" / "index.json").read_text())
            self.assertEqual(index["schema"], bd.SCHEMA_VERSION)
            self.assertEqual(index["latest"], "2026-12-01")
            self.assertEqual(len(index["days"]), 1)

            day = json.loads((out / "data" / "2026-12-01.json").read_text())
            self.assertEqual(day["columns"], bd.COLUMNS)
            sym_i, desc_i, usd_i = bd.COLUMNS.index("symbol"), bd.COLUMNS.index("description"), bd.COLUMNS.index("usd")
            # Only traded non-combo legs are listed; the $0.50 combo is below
            # the $1,000 floor and the zero-volume leg never traded.
            self.assertEqual([r[sym_i] for r in day["rows"]], ["tsc-x-a-b-2026-11-30-10pt5"])
            self.assertEqual(day["rows"][0][desc_i], "Over 10.5, total")
            self.assertAlmostEqual(day["rows"][0][usd_i], 17.0)
            # No DMR/Time & Sales cross-check is recorded any more, even
            # though the fixture's DMR volume (999) disagrees with TAS (30).
            self.assertNotIn("volume_check", day)
            # Market grouping for whole-market queries: group list + sizes,
            # and each row carries its group index (appended column).
            self.assertEqual(bd.COLUMNS[-1], "group")
            self.assertEqual(day["groups"], ["tsc-x-a-b-2026-11-30"])
            self.assertEqual(day["group_sizes"], [2])  # traded + zero-volume leg
            self.assertEqual(day["rows"][0][bd.COLUMNS.index("group")], 0)
            self.assertEqual(day["totals"]["combos"]["count"], 1)
            self.assertEqual(day["totals"]["combos"]["included"], 0)

            # Group shard holds BOTH legs of the market (traded + zero-volume).
            shard_no = bd.fnv1a("tsc-x-a-b-2026-11-30") % bd.GROUP_SHARDS
            shard = json.loads((out / "data" / "2026-12-01" / "g" / f"{shard_no}.json").read_text())
            legs = shard["groups"]["tsc-x-a-b-2026-11-30"]
            sym_col = shard["columns"].index("symbol")
            self.assertEqual({leg[sym_col] for leg in legs},
                             {"tsc-x-a-b-2026-11-30-10pt5", "tsc-x-a-b-2026-11-30-20pt5"})


if __name__ == "__main__":
    unittest.main()
