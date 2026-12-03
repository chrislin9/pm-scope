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
        self.assertEqual(set(dmr["contracts"]), {"aaa-one", "ccc-three"})  # zero-volume dropped from traded
        self.assertEqual(dmr["contracts"]["aaa-one"]["contractVolume"], 105)  # 100 trade + 5 block
        self.assertEqual(dmr["contracts"]["aaa-one"]["description"], "Alpha market, yes?")
        # ... but every leg (incl. zero-volume) is kept with all DMR columns.
        self.assertEqual(set(dmr["allContracts"]), {"aaa-one", "bbb-two", "ccc-three"})
        rec = dmr["allContracts"]["aaa-one"]
        self.assertEqual(rec["volumes"], [100, 5, 0, 0, 0, 0])
        self.assertEqual(rec["reportId"], "1")
        self.assertEqual(rec["strikePrice"], "1")
        self.assertEqual(rec["maturityTime"], "16:20:09-05:00")

    def test_aggregate_ts(self):
        ts = bd.aggregate_ts(io.StringIO(TS_CSV))
        self.assertEqual(ts["tradeCount"], 4)
        self.assertEqual(ts["badRows"], 1)
        e = ts["bySymbol"]["aaa-one"]
        qty, dollar, count, last = e[0], e[1], e[2], e[3]
        self.assertAlmostEqual(qty, 30)
        self.assertAlmostEqual(dollar, 0.5 * 10 + 0.6 * 20)
        self.assertEqual(count, 2)
        self.assertAlmostEqual(last, 0.60)
        self.assertAlmostEqual(e[6], 0.60)  # high
        self.assertAlmostEqual(e[7], 0.50)  # low
        self.assertEqual(len(e[9]), 2)      # tape
        self.assertLess(e[4], e[5])         # first < last ms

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


class TestGrouping(unittest.TestCase):
    CASES = {
        "tec-mls-winner-2026-11-07-laf": "tec-mls-winner-2026-11-07",
        "tsc-nba-bos-dal-2026-11-30-219pt5": "tsc-nba-bos-dal-2026-11-30",
        "asc-nba-sa-mil-2026-11-30-neg-8pt5": "asc-nba-sa-mil-2026-11-30-neg",
        "astatc-nfl-car-tb-2026-11-30-td-bucirv-gte1": "astatc-nfl-car-tb-2026-11-30-td-bucirv",
        "aachc-ufc-heavyw-2026-12-31-champ-serpav": "aachc-ufc-heavyw-2026-12-31-champ",
        "cpc-btc-above-hr-2026-12-01-0000z-59500": "cpc-btc-above-hr-2026-12-01-0000z",
        "aec-nfl-car-tb-2026-11-30": "aec-nfl-car-tb-2026-11-30",
        "cpc-btc-updown-5m-2026-12-01-0545z": "cpc-btc-updown-5m-2026-12-01-0545z",
        "aec-ebb-det-okc-2026-12-01-dh3": "aec-ebb-det-okc-2026-12-01-dh3",
        "crossd-a0450fed34889953": "crossd-a0450fed34889953",
        "gsc-usfedgvmt-by-2026-12-31-2026-12-12": "gsc-usfedgvmt-by-2026-12-31",
        "nclphc-congress-senmajldr-120-chusch": "nclphc-congress-senmajldr-120-chusch",
    }

    def test_group_key_cases(self):
        for symbol, expected in self.CASES.items():
            self.assertEqual(bd.group_key(symbol), expected, symbol)

    def test_fnv1a_vectors(self):
        # Keep in sync with the vectors asserted in tests/app.test.js.
        self.assertEqual(bd.fnv1a_32(""), 0x811C9DC5)
        self.assertEqual(bd.fnv1a_32("a"), 0xE40C292C)
        self.assertEqual(bd.shard_index("tsc-nba-bos-dal-2026-11-30", 64), 60)
        self.assertEqual(bd.shard_index("tec-mls-winner-2026-11-07", 64), 32)


class TestTapeAndDetails(unittest.TestCase):
    def test_parse_ts_ms(self):
        from datetime import datetime
        for raw in ["2026-12-01T17:00:00.074403055-05:00",
                    "2026-12-01T17:00:00-04:00",
                    "2026-11-30T17:00:00.5-05:00"]:
            expected = int(datetime.fromisoformat(raw).timestamp() * 1000)
            self.assertEqual(bd.parse_ts_ms(raw), expected, raw)
        self.assertIsNone(bd.parse_ts_ms("not-a-time"))

    def test_tape_cap_keeps_most_recent_and_bars(self):
        rows = ["Transaction Time,Symbol,Last Price,Last Quantity"]
        for i in range(10):
            rows.append(f"2026-11-30T17:{i:02d}:00-05:00,leg-x,{0.1 * (i + 1):.2f},1")
        ts = bd.aggregate_ts(io.StringIO("\n".join(rows) + "\n"), tape_cap=3)
        e = ts["bySymbol"]["leg-x"]
        self.assertEqual(e[2], 10)                     # full count kept
        self.assertEqual([t[1] for t in e[9]], [0.80, 0.90, 1.00])  # most recent 3
        leg = bd.leg_detail("leg-x", {
            "reportId": "9", "maturityTime": "t", "strikePrice": "1",
            "volumes": [0]*6, "bidRange": [0, 0], "offerRange": [0, 0], "tradeRange": [0, 0],
            "description": "d", "maturityDate": "m", "openInterest": 0,
            "contractVolume": 0, "settlementPrice": 0,
        }, e, traded=True)
        self.assertEqual(leg["tape"]["n"], 10)
        self.assertEqual(len(leg["tape"]["dt"]), 3)
        self.assertIn("bars", leg["tape"])  # truncated -> bars present

    def test_build_details_shards(self):
        dmr_csv = "\n".join([
            DMR_HEADER,
            '1,2026-12-01,tsc-x-a-b-2026-11-30-10pt5,2027-01-01,16:20:09-05:00,1,Over 10.5,100,50,0,0,0,0,0,0,0,0,0,0,0,0.5',
            '2,2026-12-01,tsc-x-a-b-2026-11-30-20pt5,2027-01-01,16:20:09-05:00,2,Over 20.5,100,0,0,0,0,0,0,0,0,0,0,0,0,0.5',
            '3,2026-12-01,crossd-abc123,2027-01-01,16:20:09-05:00,1,Combo,100,5,0,0,0,0,0,0,0,0,0,0,0,1',
        ]) + "\n"
        dmr = bd.parse_dmr(io.StringIO(dmr_csv))
        shards, stats = bd.build_details(dmr, None, 64)
        idx = bd.shard_index("tsc-x-a-b-2026-11-30", 64)
        legs = shards[idx]["tsc-x-a-b-2026-11-30"]["legs"]
        self.assertEqual(set(legs), {"tsc-x-a-b-2026-11-30-10pt5", "tsc-x-a-b-2026-11-30-20pt5"})
        self.assertNotIn("base", legs["tsc-x-a-b-2026-11-30-10pt5"])       # traded leg
        self.assertEqual(legs["tsc-x-a-b-2026-11-30-20pt5"]["base"]["d"], "Over 20.5")  # zero-volume leg
        self.assertEqual(stats["multiLegGroups"], 1)
        groups, per_row, sizes = bd.assign_groups(
            [{"symbol": "tsc-x-a-b-2026-11-30-10pt5"}, {"symbol": "crossd-abc123"}], dmr["allContracts"])
        self.assertEqual(groups[per_row[0]], "tsc-x-a-b-2026-11-30")
        self.assertEqual(sizes[per_row[0]], 2)   # counts the zero-volume leg too
        self.assertEqual(sizes[per_row[1]], 1)


if __name__ == "__main__":
    unittest.main()
