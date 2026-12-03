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

console.log("app.js pure-function tests: ALL PASS");
