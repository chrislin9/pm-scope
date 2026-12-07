/* PM Scope: person extraction, category classification, and search matching.
 *
 * Pure functions over (symbol, description) pairs from the exchange reports.
 * Works three ways: browser global `PMClassify`, and Node `require` for tests.
 *
 * Why this exists: the reports have no category field and no "person" field.
 * A leg's person is often only in the description ("Will Darius Garland
 * record..."), only the outcome label ("Justin Gaethje"), or nowhere at all
 * ("40.5 Passing TDs" - the name is just the `joebur` code in the symbol).
 * We extract what the description states, learn name<->symbol-code pairs from
 * legs that state both, and apply those codes to legs that state neither.
 * Categories are derived from product prefixes and league/topic tokens in the
 * symbol, with description keywords as a fallback.
 */
(function (root) {
  "use strict";

  // Display order is alphabetical by label, matching the Product dropdown.
  const CATEGORIES = [
    { id: "crypto", label: "Crypto" },
    { id: "culture", label: "Culture" },
    { id: "finance", label: "Finance & economics" },
    { id: "other", label: "Other" },
    { id: "politics", label: "Politics" },
    { id: "sports", label: "Sports" },
    { id: "tech", label: "Tech & AI" },
    { id: "weather", label: "Weather & climate" },
  ];
  const CATEGORY_LABELS = Object.fromEntries(CATEGORIES.map((c) => [c.id, c.label]));
  const categoryLabel = (id) => CATEGORY_LABELS[id] || "Other";

  /* ------------------------------------------------------------- normalize */

  // Lowercase, strip accents, turn punctuation (incl. hyphens/apostrophes)
  // into spaces: "Karl-Anthony Towns", "Ocasio-Cortez", "Mbappé" all match
  // plain-typed queries like "karl anthony towns" or "mbappe".
  function normalize(s) {
    return String(s ?? "")
      .normalize("NFD").replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  /* ---------------------------------------------------------------- person */

  const STOP_LABELS = new Set(["hike", "cut", "yes", "no", "tie", "draw", "over", "under", "other"]);
  const PARTICLES = new Set(["de", "da", "di", "van", "von", "al", "of", "the"]);

  // True when the whole description reads as a proper-name outcome label
  // ("Bad Bunny", "Jon Ossoff", "Notre Dame") rather than a sentence, a line
  // ("8.5 Wins", "Top 15"), or a date ("By March 31 2027").
  function looksLikeNameLabel(desc) {
    const d = String(desc ?? "").trim();
    if (!d || d.length > 48 || /\d/.test(d)) return false;
    if (/^(will|who|what|by |above|below|over|under)\b/i.test(d)) return false;
    if (STOP_LABELS.has(normalize(d))) return false;
    const words = d.replace(/-/g, " - ").split(/\s+/);
    if (words.length < 1 || words.length > 6) return false;
    for (const w of words) {
      if (w === "-") continue;
      if (PARTICLES.has(w.toLowerCase().replace(/[.'']/g, ""))) continue;
      if (/^[A-Z]/.test(w)) continue;
      return false;
    }
    return true;
  }

  // Player-prop verbs after "Will <name> ...". Deliberately excludes team
  // phrasing: "Will Arsenal FC win against...", "Will <team> cover...",
  // "Will NY Knicks vs. CHI Bulls go to overtime".
  const WILL_PERSON = /^Will (.+?) (record|score|rush|pass|throw|hit|make|have|finish|win the|be named|be selected)\b/;
  const ROLE_LABEL = /^(.+?) - (Secretary|Prime Minister|President|Senator|Governor|Mayor|Chancellor)\b/;

  // The named person (or named outcome) of a leg, or "" when the description
  // doesn't state one. Symbol-code recovery is layered on by personFor().
  function extractPerson(sym, desc) {
    const d = String(desc ?? "").trim();
    const m = d.match(WILL_PERSON);
    if (m && !/\bwin the (first|second) half\b/.test(d)) {
      const cand = m[1].trim();
      const low = cand.toLowerCase();
      if (!low.includes(" vs") && !low.startsWith("the ") && !low.includes("both teams")) return cand;
    }
    const role = d.match(ROLE_LABEL);
    if (role && looksLikeNameLabel(role[1])) return role[1];
    if (String(sym).includes("-song-") && d.includes(" - ")) {
      const artist = d.slice(d.lastIndexOf(" - ") + 3).trim();
      if (looksLikeNameLabel(artist)) return artist;
    }
    const appr = d.match(/^([A-Z][a-z]+)s Approval\b/);
    if (appr) return appr[1];
    if (looksLikeNameLabel(d)) return d;
    return "";
  }

  // Symbol person code: first word's first 3 letters + last word's first 3
  // ("Karl-Anthony Towns" -> kartow, "JD Vance" -> jdvan, "Joe Burrow" -> joebur).
  function expectedCode(name) {
    const w = normalize(name).split(" ").filter(Boolean);
    if (!w.length) return "";
    return w[0].slice(0, 3) + (w.length > 1 ? w[w.length - 1].slice(0, 3) : "");
  }

  // Learn code -> name from items whose description states the person and
  // whose symbol carries the matching code token (or a token starting with
  // it, e.g. tigwoofin for Tiger Woods). Most frequent name wins per code.
  function buildCodeDict(items) {
    const counts = new Map(); // code -> Map(name -> n)
    for (const it of items) {
      const person = extractPerson(it.sym, it.desc);
      if (!person) continue;
      const code = expectedCode(person);
      if (code.length < 5) continue;
      for (const tok of String(it.sym).split("-")) {
        if (tok === code || tok.startsWith(code)) {
          if (!counts.has(code)) counts.set(code, new Map());
          const byName = counts.get(code);
          byName.set(person, (byName.get(person) || 0) + 1);
          break;
        }
      }
    }
    const dict = new Map();
    for (const [code, byName] of counts) {
      dict.set(code, [...byName.entries()].sort((a, b) => b[1] - a[1])[0][0]);
    }
    return dict;
  }

  // Person for one leg: stated in the description, else recovered when the
  // symbol carries a known person code as a whole token.
  function personFor(sym, desc, codeDict) {
    const stated = extractPerson(sym, desc);
    if (stated) return stated;
    if (codeDict) {
      for (const tok of String(sym).split("-")) {
        const name = codeDict.get(tok);
        if (name) return name;
      }
    }
    return "";
  }

  // People-scope matching: every query word must be a prefix of some word of
  // the person's name, so "towns", "karl anthony towns", and "mahomes" hit,
  // while boilerplate words ("will", "record", team names) never do.
  function personMatches(person, query) {
    const pn = normalize(person), qn = normalize(query);
    if (!pn || !qn) return false;
    const words = pn.split(" ");
    return qn.split(" ").every((w) => words.some((x) => x.startsWith(w)));
  }

  // All-text matching (the original behavior, normalized): every query word
  // must occur somewhere in the haystack.
  function textMatches(haystackNormalized, query) {
    const qn = normalize(query);
    if (!qn) return true;
    return qn.split(" ").every((w) => haystackNormalized.includes(w));
  }

  /* -------------------------------------------------------------- category */

  const SPORT_PRODUCTS = new Set(["aec", "asc", "tsc", "atc", "astatc", "aadc", "fptc", "ftsc", "nocufc", "aqc", "pntcf", "pntcbk"]);
  const LEAGUES = new Set(["nba", "wnba", "nfl", "mlb", "nhl", "ahl", "cbb", "wcbb", "cfb", "ncaaf", "ncaab",
    "epl", "lal", "bun", "lg1", "sea", "ucl", "uel", "uecl", "mls", "dfb", "cdr", "grcup",
    "atp", "wta", "itfme", "itfwo", "utr", "pga", "dpwt", "lpga", "ufc", "mma",
    "cs2", "csgo", "dota2", "valorant", "lol", "f1", "nascar", "golf", "tennis", "cricket", "ipl", "boxing", "fide", "lmx",
    "setkameua", "setkamecz", "setkamemd", "ebfsa", "ebfwca", "ebfwcb", "ebfpl", "ebfcwc", "ebb", "ebbec", "czechligapro", "khl", "shl"]);
  const POLITICS_PRODUCTS = new Set(["enwc", "ewc", "pvwc", "vmc", "vtc", "paccc", "cranc", "mlaec", "ncpdc", "nphc", "nclphc",
    "pic", "parc", "opdc", "pintc", "patc", "dipcc", "lawec", "bpchc", "gsc", "mowc", "nocc", "usmayewc", "usgubewc", "ushrewc", "cpoc", "iarc"]);
  const POLITICS_TOKENS = new Set(["uspres", "pres", "congress", "ushr", "usse", "usgub", "usmayor", "usho", "usp", "hrspkr", "trump", "trmpcab", "trmpapprv", "nato"]);
  const CULTURE_PRODUCTS = new Set(["tac", "ccrc", "rotc", "rtc", "gsrc", "tpoyc", "prdc"]);
  const CULTURE_TOKENS = new Set(["oscars", "grammys", "globes", "emmys", "tga", "sptfy", "spotify", "bilbrd", "billboard", "ntflx", "gsearch"]);
  const FINANCE_PRODUCTS = new Set(["cpausp", "cpagsp", "cpwtif", "cpngf", "kpic", "ipcc", "cbpac", "rdc", "rvcus", "cpic", "nfpc", "urc", "unrtc", "rxcpc", "pmmsc", "gbapc", "aaagaspc", "tpdoc", "cusdc", "pnwpc"]);
  const FINANCE_TOKENS = new Set(["gold", "silver", "wti", "natgas", "usfed", "fed", "fomc", "uscpi", "uscpicore", "usrxcpi", "usnfp", "usunemp", "ustariff", "usdebt", "usmort30", "usgas", "usbeef", "fedfnds", "ipos", "ipo"]);
  const CRYPTO_PRODUCTS = new Set(["cpc", "cpceth", "cpcsol", "cpcxrp", "tklc"]);
  const CRYPTO_TOKENS = new Set(["btc", "eth", "sol", "xrp", "doge", "bitcoin", "ethereum", "solana", "stablecoin", "crypto"]);
  const WEATHER_PRODUCTS = new Set(["tc", "windcli", "raincli", "snowcli", "trc"]);
  const TECH_PRODUCTS = new Set(["aimc", "aimrc", "apdc"]);
  const TECH_TOKENS = new Set(["openai", "anthropic", "anthr", "claude", "grok", "xai", "nvda"]);

  const hasAny = (set, toks) => toks.some((t) => set.has(t));

  // One of CATEGORIES' ids. Combination contracts (crossd-*) are explicitly
  // multi-category in the reports, so they fall in "other".
  function categoryOf(sym, desc) {
    const s = String(sym ?? "");
    if (s.startsWith("crossd-")) return "other";
    const toks = s.split("-");
    const prod = toks[0];
    if (WEATHER_PRODUCTS.has(prod) || toks.includes("temp")) return "weather";
    if (CRYPTO_PRODUCTS.has(prod) || hasAny(CRYPTO_TOKENS, toks)) return "crypto";
    if (TECH_PRODUCTS.has(prod) || hasAny(TECH_TOKENS, toks)) return "tech";
    if (SPORT_PRODUCTS.has(prod) || hasAny(LEAGUES, toks) || toks.some((t) => /^wk\d+$/.test(t))) return "sports";
    if (CULTURE_PRODUCTS.has(prod) || hasAny(CULTURE_TOKENS, toks)) return "culture";
    if (POLITICS_PRODUCTS.has(prod) || hasAny(POLITICS_TOKENS, toks)) return "politics";
    if (FINANCE_PRODUCTS.has(prod) || hasAny(FINANCE_TOKENS, toks)) return "finance";
    const dl = String(desc ?? "").toLowerCase();
    if (["basketball", "football", "hockey", "soccer", "baseball", "tennis", "golf", "premier league", "la liga", " win in the upcoming", "cover "].some((w) => dl.includes(w))) return "sports";
    if (["democratic party", "republican party", "president", "prime minister", "congress"].some((w) => dl.includes(w))) return "politics";
    if (["highest temperature", "rain in", "peak wind"].some((w) => dl.includes(w))) return "weather";
    return "other";
  }

  /* ------------------------------------------------------- market grouping */

  // Mirror of group_keys() in scripts/build_data.py. Used for carried-over
  // days built before the processor emitted per-row group indexes (newer
  // days carry day.groups and this is only a fallback).
  const SYMBOL_DATE = /^(.*?-(?:\d{4}-\d{2}-\d{2}|\d{2}-\d{2}-\d{4}))(?:-.+)?$/;
  function buildGroupKeys(symbols) {
    const syms = [...symbols];
    const stemCounts = new Map();
    for (const s of syms) {
      if (s.startsWith("crossd-") || !s.includes("-")) continue;
      const stem = s.slice(0, s.lastIndexOf("-"));
      stemCounts.set(stem, (stemCounts.get(stem) || 0) + 1);
    }
    const out = new Map();
    for (const s of syms) {
      if (s.startsWith("crossd-")) { out.set(s, s); continue; }
      const m = s.match(SYMBOL_DATE);
      if (m) { out.set(s, m[1]); continue; }
      if (s.includes("-")) {
        const stem = s.slice(0, s.lastIndexOf("-"));
        out.set(s, (stemCounts.get(stem) || 0) > 1 ? stem : s);
      } else out.set(s, s);
    }
    return out;
  }

  // Whole-market totals: one entry per group, summing every leg. Input legs
  // are {sym, desc, group, usd, contracts, trades, low, high, oi, person, cat}.
  // Sorted by total dollar volume (the caller re-ranks for other metrics).
  const round2 = (v) => Math.round(v * 100) / 100;
  function aggregateMarkets(legs) {
    const byGroup = new Map();
    for (const leg of legs) {
      if (!byGroup.has(leg.group)) byGroup.set(leg.group, []);
      byGroup.get(leg.group).push(leg);
    }
    const markets = [];
    for (const [group, ls] of byGroup) {
      let rep = ls[0];
      for (const l of ls) {
        if ((l.usd || 0) > (rep.usd || 0) || ((l.usd || 0) === (rep.usd || 0) && l.sym.localeCompare(rep.sym) < 0)) rep = l;
      }
      const usd = round2(ls.reduce((a, l) => a + (l.usd || 0), 0));
      const contracts = round2(ls.reduce((a, l) => a + (l.contracts || 0), 0));
      const lows = ls.map((l) => l.low).filter((v) => v != null);
      const highs = ls.map((l) => l.high).filter((v) => v != null);
      const ois = ls.map((l) => l.oi).filter((v) => v != null);
      const catCounts = new Map();
      for (const l of ls) if (l.cat) catCounts.set(l.cat, (catCounts.get(l.cat) || 0) + 1);
      const maxCatCount = Math.max(0, ...catCounts.values());
      const topCats = [...catCounts.keys()].filter((c) => catCounts.get(c) === maxCatCount).sort();
      const persons = [];
      for (const l of ls) if (l.person && !persons.includes(l.person)) persons.push(l.person);
      markets.push({
        group, rep, legs: ls,
        usd, contracts,
        trades: ls.reduce((a, l) => a + (l.trades || 0), 0),
        vwap: contracts > 0 ? usd / contracts : null,
        low: lows.length ? Math.min(...lows) : null,
        high: highs.length ? Math.max(...highs) : null,
        oi: ois.length ? round2(ois.reduce((a, v) => a + v, 0)) : null,
        cat: topCats.includes(rep.cat) ? rep.cat : (topCats[0] || rep.cat || "other"),
        persons,
      });
    }
    markets.sort((a, b) => b.usd - a.usd || a.group.localeCompare(b.group));
    return markets;
  }

  const api = {
    CATEGORIES, categoryLabel, normalize, looksLikeNameLabel, extractPerson,
    expectedCode, buildCodeDict, personFor, personMatches, textMatches, categoryOf,
    buildGroupKeys, aggregateMarkets,
  };
  root.PMClassify = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
