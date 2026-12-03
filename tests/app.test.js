const assert = require("assert");
const app = require("../assets/app.js");

// parseThreshold
assert.strictEqual(app.parseThreshold("10000"), 10000);
assert.strictEqual(app.parseThreshold("10k"), 10000);
assert.strictEqual(app.parseThreshold("10K"), 10000);
assert.strictEqual(app.parseThreshold("$1.5m"), 1500000);
assert.strictEqual(app.parseThreshold(" 25,000 "), 25000);
assert.ok(Number.isNaN(app.parseThreshold("abc")));
assert.ok(Number.isNaN(app.parseThreshold("")));

// fmtMoney keeps cents so $9,999.99 never displays as $10,000 under a strict threshold
assert.strictEqual(app.fmtMoney(9999.99), "$9,999.99");
assert.strictEqual(app.fmtMoney(10000), "$10,000");
assert.strictEqual(app.fmtMoney(null), "—");

// decode + filter: strict below, metric, nulls, combos, min, search
const cols = {
  s: ["a-big", "b-just-under", "c-mid", "crossd-x1", "d-null-dollar", "e-dust"],
  d: ["Big", "Just Under Bitcoin", "Mid", "Combo", "No TS", "Dust"],
  m: ["2027-01-01","","","","",""],
  oi: [1,2,3,4,5,6],
  cv: [99999, 20000, 100, 10001, 5000, 2],
  dv: [50000, 9999.99, 50, 9999, null, 0.5],
  n: [10, 20, 30, 1, 0, 1],
  vw: [0.5,0.5,0.5,0.99,null,0.25],
  lp: [0.5,0.5,0.5,0.99,null,0.25],
  sp: [0,0,0,0,0,0],
};
const rows = app.decodeColumnar(cols);
const base = { threshold: 10000, minVolume: 0, metric: "dv", query: "", hideCombos: false, sort: "volume" };
assert.deepStrictEqual(app.filterMarkets(rows, base).map(r=>r.s),
  ["b-just-under","crossd-x1","c-mid","e-dust"], "strict < threshold, null $ excluded, desc order");
assert.deepStrictEqual(app.filterMarkets(rows, {...base, hideCombos:true}).map(r=>r.s),
  ["b-just-under","c-mid","e-dust"]);
assert.deepStrictEqual(app.filterMarkets(rows, {...base, minVolume:100}).map(r=>r.s),
  ["b-just-under","crossd-x1"]);
assert.deepStrictEqual(app.filterMarkets(rows, {...base, query:"bitcoin"}).map(r=>r.s),
  ["b-just-under"]);
// contract metric includes null-dollar row, strict < on contracts
assert.deepStrictEqual(app.filterMarkets(rows, {...base, metric:"cv", threshold:10000}).map(r=>r.s),
  ["d-null-dollar","c-mid","e-dust"]);
// exactly-at-threshold excluded
assert.deepStrictEqual(app.filterMarkets(rows, {...base, threshold:9999.99}).map(r=>r.s),
  ["crossd-x1","c-mid","e-dust"]);
// sort by trades
assert.deepStrictEqual(app.filterMarkets(rows, {...base, sort:"trades"}).map(r=>r.s),
  ["c-mid","b-just-under","crossd-x1","e-dust"]);

// manifest date
assert.strictEqual(app.latestManifestDate([{filename:"20251101-x.csv"},{filename:"20261201-x.csv"},{filename:"junk"}]), "2026-12-01");
assert.strictEqual(app.latestManifestDate([]), null);

// FNV-1a shard parity with scripts/build_data.py (same vectors asserted there)
assert.strictEqual(app.fnv1a32(""), 0x811c9dc5);
assert.strictEqual(app.fnv1a32("a"), 0xe40c292c);
assert.strictEqual(app.shardIndex("tsc-nba-bos-dal-2026-11-30", 64), 60);
assert.strictEqual(app.shardIndex("tec-mls-winner-2026-11-07", 64), 32);

// leg labels
assert.strictEqual(app.legLabel("tsc-nba-bos-dal-2026-11-30-219pt5", "tsc-nba-bos-dal-2026-11-30"), "219pt5");
assert.strictEqual(app.legLabel("crossd-abc", "crossd-abc"), "crossd-abc");

// group index decodes; missing gi column (v1 files) stays null
const colsG = JSON.parse(JSON.stringify(cols)); colsG.gi = [3, 3, 1, 2, 4, 5];
assert.strictEqual(app.decodeColumnar(colsG)[0].gi, 3);
assert.strictEqual(rows[0].gi, null);

// mergeLeg: traded leg uses markets row; zero-volume leg falls back to shard base
const detailLeg = { rid: "7", mt: "16:20:09-05:00", k: "2", vol: [50, 5, 0, 0, 0, 0], bid: [0.1, 0.2], off: [0, 0], trp: [0.4, 0.6],
  tape: { n: 2, qv: 55, dv: 27.5, f: 1000, l: 2000, hi: 0.6, lo: 0.4, big: [2000, 0.5, 40], t0: 1000, dt: [0, 1000], p: [0.4, 0.6], q: [15, 40] } };
const tradedLeg = app.mergeLeg("s1", detailLeg, rows[2]);
assert.strictEqual(tradedLeg.traded, true);
assert.strictEqual(tradedLeg.d, "Mid");
const zeroLeg = app.mergeLeg("s2", { ...detailLeg, tape: undefined, base: { d: "Over 20.5", m: "2027-01-01", oi: 100, cv: 0, sp: 0.5 } }, null);
assert.strictEqual(zeroLeg.traded, false);
assert.strictEqual(zeroLeg.d, "Over 20.5");
assert.strictEqual(zeroLeg.n, 0);

// DMR field rows: all 21 columns in file order
const fieldRows = app.dmrFieldRows(tradedLeg, "2026-12-01");
assert.strictEqual(fieldRows.length, 21);
assert.deepStrictEqual(fieldRows[0], ["Report ID", "7", "text"]);
assert.deepStrictEqual(fieldRows[8], ["Trade Volume", 50, "num"]);
assert.deepStrictEqual(fieldRows[9], ["Block Volume", 5, "num"]);
assert.strictEqual(fieldRows[20][0], "Settlement Price");

// tape decode: offsets become absolute ms, dollar value derived
const tape = app.decodeTape(detailLeg.tape);
assert.strictEqual(tape.length, 2);
assert.strictEqual(tape[1].ms, 2000);
assert.ok(Math.abs(tape[1].dv - 24) < 1e-9);

// ET formatting renders the exchange timezone label
assert.ok(app.fmtTimeET(1764622800000).endsWith(" ET"));

console.log("app.js pure-function tests: ALL PASS");
