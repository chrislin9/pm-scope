const assert = require("assert");
const K = require("../site/classify.js");

// normalize: accents, hyphens, apostrophes all become plain spaces/letters
assert.strictEqual(K.normalize("Karl-Anthony Towns"), "karl anthony towns");
assert.strictEqual(K.normalize("Alexandria Ocasio-Cortez"), "alexandria ocasio cortez");
assert.strictEqual(K.normalize("Kylian Mbappé"), "kylian mbappe");
assert.strictEqual(K.normalize(""), "");

// extractPerson: player props name the person after "Will"
assert.strictEqual(
  K.extractPerson("astatc-nba-lac-pho-2026-12-01-pts-dargar-gte20", "Will Darius Garland record at least 20 points in LA Clippers vs. PHO Suns"),
  "Darius Garland");
assert.strictEqual(
  K.extractPerson("tec-pga-heroworl-2026-12-03-w-tigwoo", "Will Tiger Woods win the 2026 Hero World Challenge scheduled for December 3-6 2026"),
  "Tiger Woods");
// team phrasing is not a person
assert.strictEqual(K.extractPerson("atc-epl-bre-ars-2026-12-02-ars", "Will Arsenal FC win against Brentford FC in the Premier League match scheduled for Dec 2 2026"), "");
assert.strictEqual(K.extractPerson("tsc-nba-uta-gs-2026-12-01-216pt5", "Will the total in UTA Jazz vs. GS Warriors be more than 216.5"), "");
assert.strictEqual(K.extractPerson("astatc-nba-ny-chi-2026-12-01-ot", "Will NY Knicks vs. CHI Bulls go to overtime"), "");
assert.strictEqual(K.extractPerson("astatc-lal-fcb-atm-2026-12-02-btts", "Will both teams score in the match between FC Barcelona and Club Atletico de Madrid on 2026-12-02 330PM ET"), "");
assert.strictEqual(K.extractPerson("astatc-lal-rso-rma-2026-12-02-2h", "Will Real Madrid CF win the second half against Real Sociedad de Futbol"), "");
// outcome labels, roles, songs, approval ratings
assert.strictEqual(K.extractPerson("aachc-ufc-lightw-2026-12-31-champ-jusgae", "Justin Gaethje"), "Justin Gaethje");
assert.strictEqual(K.extractPerson("ccrc-sptfy-1-artst-glbl-yr-2026-badbun", "Bad Bunny"), "Bad Bunny");
assert.strictEqual(K.extractPerson("ncpdc-trmpcab-nxtout-2-marrub", "Marco Rubio - Secretary of State"), "Marco Rubio");
assert.strictEqual(K.extractPerson("ccrc-sptfy-n1-song-glbl-yr-2026-endofb", "End of Beginning - Djo"), "Djo");
assert.strictEqual(K.extractPerson("parc-trmpapprv-wk-2026-12-04-gt38pt4", "Trumps Approval Rating on Dec 4 - Above 38.4"), "Trump");
// lines and dates state no person
assert.strictEqual(K.extractPerson("astatc-nfl-passtds-2027-01-10-joebur-40pt5tds", "40.5 Passing TDs"), "");
assert.strictEqual(K.extractPerson("arankc-pga-heroworl-2026-12-06-tigwoofin-top15", "Top 15"), "");
assert.strictEqual(K.extractPerson("apdc-jenhua-nvda-ceo-again-2026-12-31", "By December 31 2026"), "");
assert.strictEqual(K.extractPerson("crossd-0517f46f3da321ae", ""), "");

// symbol person codes
assert.strictEqual(K.expectedCode("Karl-Anthony Towns"), "kartow");
assert.strictEqual(K.expectedCode("Joe Burrow"), "joebur");
assert.strictEqual(K.expectedCode("JD Vance"), "jdvan");
assert.strictEqual(K.expectedCode("Bad Bunny"), "badbun");

// code dictionary recovers people whose legs never state the name
const dict = K.buildCodeDict([
  { sym: "astatc-nfl-kc-lar-2026-12-03-ptd-patmah-gte2", desc: "Will Patrick Mahomes record at least 2 passing touchdowns" },
  { sym: "tec-nfl-mvp-2027-02-11-w-joebur", desc: "Joe Burrow" },
  { sym: "pintc-meet-trump-2026-12-31-jenhua", desc: "Jensen Huang" },
]);
assert.strictEqual(K.personFor("astatc-nfl-passtds-2027-01-10-joebur-40pt5tds", "40.5 Passing TDs", dict), "Joe Burrow");
assert.strictEqual(K.personFor("apdc-jenhua-nvda-ceo-again-2026-12-31", "By December 31 2026", dict), "Jensen Huang");
assert.strictEqual(K.personFor("tsc-nba-uta-gs-2026-12-01-216pt5", "Will the total in UTA Jazz vs. GS Warriors be more than 216.5", dict), "");

// people matching: last name, full name in any casing, hyphenated names
assert.ok(K.personMatches("Patrick Mahomes", "mahomes"));
assert.ok(K.personMatches("Karl-Anthony Towns", "karl anthony towns"));
assert.ok(K.personMatches("Karl-Anthony Towns", "towns"));
assert.ok(K.personMatches("Alexandria Ocasio-Cortez", "ocasio cortez"));
assert.ok(K.personMatches("Donald Trump", "trump"));
assert.ok(!K.personMatches("Patrick Mahomes", "burrow"));
assert.ok(!K.personMatches("", "burrow"));
assert.ok(!K.personMatches("Joe Burrow", "will"));

// all-text matching: every query word must hit the normalized haystack
assert.ok(K.textMatches(K.normalize("aec-nba-min-por-2026-12-01 Who will win MIN Timberwolves"), "nba timberwolves"));
assert.ok(K.textMatches(K.normalize("cpc-btc-updown Will Bitcoin close"), "bitcoin"));
assert.ok(!K.textMatches(K.normalize("cpc-btc-updown Will Bitcoin close"), "ethereum"));

// categories (symbols sampled from a real trade date)
const cat = (s, d = "") => K.categoryOf(s, d);
assert.strictEqual(cat("aec-nba-min-por-2026-12-01"), "sports");
assert.strictEqual(cat("asc-cbb-jackst-mphs-2026-12-02-pos-27pt5"), "sports");
assert.strictEqual(cat("astatc-cs2-foo-2026-12-02-bar"), "sports"); // esports
assert.strictEqual(cat("tec-fide-wcc-2026-12-17-w-gukdom", "Gukesh Dommaraju"), "sports"); // chess
assert.strictEqual(cat("aachc-wk13-2026-12-07-foo"), "sports"); // NFL week marker, no league token
assert.strictEqual(cat("enwc-uspres-nom-dem-2028-aleocc", "Alexandria Ocasio-Cortez"), "politics");
assert.strictEqual(cat("ewc-pres-fra-2027-04-11-marlep", "Marine Le Pen"), "politics");
assert.strictEqual(cat("pic-congress-impeach-2027-06-30-trump", "Donald Trump"), "politics");
assert.strictEqual(cat("tac-oscars-nom-2027-01-31-bestpic-odysse", "The Odyssey"), "culture");
assert.strictEqual(cat("ccrc-sptfy-1-artst-glbl-yr-2026-badbun", "Bad Bunny"), "culture");
assert.strictEqual(cat("tpoyc-2026-zohmam", "Zohran Mamdani"), "culture"); // TIME Person of the Year
assert.strictEqual(cat("cpc-btc-updown-5m-2026-12-02-2025z"), "crypto");
assert.strictEqual(cat("cpceth-eth-updown-15m-2026-12-02-1945z"), "crypto");
assert.strictEqual(cat("cbpac-usfed-hike2-2026-12-31-hike", "Hike"), "finance");
assert.strictEqual(cat("cpic-uscpi-nov-yoy-2026-12-10-gt3pt7pct", "Above 3.7"), "finance");
assert.strictEqual(cat("cpausp-gold-updown-1d-2026-12-01-2315z"), "finance");
assert.strictEqual(cat("kpic-zs-q1eps-2026-12-02-above-1pt19", "Non-GAAP EPS Above 1.19"), "finance");
assert.strictEqual(cat("aimc-anthropic-claude-6-2027-03-31"), "tech");
assert.strictEqual(cat("ipcc-openai-2026-12-31"), "tech"); // AI token beats IPO product
assert.strictEqual(cat("tc-temp-nychigh-2026-12-02-gte48lt49f"), "weather");
assert.strictEqual(cat("raincli-rain-daily-2026-12-02-klax", "Rain in Los Angeles on Dec 2"), "weather");
assert.strictEqual(cat("crossd-0517f46f3da321ae"), "other"); // explicitly multi-category
assert.strictEqual(cat("usgcc-aliens-12-31-2026"), "other");

// category list is label-sorted and labels resolve
const labels = K.CATEGORIES.map((c) => c.label);
assert.deepStrictEqual(labels, [...labels].sort((a, b) => a.localeCompare(b)));
assert.strictEqual(K.categoryLabel("sports"), "Sports");
assert.strictEqual(K.categoryLabel("bogus"), "Other");

// market grouping mirrors group_keys() in scripts/build_data.py
const gk = K.buildGroupKeys([
  "tsc-nba-bos-dal-2026-11-30-219pt5",
  "asc-nba-den-det-2026-11-30-pos-3pt5",
  "aec-nfl-car-tb-2026-11-30",
  "ipcc-2026ipos-canva",
  "ipcc-2026ipos-stripe",
  "nclphc-congress-senmajldr-120-chusch",
  "crossd-a0450fed34889953",
]);
assert.strictEqual(gk.get("tsc-nba-bos-dal-2026-11-30-219pt5"), "tsc-nba-bos-dal-2026-11-30");
assert.strictEqual(gk.get("asc-nba-den-det-2026-11-30-pos-3pt5"), "asc-nba-den-det-2026-11-30");
assert.strictEqual(gk.get("aec-nfl-car-tb-2026-11-30"), "aec-nfl-car-tb-2026-11-30");
assert.strictEqual(gk.get("ipcc-2026ipos-canva"), "ipcc-2026ipos");
assert.strictEqual(gk.get("ipcc-2026ipos-stripe"), "ipcc-2026ipos");
assert.strictEqual(gk.get("nclphc-congress-senmajldr-120-chusch"), "nclphc-congress-senmajldr-120-chusch");
assert.strictEqual(gk.get("crossd-a0450fed34889953"), "crossd-a0450fed34889953");

// whole-market aggregation: totals are sums across legs, rep is the biggest leg
const markets = K.aggregateMarkets([
  { sym: "m-a-2026-01-01-x", desc: "Leg X", group: "m-a-2026-01-01", usd: 17, contracts: 30, trades: 2, low: 0.5, high: 0.6, oi: 100, person: "Joe Burrow", cat: "sports" },
  { sym: "m-a-2026-01-01-y", desc: "Leg Y", group: "m-a-2026-01-01", usd: 9, contracts: 10, trades: 1, low: 0.4, high: 0.9, oi: 50, person: "Dak Prescott", cat: "sports" },
  { sym: "m-b-2026-01-01", desc: "Solo", group: "m-b-2026-01-01", usd: 20, contracts: 20, trades: 3, low: 0.2, high: 0.3, oi: null, person: "", cat: "culture" },
]);
assert.strictEqual(markets.length, 2);
assert.strictEqual(markets[0].group, "m-a-2026-01-01"); // sorted by total usd desc (26 > 20)
assert.strictEqual(markets[0].usd, 26);
assert.strictEqual(markets[0].contracts, 40);
assert.strictEqual(markets[0].trades, 3);
assert.strictEqual(markets[0].rep.sym, "m-a-2026-01-01-x");
assert.strictEqual(markets[0].low, 0.4);
assert.strictEqual(markets[0].high, 0.9);
assert.strictEqual(markets[0].oi, 150);
assert.ok(Math.abs(markets[0].vwap - 26 / 40) < 1e-9);
assert.deepStrictEqual(markets[0].persons, ["Joe Burrow", "Dak Prescott"]);
assert.strictEqual(markets[0].legs.length, 2);
assert.strictEqual(markets[1].oi, null); // all legs null -> null, not 0

console.log("classify.js pure-function tests: ALL PASS");
