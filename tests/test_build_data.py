"""Unit tests for scripts/build_data.py using tiny in-memory CSV fixtures.

Run: python3 -m unittest discover -s tests -v
"""
import io
import sys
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
    '1,2026-12-01,aaa-one,2027-01-01,16:20:09-05:00,1,"Alpha market, yes?",1000,100,5,0,0,0,0,0.1,0.2,0,0,0,0,0.15',
    '2,2026-12-01,bbb-two,2027-01-01,16:20:09-05:00,1,Beta market,2000,0,0,0,0,0,0,0.1,0.2,0,0,0,0,0.50',
    '3,2026-12-01,ccc-three,2027-01-01,16:20:09-05:00,1,Gamma market,500,40,0,0,0,0,0,0.1,0.2,0,0,0,0,0.25',
]) + "\n"

TS_CSV = "\n".join([
    "Transaction Time,Symbol,Last Price,Last Quantity",
    "2026-11-30T17:00:00-05:00,aaa-one,0.50,10",
    "2026-11-30T17:01:00-05:00,aaa-one,0.60,20",
    "2026-11-30T17:02:00-05:00,ccc-three,0.25,40",
    "bad,row",
    "2026-12-01T16:59:59-05:00,zzz-ts-only,0.10,5",
]) + "\n"


class TestHelpers(unittest.TestCase):
    def test_file_business_date(self):
        self.assertEqual(bd.file_business_date("20261201-daily-market-report.csv"), "2026-12-01")
        self.assertIsNone(bd.file_business_date("manifest.json"))

    def test_pick_file_latest_and_by_date(self):
        files = [
            {"filename": "20251130-daily-market-report.csv"},
            {"filename": "20261201-daily-market-report.csv"},
            {"filename": "20261202-daily-market-report.csv"},
        ]
        self.assertEqual(bd.pick_file(files, None)["filename"], "20261202-daily-market-report.csv")
        self.assertEqual(bd.pick_file(files, "2026-12-01")["filename"], "20261201-daily-market-report.csv")
        self.assertIsNone(bd.pick_file(files, "2020-01-01"))


class TestParsers(unittest.TestCase):
    def test_parse_dmr_keeps_traded_and_sums_volume_columns(self):
        dmr = bd.parse_dmr(io.StringIO(DMR_CSV))
        self.assertEqual(dmr["totalRows"], 3)
        self.assertEqual(set(dmr["contracts"]), {"aaa-one", "ccc-three"})  # zero-volume dropped
        self.assertEqual(dmr["contracts"]["aaa-one"]["contractVolume"], 105)  # 100 trade + 5 block
        self.assertEqual(dmr["contracts"]["aaa-one"]["description"], "Alpha market, yes?")

    def test_aggregate_ts(self):
        ts = bd.aggregate_ts(io.StringIO(TS_CSV))
        self.assertEqual(ts["tradeCount"], 4)
        self.assertEqual(ts["badRows"], 1)
        qty, dollar, count, last = ts["bySymbol"]["aaa-one"]
        self.assertAlmostEqual(qty, 30)
        self.assertAlmostEqual(dollar, 0.5 * 10 + 0.6 * 20)
        self.assertEqual(count, 2)
        self.assertAlmostEqual(last, 0.60)

    def test_join_sorts_by_dollar_volume_and_counts_orphans(self):
        dmr = bd.parse_dmr(io.StringIO(DMR_CSV))
        ts = bd.aggregate_ts(io.StringIO(TS_CSV))
        markets, dmr_only, ts_only = bd.join_markets(dmr, ts)
        self.assertEqual([m["symbol"] for m in markets], ["aaa-one", "ccc-three"])
        self.assertAlmostEqual(markets[0]["dollarVolume"], 17.0)
        self.assertAlmostEqual(markets[0]["vwap"], 17.0 / 30)
        self.assertEqual(dmr_only, 0)
        self.assertEqual(ts_only, 1)

    def test_join_without_ts_gives_null_dollar_volume(self):
        dmr = bd.parse_dmr(io.StringIO(DMR_CSV))
        markets, dmr_only, _ = bd.join_markets(dmr, None)
        self.assertEqual(dmr_only, 2)
        self.assertTrue(all(m["dollarVolume"] is None for m in markets))

    def test_unexpected_headers_raise(self):
        with self.assertRaises(ValueError):
            bd.parse_dmr(io.StringIO("a,b,c\n1,2,3\n"))
        with self.assertRaises(ValueError):
            bd.aggregate_ts(io.StringIO("a,b,c\n1,2,3\n"))


if __name__ == "__main__":
    unittest.main()
