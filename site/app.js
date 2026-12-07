/* PM Scope: Polymarket US markets under a daily volume threshold. */
(() => {
  "use strict";

  // Row layout written by scripts/build_data.py (COLUMNS).
  const C = { sym: 0, desc: 1, usd: 2, contracts: 3, trades: 4, vwap: 5, low: 6, high: 7, last: 8, oi: 9, settle: 10, gshard: 11, group: 12 };
  const COMBO_PREFIX = "crossd-";
  const TOKEN_KEY = "pmscope.githubToken";
  const UPSTREAM_DEFAULT = "https://www.polymarketexchange.com";

  const K = globalThis.PMClassify; // site/classify.js: person + category + matching
  const $ = (id) => document.getElementById(id);
  const els = {
    status: $("status"), banner: $("banner"), bannerMsg: $("bannerMsg"),
    threshold: $("threshold"), thresholdUnit: $("thresholdUnit"), chips: document.querySelectorAll(".chips button"),
    seg: document.querySelectorAll("#metricSeg button"), levelSeg: document.querySelectorAll(".level-seg button"), levelHint: $("levelHint"),
    topN: $("topN"), date: $("date"), product: $("product"), category: $("category"),
    search: $("search"), searchScope: $("searchScope"), searchHint: $("searchHint"),
    peopleBar: $("peopleBar"), legsAll: $("legsAll"), peopleResults: $("peopleResults"),
    minVol: $("minVol"), combos: $("combos"),
    kpiCount: $("kpiCount"), kpiCountLabel: $("kpiCountLabel"), kpiCountNote: $("kpiCountNote"),
    kpiVol: $("kpiVol"), kpiVolNote: $("kpiVolNote"), kpiShare: $("kpiShare"), kpiShareNote: $("kpiShareNote"),
    kpiDay: $("kpiDay"), kpiDayNote: $("kpiDayNote"),
    chart: $("chart"), chartTitle: $("chartTitle"), chartSub: $("chartSub"), tooltip: $("tooltip"),
    table: $("table"), tbody: document.querySelector("#table tbody"), tableTitle: $("tableTitle"), tableSub: $("tableSub"),
    empty: $("empty"), csvBtn: $("csvBtn"), comboMin: $("comboMin"), footMeta: $("footMeta"),
    runBtn: $("runBtn"), bannerRun: $("bannerRun"), dialog: $("runDialog"),
    runWithToken: $("runWithToken"), runNoToken: $("runNoToken"), actionsLink: $("actionsLink"),
    tokenInput: $("tokenInput"), saveToken: $("saveToken"), forgetToken: $("forgetToken"),
    dispatchBtn: $("dispatchBtn"), forceRun: $("forceRun"), runProgress: $("runProgress"),
    drawer: $("drawer"), dTitle: $("dTitle"), dKicker: $("dKicker"), dGroup: $("dGroup"), dBody: $("dBody"), dClose: $("dClose"),
  };

  const state = {
    threshold: 10000, metric: "usd", level: "legs", topN: 100, date: "", product: "", category: "",
    q: "", scope: "all", legsAll: false, min: 0, combos: false,
    sort: null, dir: "desc", leg: null, legShard: null,
  };
  let index = null;     // data/index.json
  let day = null;       // data/<date>.json
  let view = [];        // rows currently listed (after top-N)
  let matchCount = 0;
  let allMatches = [];  // every row passing the filters (before top-N)
  let codeDict = new Map();   // symbol person-code -> full name (see classify.js)
  let metaBySym = new Map();  // symbol -> {person, cat, hay} for the loaded day
  let marketRows = [];        // whole-market pseudo-rows (leg sums), same layout as day.rows

  // ------------------------------------------------------------------ formatting
  const nf0 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
  const nf2 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
  const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
  // Exact values keep up to 2 decimals so e.g. 999.87 never displays as "1,000" under a 1,000 threshold.
  const fmtMoney = (v) => v == null ? "–" : "$" + nf2.format(v);
  const fmtMoneyCompact = (v) => v == null ? "–" : "$" + (Math.abs(v) < 10000 ? nf0.format(v) : compact.format(v));
  const fmtCount = (v) => v == null ? "–" : nf2.format(v);
  const fmtCountCompact = (v) => v == null ? "–" : (Math.abs(v) < 10000 ? nf0.format(v) : compact.format(v));
  const fmtCents = (p) => {
    if (p == null) return "–";
    const c = p * 100, r = Math.round(c);
    if (Math.abs(c - r) < 0.005) return `${r}¢`;
    return `${c >= 10 ? c.toFixed(1) : c.toFixed(2)}¢`;
  };
  const fmtPct = (x) => x == null || !isFinite(x) ? "–" : (x < 0.001 && x > 0 ? "<0.1%" : (x * 100).toFixed(x < 0.1 ? 1 : 0) + "%");
  const metricVal = (r) => r[state.metric === "usd" ? C.usd : C.contracts];
  const fmtMetric = (v) => state.metric === "usd" ? fmtMoney(v) : fmtCount(v);
  const fmtMetricCompact = (v) => state.metric === "usd" ? fmtMoneyCompact(v) : fmtCountCompact(v);
  const metricNoun = () => state.metric === "usd" ? "dollar volume" : "contracts traded";
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const product = (sym) => sym.split("-", 1)[0];
  const isCombo = (r) => r[C.sym].startsWith(COMBO_PREFIX);
  const title = (r) => isCombo(r) ? "Combination multi-category contract" : (r[C.desc] || r[C.sym]);
  const parseNum = (s) => {
    const m = String(s).trim().toLowerCase().replace(/[$,\s]/g, "").match(/^(\d*\.?\d+)([km]?)$/);
    if (!m) return NaN;
    return parseFloat(m[1]) * (m[2] === "k" ? 1e3 : m[2] === "m" ? 1e6 : 1);
  };
  const fmtDate = (iso, opts = { month: "short", day: "numeric", year: "numeric" }) => {
    const [y, m, d] = iso.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString("en-US", { ...opts, timeZone: "UTC" });
  };
  const fmtTime = (iso) => iso ? new Date(iso).toLocaleString("en-US", {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/New_York", timeZoneName: "short",
  }) : "–";

  // ----------------------------------------------------------------- URL state
  function readUrl() {
    const p = new URLSearchParams(location.search);
    const t = parseNum(p.get("t") ?? ""); if (t > 0) state.threshold = t;
    if (p.get("m") === "contracts") state.metric = "contracts";
    if (p.get("lvl") === "market") state.level = "markets";
    const n = parseInt(p.get("n"), 10); if ([25, 50, 100, 250, 500, 1000].includes(n)) state.topN = n;
    state.date = p.get("d") || "";
    state.product = p.get("p") || "";
    const cat = p.get("cat") || "";
    if (!cat || K.CATEGORIES.some((c) => c.id === cat)) state.category = cat;
    state.q = p.get("q") || "";
    if (p.get("scope") === "people") state.scope = "people";
    state.legsAll = p.get("legs") === "1";
    const min = parseNum(p.get("min") ?? ""); if (min >= 0) state.min = min;
    state.combos = p.get("c") === "1";
    state.leg = p.get("leg") || null;
    const gs = parseInt(p.get("gs"), 10);
    state.legShard = Number.isInteger(gs) ? gs : null;
  }
  function writeUrl() {
    const p = new URLSearchParams();
    if (state.threshold !== 10000) p.set("t", String(state.threshold));
    if (state.metric !== "usd") p.set("m", state.metric);
    if (state.level === "markets") p.set("lvl", "market");
    if (state.topN !== 100) p.set("n", String(state.topN));
    if (state.date && index && state.date !== index.latest) p.set("d", state.date);
    if (state.product) p.set("p", state.product);
    if (state.category) p.set("cat", state.category);
    if (state.q) p.set("q", state.q);
    if (state.scope === "people") p.set("scope", "people");
    if (state.legsAll) p.set("legs", "1");
    if (state.min > 0) p.set("min", String(state.min));
    if (state.combos) p.set("c", "1");
    if (state.leg && state.legShard != null) { p.set("leg", state.leg); p.set("gs", String(state.legShard)); }
    const qs = p.toString();
    history.replaceState(null, "", qs ? `?${qs}` : location.pathname);
  }

  function syncControls() {
    els.threshold.value = nf2.format(state.threshold);
    els.thresholdUnit.textContent = state.metric === "usd" ? "$" : "";
    els.chips.forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.t) === state.threshold)));
    els.seg.forEach((b) => b.setAttribute("aria-checked", String(b.dataset.m === state.metric)));
    els.topN.value = String(state.topN);
    els.search.value = state.q;
    els.searchScope.value = state.scope;
    els.legsAll.checked = state.legsAll;
    els.minVol.value = nf2.format(state.min);
    els.combos.checked = state.combos;
    syncSearchScope();
    syncLevel();
  }

  function syncLevel() {
    els.levelSeg.forEach((b) => b.setAttribute("aria-checked", String(b.dataset.l === state.level)));
    els.levelHint.textContent = state.level === "markets"
      ? "Threshold applies to the sum of all legs in each market."
      : "Threshold applies to each leg on its own.";
  }

  function syncSearchScope() {
    const ppl = state.scope === "people";
    els.search.placeholder = ppl ? "Person, e.g. Mahomes, Towns, Trump" : "Symbol or description, e.g. nba, bitcoin";
    els.searchHint.textContent = ppl
      ? "Matches only the named person of each leg — a last name is enough. The table covers legs that traded; use the box below for every leg."
      : "";
    els.peopleBar.hidden = !ppl;
  }

  // -------------------------------------------------------------------- data
  async function getJson(url) {
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
    return res.json();
  }

  async function loadIndex() {
    index = await getJson(`data/index.json?t=${Date.now()}`);
    els.date.innerHTML = index.days.map((d) =>
      `<option value="${d.date}">${fmtDate(d.date, { weekday: "short", month: "short", day: "numeric" })}${d.date === index.latest ? " (latest)" : ""}</option>`
    ).join("");
    if (!index.days.some((d) => d.date === state.date)) state.date = index.latest;
    els.date.value = state.date;
    els.comboMin.textContent = fmtMoney(index.combo_min_usd ?? 1000);
  }

  async function loadDay(date) {
    const entry = index.days.find((d) => d.date === date);
    day = await getJson(`data/${date}.json?v=${encodeURIComponent(entry?.generated || Date.now())}`);
    buildRowMeta();
    buildProductOptions();
    buildCategoryOptions();
    legIndexCache.clear();
    renderMeta();
  }

  // Person, category, and normalized search text per row, computed once per
  // day (classify.js). Code dictionary is shared with the leg drill-down.
  function buildRowMeta() {
    const items = day.rows.map((r) => ({ sym: r[C.sym], desc: r[C.desc] }));
    codeDict = K.buildCodeDict(items);
    metaBySym = new Map();
    for (const it of items) {
      const person = K.personFor(it.sym, it.desc, codeDict);
      metaBySym.set(it.sym, {
        person,
        cat: K.categoryOf(it.sym, it.desc),
        hay: K.normalize(`${it.sym} ${it.desc} ${person}`),
      });
    }
    buildMarketRows();
  }

  // Whole-market pseudo-rows: each market's legs summed (classify.js), in the
  // same positional layout as day.rows so table/chart/KPI code is shared.
  // The representative leg (largest dollar volume) supplies the title, the
  // click target, and the group shard. Group keys come from the processor's
  // per-row group index, falling back to recomputed keys for older days.
  function buildMarketRows() {
    const hasGroups = Array.isArray(day.groups) && day.rows.length > 0 && day.rows[0].length > C.group;
    const fallback = hasGroups ? null : K.buildGroupKeys(day.rows.map((r) => r[C.sym]));
    const sizeByGroup = new Map();
    if (hasGroups && Array.isArray(day.group_sizes)) {
      day.groups.forEach((g, i) => sizeByGroup.set(g, day.group_sizes[i]));
    }
    const legs = day.rows.map((r) => {
      const meta = metaBySym.get(r[C.sym]);
      return {
        sym: r[C.sym], desc: r[C.desc], row: r,
        group: hasGroups ? day.groups[r[C.group]] : fallback.get(r[C.sym]),
        usd: r[C.usd] || 0, contracts: r[C.contracts] || 0, trades: r[C.trades] || 0,
        low: r[C.low], high: r[C.high], oi: r[C.oi],
        person: meta?.person || "", cat: meta?.cat || "other",
      };
    });
    marketRows = K.aggregateMarkets(legs).map((m) => {
      const pseudo = [
        m.rep.sym, m.rep.desc, m.usd, m.contracts, m.trades,
        m.vwap == null ? null : +m.vwap.toFixed(4), m.low, m.high, null,
        m.oi, null, m.rep.row[C.gshard], m.rep.row[C.group] ?? null,
      ];
      pseudo._group = m.group;
      pseudo._cat = m.cat;
      pseudo._persons = m.persons;
      pseudo._legSyms = m.legs.map((l) => l.sym);
      pseudo._legsTraded = m.legs.length;
      pseudo._legsTotal = sizeByGroup.get(m.group) ?? m.legs.length;
      pseudo._hasTotal = sizeByGroup.has(m.group);
      pseudo._matchedPersons = [];
      return pseudo;
    });
  }

  function buildProductOptions() {
    const counts = new Map();
    for (const r of day.rows) {
      if (isCombo(r)) continue;
      const p = product(r[C.sym]);
      counts.set(p, (counts.get(p) || 0) + 1);
    }
    if (day.totals.combos?.included) counts.set("crossd", day.totals.combos.included);
    const opts = [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    els.product.innerHTML = `<option value="">All products</option>` +
      opts.map(([p, n]) => `<option value="${esc(p)}">${esc(p)}${p === "crossd" ? " (combos)" : ""} · ${nf0.format(n)}</option>`).join("");
    if (state.product && !counts.has(state.product)) state.product = "";
    els.product.value = state.product;
  }

  function buildCategoryOptions() {
    const counts = new Map();
    for (const r of day.rows) {
      if (isCombo(r)) continue;
      const c = metaBySym.get(r[C.sym])?.cat || "other";
      counts.set(c, (counts.get(c) || 0) + 1);
    }
    els.category.innerHTML = `<option value="">All categories</option>` +
      K.CATEGORIES.map((c) => `<option value="${c.id}">${esc(c.label)} · ${nf0.format(counts.get(c.id) || 0)}</option>`).join("");
    if (state.category && !K.CATEGORIES.some((c) => c.id === state.category)) state.category = "";
    els.category.value = state.category;
  }

  // ------------------------------------------------------------------ compute
  function compute() {
    const t = state.threshold;
    const q = state.q.trim();
    const includeCombos = state.combos || state.product === "crossd";
    const marketsMode = state.level === "markets";
    const source = marketsMode ? marketRows : day.rows;
    const matches = [];
    let sum = 0;
    for (const r of source) {
      // In whole-market mode r is a market total: the threshold tests the
      // SUM of its legs, so a market can be excluded even when every leg
      // on its own is below the threshold.
      const v = metricVal(r);
      if (!(v < t) || v < state.min) continue;
      if (!includeCombos && isCombo(r)) continue;
      if (state.product && product(r[C.sym]) !== state.product) continue;
      if (marketsMode) {
        if (state.category && r._cat !== state.category) continue;
        if (q) {
          // A market matches when any of its legs matches.
          let hit = false;
          const matchedPersons = [];
          for (const sym of r._legSyms) {
            const meta = metaBySym.get(sym);
            const legHit = state.scope === "people"
              ? K.personMatches(meta?.person, q)
              : K.textMatches(meta?.hay || "", q);
            if (legHit) {
              hit = true;
              if (meta?.person && !matchedPersons.includes(meta.person)) matchedPersons.push(meta.person);
              if (state.scope !== "people") break;
            }
          }
          r._matchedPersons = matchedPersons;
          if (!hit) continue;
        }
      } else {
        const meta = metaBySym.get(r[C.sym]);
        if (state.category && meta?.cat !== state.category) continue;
        if (q) {
          const hit = state.scope === "people"
            ? K.personMatches(meta?.person, q)
            : K.textMatches(meta?.hay || "", q);
          if (!hit) continue;
        }
      }
      matches.push(r);
      sum += v;
    }
    // Rank by the chosen measure (leg rows arrive dollar-sorted; market
    // totals and the contracts measure need an explicit sort).
    matches.sort((a, b) => metricVal(b) - metricVal(a)
      || (a._group || a[C.sym]).localeCompare(b._group || b[C.sym]));
    matchCount = matches.length;
    allMatches = matches;
    view = matches.slice(0, state.topN);
    return { matches: matches.length, sum };
  }

  // ------------------------------------------------------------------- render
  function render() {
    if (!day) return;
    const { matches, sum } = compute();
    const tot = day.totals;
    const dayTotal = state.metric === "usd" ? tot.usd : tot.contracts;
    const tLabel = fmtMetricCompact(state.threshold);

    els.kpiCountLabel.textContent = `${state.level === "markets" ? "Markets" : "Legs"} under ${tLabel}`;
    els.kpiCount.textContent = nf0.format(matches);
    const scope = [
      state.level === "markets" && "whole-market totals (all legs summed)",
      state.category && `category ${K.categoryLabel(state.category)}`,
      state.product && `product ${state.product}`,
      state.q && (state.scope === "people" ? `person “${state.q}”` : `matching “${state.q}”`),
      state.min > 0 && `at least ${fmtMetricCompact(state.min)}`,
    ].filter(Boolean).join(", ");
    els.kpiCountNote.textContent = (scope ? scope + " · " : "") + (state.combos || state.product === "crossd" ? "incl. combos" : "excl. combos");
    els.kpiVol.textContent = fmtMetricCompact(sum);
    els.kpiVolNote.textContent = metricNoun();
    els.kpiShare.textContent = fmtPct(dayTotal ? sum / dayTotal : null);
    els.kpiShareNote.textContent = `of ${fmtMetricCompact(dayTotal)} across all markets`;
    els.kpiDay.textContent = nf0.format(tot.markets);
    els.kpiDayNote.textContent = `${nf0.format(tot.markets - (tot.combos?.count || 0))} single + ${nf0.format(tot.combos?.count || 0)} combos · ${compact.format(tot.trades)} trades`;

    renderChart();
    renderTable();
    renderPeopleStrip();
    writeUrl();
  }

  function renderMeta() {
    const s = day.sources;
    const parts = [`Trade date ${fmtDate(day.date)}`];
    if (day.window?.start) parts.push(`trades ${fmtTime(day.window.start)} – ${fmtTime(day.window.end)}`);
    parts.push(`Time & Sales file updated ${fmtTime(s.tas.lastModified)}`);
    if (s.dmr) {
      parts.push(s.dmr.fallback
        ? `descriptions/open interest from the ${fmtDate(s.dmr.date)} Daily Market Report (the ${fmtDate(day.date)} report wasn't published yet)`
        : `Daily Market Report updated ${fmtTime(s.dmr.lastModified)}`);
    } else {
      parts.push("no Daily Market Report available");
    }
    parts.push(`built ${fmtTime(day.generated)}`);
    els.footMeta.textContent = parts.join(" · ") + ".";
  }

  // Nice ticks over [0, max]
  function ticks(max, count = 4) {
    if (max <= 0) return [0];
    const raw = max / count;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
    const out = [];
    for (let v = 0; v <= max + step * 0.999; v += step) out.push(+v.toFixed(10));
    return out;
  }

  // Volume bands on a 1-2-5 ladder, capped at the threshold: [0,1) [1,2) [2,5) ... [x, threshold)
  function bands(threshold) {
    const edges = [0];
    for (let mag = 1; edges[edges.length - 1] < threshold; mag *= 10) {
      for (const m of [1, 2, 5]) {
        const e = m * mag;
        if (e >= threshold) break;
        edges.push(e);
      }
      if (mag * 10 >= threshold) break;
    }
    edges.push(threshold);
    const out = [];
    for (let i = 0; i < edges.length - 1; i++) out.push({ lo: edges[i], hi: edges[i + 1], n: 0, sum: 0 });
    return out;
  }

  let histBins = [];
  function renderChart() {
    const t = state.threshold;
    histBins = bands(t).filter((b) => b.hi > state.min);
    for (const r of allMatches) {
      const v = metricVal(r);
      // binary search would be overkill: there are at most ~25 bands
      for (let i = histBins.length - 1; i >= 0; i--) {
        if (v >= histBins[i].lo) { histBins[i].n++; histBins[i].sum += v; break; }
      }
    }
    els.chartTitle.textContent = `How the ${nf0.format(matchCount)} ${state.level === "markets" ? "markets" : "legs"} under ${fmtMetricCompact(t)} are distributed`;
    els.chartSub.textContent = `Number of markets in each ${metricNoun()} band on ${fmtDate(day.date)}. Hover a column for details.`;
    if (!matchCount) { els.chart.innerHTML = `<div class="chart-empty">No markets match the current filters.</div>`; return; }

    const W = Math.max(els.chart.clientWidth || 800, 320);
    const H = 260, padL = 48, padR = 8, padT = 22, padB = 40;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const nB = histBins.length;
    const slot = plotW / nB;
    const colW = Math.min(24, slot * 0.7);   // <= 24px thick; leftover is air
    const maxN = Math.max(...histBins.map((b) => b.n), 1);
    const yt = ticks(maxN);
    const yMax = yt[yt.length - 1];
    const y = (v) => padT + plotH - (v / yMax) * plotH;
    const bandLabel = (b) => b.lo === 0 ? `<${fmtMetricCompact(b.hi)}` : fmtMetricCompact(b.lo);
    const labelEvery = Math.ceil(nB / Math.max(1, Math.floor(plotW / 52)));
    const peak = histBins.reduce((a, b, i) => (b.n > histBins[a].n ? i : a), 0);

    let svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(els.chartTitle.textContent)}. Counts per band are in the tooltips; full rows are in the table below.">`;
    svg += `<g class="grid">`;
    for (const v of yt) {
      svg += `<line x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/>`;
      svg += `<text class="tick" x="${padL - 8}" y="${y(v) + 4}" text-anchor="end">${esc(fmtCountCompact(v))}</text>`;
    }
    svg += `</g>`;
    histBins.forEach((b, i) => {
      const cx = padL + slot * i + slot / 2;
      const x0 = cx - colW / 2, x1 = cx + colW / 2;
      const top = y(b.n), base = y(0);
      const h = base - top;
      svg += `<g class="row" tabindex="0" data-b="${i}" aria-label="${esc(fmtBand(b))}: ${nf0.format(b.n)} markets">`;
      svg += `<rect class="hit" x="${padL + slot * i}" y="${padT}" width="${slot}" height="${plotH}" rx="4"/>`;
      if (b.n > 0) {
        const rad = Math.min(4, h, colW / 2);
        // 4px rounded data-end (top), square at the baseline
        svg += `<path class="bar" d="M${x0},${base}V${top + rad}Q${x0},${top} ${x0 + rad},${top}H${x1 - rad}Q${x1},${top} ${x1},${top + rad}V${base}Z"/>`;
      }
      if (i === peak && b.n > 0) svg += `<text class="val" x="${cx}" y="${top - 6}" text-anchor="middle">${nf0.format(b.n)}</text>`;
      svg += `</g>`;
      if (i % labelEvery === 0) svg += `<text class="tick" x="${cx}" y="${H - padB + 16}" text-anchor="middle">${esc(bandLabel(b))}</text>`;
    });
    svg += `<text class="tick" x="${padL + plotW / 2}" y="${H - 6}" text-anchor="middle">${esc(state.metric === "usd" ? "Dollar volume band (lower bound)" : "Contracts band (lower bound)")}</text>`;
    svg += `</svg>`;
    els.chart.innerHTML = svg;
  }

  function fmtBand(b) { return `${fmtMetric(b.lo)} – ${fmtMetric(b.hi)}`; }

  function tooltipHtml(b) {
    return `<div class="tt-title">${esc(fmtBand(b))}</div><dl>
      <dt>Markets</dt><dd>${nf0.format(b.n)}</dd>
      <dt>Share of listed markets</dt><dd>${fmtPct(matchCount ? b.n / matchCount : null)}</dd>
      <dt>Combined ${esc(metricNoun())}</dt><dd>${esc(fmtMetricCompact(b.sum))}</dd></dl>`;
  }

  function showTip(g, evt) {
    const b = histBins[Number(g.dataset.b)];
    if (!b) return;
    els.tooltip.innerHTML = tooltipHtml(b);
    els.tooltip.hidden = false;
    const card = els.chart.parentElement.getBoundingClientRect();
    const tip = els.tooltip.getBoundingClientRect();
    let left, top;
    if (evt && evt.clientX) { left = evt.clientX - card.left + 14; top = evt.clientY - card.top + 14; }
    else { const r = g.getBoundingClientRect(); left = r.right - card.left + 4; top = r.top - card.top + 40; }
    if (left + tip.width > card.width - 8) left = left - tip.width - 28;
    if (top + tip.height > card.height - 4) top = Math.max(4, top - tip.height - 28);
    els.tooltip.style.left = `${Math.max(8, left)}px`;
    els.tooltip.style.top = `${top}px`;
  }
  const hideTip = () => { els.tooltip.hidden = true; };

  const SORTERS = {
    usd: (r) => r[C.usd], contracts: (r) => r[C.contracts], trades: (r) => r[C.trades],
    vwap: (r) => r[C.vwap] ?? -1, last: (r) => r[C.last] ?? -1, oi: (r) => r[C.oi] ?? -1,
  };

  function renderTable() {
    const metricKey = state.metric;
    const noun = state.level === "markets" ? "markets" : "legs";
    els.tableTitle.textContent = `Top ${nf0.format(view.length)} of ${nf0.format(matchCount)} ${noun} under ${fmtMetricCompact(state.threshold)}`;
    els.tableSub.textContent = state.level === "markets"
      ? `One row per market, ranked by total ${metricNoun()} summed across all of its legs for ${fmtDate(day.date)} — a market is listed only when that SUM is under your threshold, even if every leg alone would pass. The title is the market's largest leg; click it to see all legs and trades.`
      : `Ranked by ${metricNoun()} for ${fmtDate(day.date)}. Click a market to see all of its legs and trades; click a column header to re-sort.`;
    els.table.querySelectorAll("th").forEach((th) => {
      const k = th.dataset.k;
      const active = (state.sort || metricKey) === k;
      if (th.classList.contains("sortable")) th.setAttribute("aria-sort", active ? (state.sort ? (state.dir === "asc" ? "ascending" : "descending") : "descending") : "none");
    });

    let rows = view.map((r, i) => [r, i + 1]);
    if (state.sort && SORTERS[state.sort]) {
      const f = SORTERS[state.sort], dir = state.dir === "asc" ? 1 : -1;
      rows = rows.slice().sort((a, b) => dir * (f(a[0]) - f(b[0])) || a[1] - b[1]);
    }
    const t = state.threshold;
    els.tbody.innerHTML = rows.map(([r, rank]) => {
      const v = metricVal(r);
      const pct = Math.max(0.5, Math.min(100, (v / t) * 100));
      const volCell = (key, text) => key === metricKey
        ? `<td class="num volcell">${text}<div class="meter" title="${fmtPct(v / t)} of threshold"><span style="width:${pct}%"></span></div></td>`
        : `<td class="num">${text}</td>`;
      const isMarket = state.level === "markets" && !!r._group;
      const meta = isMarket ? null : metaBySym.get(r[C.sym]);
      const shownTitle = title(r);
      // Name the leg's person when the description itself doesn't
      // (e.g. "40.5 Passing TDs" -> Joe Burrow, recovered from the symbol code).
      // Whole-market rows name the people matched inside the market instead.
      let personLine = "";
      if (isMarket) {
        const names = (state.scope === "people" && state.q.trim() ? r._matchedPersons : []) || [];
        if (names.length) {
          const shown = names.slice(0, 3).join(", ") + (names.length > 3 ? ` +${names.length - 3} more` : "");
          personLine = `<div class="m-person">${esc(shown)}</div>`;
        }
      } else if (meta?.person && !K.normalize(shownTitle).includes(K.normalize(meta.person))) {
        personLine = `<div class="m-person">${esc(meta.person)}</div>`;
      }
      const symLine = isMarket
        ? `${esc(r._group)} · whole market · ${nf0.format(r._legsTraded)} traded leg${r._legsTraded === 1 ? "" : "s"}${r._hasTotal && r._legsTotal !== r._legsTraded ? ` of ${nf0.format(r._legsTotal)}` : ""}`
        : esc(r[C.sym]);
      return `<tr data-sym="${esc(r[C.sym])}">
        <td class="num rank">${rank}</td>
        <td class="market">${personLine}<button type="button" class="linkish m-title">${esc(shownTitle)}</button><div class="m-sym">${symLine}</div></td>
        <td><span class="tag">${esc(product(r[C.sym]))}</span><div class="cat-line">${esc(K.categoryLabel(isMarket ? r._cat : meta?.cat))}</div></td>
        ${volCell("usd", fmtMoney(r[C.usd]))}
        ${volCell("contracts", fmtCount(r[C.contracts]))}
        <td class="num">${nf0.format(r[C.trades])}</td>
        <td class="num">${fmtCents(r[C.vwap])}</td>
        <td class="num">${fmtCents(r[C.low])} – ${fmtCents(r[C.high])}</td>
        <td class="num">${fmtCents(r[C.last])}</td>
        <td class="num">${fmtCount(r[C.oi])}</td>
      </tr>`;
    }).join("");
    els.empty.textContent = state.scope === "people" && state.q.trim()
      ? "No traded legs for that name match the current filters. Try just the last name, or tick “Include legs that didn't trade” above to search every leg."
      : state.level === "markets"
        ? "No markets match — note the threshold here tests each market's TOTAL across all its legs. Try raising it, or switch Volume per back to Each leg."
        : "No markets match. Try raising the threshold or clearing filters.";
    els.empty.hidden = view.length > 0;
  }

  function downloadCsv() {
    const q = (s) => /[",\n]/.test(String(s ?? "")) ? `"${String(s).replace(/"/g, '""')}"` : String(s ?? "");
    let head, lines;
    if (state.level === "markets") {
      head = ["rank", "market", "representative_leg", "description", "product", "category", "people", "legs_traded", "legs_total", "dollar_volume_total", "contracts_total", "trades_total", "vwap", "low", "high", "open_interest_total"];
      lines = [head.join(",")].concat(view.map((r, i) => [
        i + 1, r._group || r[C.sym], r[C.sym], isCombo(r) ? "Combination Multi-Category Outcome Contracts" : r[C.desc], product(r[C.sym]),
        K.categoryLabel(r._cat), (r._persons || []).join("; "), r._legsTraded ?? "", r._hasTotal ? r._legsTotal : "",
        r[C.usd], r[C.contracts], r[C.trades], r[C.vwap], r[C.low], r[C.high], r[C.oi],
      ].map(q).join(",")));
    } else {
      head = ["rank", "symbol", "description", "product", "category", "person", "dollar_volume", "contracts", "trades", "vwap", "low", "high", "last", "open_interest", "settlement_price"];
      lines = [head.join(",")].concat(view.map((r, i) => {
        const meta = metaBySym.get(r[C.sym]);
        return [
          i + 1, r[C.sym], isCombo(r) ? "Combination Multi-Category Outcome Contracts" : r[C.desc], product(r[C.sym]),
          K.categoryLabel(meta?.cat), meta?.person || "",
          r[C.usd], r[C.contracts], r[C.trades], r[C.vwap], r[C.low], r[C.high], r[C.last], r[C.oi], r[C.settle],
        ].map(q).join(",");
      }));
    }
    const blob = new Blob([lines.join("\n") + "\n"], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `polymarket-us-${day.date}-under-${state.threshold}-${state.metric}${state.level === "markets" ? "-markets" : ""}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // -------------------------------------------------- people: search every leg
  // The table lists legs that traded. In People scope the strip can also scan
  // the day's market-group shards, so a person whose legs didn't trade (or
  // traded above the threshold) is still findable. Built lazily per date.
  const legIndexCache = new Map(); // date -> Promise<leg[]>
  let peopleReq = 0;

  function ensureLegIndex() {
    const date = day.date;
    if (!legIndexCache.has(date)) {
      legIndexCache.set(date, (async () => {
        const nShards = day.shards?.group || index.days.find((d) => d.date === date)?.shards?.group || 128;
        const shards = await Promise.all(Array.from({ length: nShards }, (_, n) => getShard("g", date, n)));
        const items = [];
        shards.forEach((shard, gs) => {
          const col = Object.fromEntries(shard.columns.map((c, i) => [c, i]));
          for (const [group, legs] of Object.entries(shard.groups)) {
            for (const leg of legs) {
              items.push({
                sym: leg[col.symbol], desc: leg[col.description] || "", group, gs,
                trades: leg[col.trades] || 0, usd: leg[col.usd] || 0,
              });
            }
          }
        });
        const dict = new Map(codeDict);
        for (const [code, name] of K.buildCodeDict(items)) if (!dict.has(code)) dict.set(code, name);
        for (const it of items) {
          it.person = K.personFor(it.sym, it.desc, dict);
          it.cat = K.categoryOf(it.sym, it.desc);
        }
        return items;
      })().catch((e) => { legIndexCache.delete(date); throw e; }));
    }
    return legIndexCache.get(date);
  }

  function renderPeopleStrip() {
    if (state.scope !== "people") return;
    const req = ++peopleReq; // invalidate any in-flight load from an older render
    const box = els.peopleResults;
    const q = state.q.trim();
    if (!state.legsAll) { box.innerHTML = ""; return; }
    if (!q) {
      box.innerHTML = `<p class="people-status">Type a name above to search every leg, including legs that didn't trade.</p>`;
      return;
    }
    const date = day.date;
    box.innerHTML = `<p class="people-status">Loading every leg for ${esc(fmtDate(date))}… (one-time per date)</p>`;
    ensureLegIndex().then((legs) => {
      if (req !== peopleReq || !day || day.date !== date || state.scope !== "people" || !state.legsAll) return;
      // Legs already represented in the table (in whole-market mode, every
      // traded leg of a listed market counts as represented).
      const inTable = new Set();
      for (const r of allMatches) {
        if (state.level === "markets" && r._legSyms) r._legSyms.forEach((s) => inTable.add(s));
        else inTable.add(r[C.sym]);
      }
      const hits = legs.filter((l) => !inTable.has(l.sym)
        && (!state.category || l.cat === state.category)
        && (!state.product || product(l.sym) === state.product)
        && K.personMatches(l.person, state.q.trim()));
      hits.sort((a, b) => (b.usd || 0) - (a.usd || 0) || a.sym.localeCompare(b.sym));
      if (!hits.length) {
        box.innerHTML = `<p class="people-status">No other legs for “${esc(q)}” on ${esc(fmtDate(date))} beyond the table below.</p>`;
        return;
      }
      const markets = new Set(hits.map((l) => l.group)).size;
      const shown = hits.slice(0, 60);
      const label = (l) => {
        const text = l.desc && !K.normalize(l.desc).includes(K.normalize(l.person)) ? l.desc : l.sym;
        return text.length > 90 ? text.slice(0, 90) + "…" : text;
      };
      box.innerHTML =
        `<p class="people-status">${nf0.format(hits.length)} more leg${hits.length === 1 ? "" : "s"} for “${esc(q)}” across ${nf0.format(markets)} market${markets === 1 ? "" : "s"}, including legs that didn't trade. Click one to open its market.${hits.length > shown.length ? ` Showing the top ${shown.length} by dollar volume.` : ""}</p>` +
        `<div class="people-chips">${shown.map((l) =>
          `<button type="button" data-sym="${esc(l.sym)}" data-gs="${l.gs}"><span class="p-name">${esc(l.person)}</span> · ${esc(label(l))} <span class="p-meta">${l.trades > 0 ? `${esc(fmtMoney(l.usd))} · ${nf0.format(l.trades)} trades` : "no trades"}</span></button>`).join("")}</div>`;
    }).catch((e) => {
      if (req !== peopleReq) return;
      box.innerHTML = `<p class="people-status">Couldn't load every leg: ${esc(e.message)}. Traded legs in the table below are unaffected.</p>`;
    });
  }

  // ------------------------------------------------------------ market drill-down
  // A "market" is a group of legs (contracts) sharing a symbol stem; see group_keys()
  // in scripts/build_data.py. Legs come from data/<date>/g/<n>.json, trades from
  // data/<date>/t/<n>.json.
  const shardCache = new Map();
  function getShard(kind, date, n) {
    const entry = index.days.find((d) => d.date === date);
    const url = `data/${date}/${kind}/${n}.json?v=${encodeURIComponent(entry?.generated || "")}`;
    if (!shardCache.has(url)) shardCache.set(url, getJson(url).catch((e) => { shardCache.delete(url); throw e; }));
    return shardCache.get(url);
  }

  const detail = {
    req: 0, date: null, shard: null, col: null, key: null, legs: [], sel: null, origin: null,
    filter: "", tradedOnly: false, sort: null, dir: "desc", tradesShown: 100, trades: null,
  };
  const L = (leg, name) => leg[detail.col[name]];
  const legDesc = (leg) => (L(leg, "symbol").startsWith(COMBO_PREFIX) ? "Combination multi-category contract" : (L(leg, "description") || L(leg, "symbol")));
  const legSuffix = (leg) => {
    const sym = L(leg, "symbol");
    return detail.key && sym !== detail.key && sym.startsWith(detail.key + "-") ? sym.slice(detail.key.length + 1) : sym;
  };
  const dayEntry = () => index.days.find((d) => d.date === detail.date) || {};
  const etFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour: "numeric", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3,
  });
  const etShort = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
  const etDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const fmtMs = (ms) => ms == null ? "–" : etFmt.format(ms);
  const fmtMaturity = (d, t) => {
    if (!d) return "–";
    const ms = Date.parse(`${d}T${t || "00:00:00"}`);
    return isFinite(ms) ? `${etDay.format(ms)} ET` : `${d} ${t || ""}`;
  };
  // In the report a 0 bid/offer/trade price means "none that day".
  const fmtRange = (lo, hi) => (!lo && !hi) ? "–" : `${fmtCents(lo)} – ${fmtCents(hi)}`;
  const fmtPriceRaw = (v) => v == null ? "–" : `${fmtCents(v)}<span class="raw">${esc(v)}</span>`;

  const LEG_TABLE = [
    { k: "leg", label: "Leg", cls: "legcell", sort: (l) => legDesc(l).toLowerCase(), asc: true },
    { k: "strike", label: "Strike", num: true, sort: (l) => L(l, "strike") ?? -Infinity, cell: (l) => esc(L(l, "strike") ?? "–") },
    { k: "maturity", label: "Maturity", sort: (l) => `${L(l, "maturity_date")}T${L(l, "maturity_time")}`, asc: true, cell: (l) => esc(fmtMaturity(L(l, "maturity_date"), L(l, "maturity_time"))) },
    { k: "open_interest", label: "Open int.", num: true, f: fmtCount },
    { k: "trade_volume", label: "Trade vol.", num: true, f: fmtCount },
    { k: "block_volume", label: "Block vol.", num: true, f: fmtCount, optional: true },
    { k: "efp_volume", label: "EFP vol.", num: true, f: fmtCount, optional: true },
    { k: "efr_volume", label: "EFR vol.", num: true, f: fmtCount, optional: true },
    { k: "threshold_volume", label: "Threshold vol.", num: true, f: fmtCount, optional: true },
    { k: "other_volume", label: "Other vol.", num: true, f: fmtCount, optional: true },
    { k: "bid", label: "Bid low – high", num: true, sort: (l) => L(l, "high_bid") ?? -1, cell: (l) => fmtRange(L(l, "low_bid"), L(l, "high_bid")) },
    { k: "offer", label: "Offer low – high", num: true, sort: (l) => L(l, "high_offer") ?? -1, cell: (l) => fmtRange(L(l, "low_offer"), L(l, "high_offer")) },
    { k: "trade", label: "Trade low – high", num: true, sort: (l) => L(l, "high_trade") ?? -1, cell: (l) => fmtRange(L(l, "low_trade"), L(l, "high_trade")) },
    { k: "settle", label: "Settlement", num: true, f: fmtCents },
    { k: "usd", label: "Dollar vol.", num: true, f: fmtMoney },
    { k: "trades", label: "Trades", num: true, f: (v) => v == null ? "–" : nf0.format(v) },
    { k: "vwap", label: "VWAP", num: true, f: fmtCents },
  ];
  const OPTIONAL_LABELS = { block_volume: "Block", efp_volume: "Exchange for Physical", efr_volume: "Exchange for Risk", threshold_volume: "Threshold", other_volume: "Other" };

  async function openDetail(sym, gs) {
    const row = day.rows.find((r) => r[C.sym] === sym);
    const shardNo = gs ?? row?.[C.gshard];
    if (shardNo == null) return;
    const req = ++detail.req;
    Object.assign(detail, { date: day.date, sel: sym, origin: sym, filter: "", sort: null, dir: "desc", tradesShown: 100, trades: null });
    els.dTitle.textContent = row ? title(row) : sym;
    els.dKicker.innerHTML = `<span class="tag">${esc(product(sym))}</span><span>Loading…</span>`;
    els.dGroup.textContent = "";
    els.dBody.innerHTML = `<div class="loading">Loading market…</div>`;
    if (!els.drawer.open) els.drawer.showModal();
    state.leg = sym; state.legShard = shardNo; writeUrl();
    try {
      const shard = await getShard("g", day.date, shardNo);
      if (req !== detail.req) return;
      detail.shard = shard;
      detail.col = Object.fromEntries(shard.columns.map((c, i) => [c, i]));
      detail.key = Object.keys(shard.groups).find((k) => shard.groups[k].some((l) => l[detail.col.symbol] === sym));
      if (!detail.key) throw new Error(`${sym} isn't in this day's market data`);
      detail.legs = shard.groups[detail.key];
      const traded = detail.legs.filter((l) => L(l, "trades") > 0).length;
      detail.tradedOnly = detail.legs.length > 60 && traded < detail.legs.length;
      if (!row) els.dTitle.textContent = legDesc(detail.legs.find((l) => L(l, "symbol") === sym));
      renderDetail();
      selectLeg(sym, true);
    } catch (e) {
      if (req === detail.req) els.dBody.innerHTML = `<p class="note warn">Couldn't load this market: ${esc(e.message)}</p>`;
    }
  }

  function closeDetail() {
    detail.req++;
    if (els.drawer.open) els.drawer.close();
  }

  function renderDetail() {
    const legs = detail.legs;
    const sum = (k) => legs.reduce((a, l) => a + (L(l, k) || 0), 0);
    const traded = legs.filter((l) => L(l, "trades") > 0).length;
    const hasOI = legs.some((l) => L(l, "open_interest") != null);
    const combo = detail.key.startsWith(COMBO_PREFIX);
    // Person per leg (day dictionary + codes learned from this market's legs)
    // and normalized search text, so the leg filter finds people by name even
    // when a leg's description is just a line ("40.5 Passing TDs").
    const legItems = legs.map((l) => ({ sym: L(l, "symbol"), desc: L(l, "description") || "" }));
    const legDict = new Map(codeDict);
    for (const [code, name] of K.buildCodeDict(legItems)) if (!legDict.has(code)) legDict.set(code, name);
    detail.legPersons = new Map(legItems.map((it) => [it.sym, K.personFor(it.sym, it.desc, legDict)]));
    detail.legHay = new Map(legItems.map((it) => [it.sym, K.normalize(`${it.sym} ${it.desc} ${detail.legPersons.get(it.sym)}`)]));
    const cat = K.categoryLabel(K.categoryOf(detail.key, legItems[0]?.desc || ""));
    els.dKicker.innerHTML = `<span class="tag">${esc(product(detail.key))}</span><span class="tag">${esc(cat)}</span>
      <span>${combo ? "Combination contract" : `Market · ${nf0.format(legs.length)} leg${legs.length === 1 ? "" : "s"} (${nf0.format(traded)} traded)`}</span>
      <span>· Trade date ${esc(fmtDate(detail.date))}</span>`;
    els.dGroup.textContent = legs.length > 1 ? detail.key : "";

    const dmr = detail.shard.dmr;
    const notes = [];
    if (!dmr) notes.push(`<p class="note warn">No Daily Market Report was available for this date, so only Time &amp; Sales data is shown.</p>`);
    else if (dmr.fallback) notes.push(`<p class="note warn">Leg details come from the ${esc(fmtDate(dmr.date))} Daily Market Report. The ${esc(fmtDate(detail.date))} report wasn't published when this was built. Dollar volume, trades and VWAP are from ${esc(fmtDate(detail.date))} Time &amp; Sales.</p>`);
    if (combo) notes.push(`<p class="note">Combination contracts are multi-leg parlays. The public reports don't say which markets they combine, so only the combination contract itself is shown.</p>`);

    const optional = LEG_TABLE.filter((c) => c.optional);
    detail.hidden = new Set(optional.filter((c) => legs.every((l) => !L(l, c.k))).map((c) => c.k));
    const hiddenNames = optional.filter((c) => detail.hidden.has(c.k)).map((c) => OPTIONAL_LABELS[c.k]);
    // Report quirk seen in the data: Offer/Trade price columns are 0 and Low/High Bid carry the
    // day's trade range. State it per market from the actual numbers rather than relabeling.
    const tradedLegs = legs.filter((l) => L(l, "trades") > 0);
    const zeroCols = ["offer", "trade"].filter((k) => legs.every((l) => !L(l, `low_${k}`) && !L(l, `high_${k}`)));
    const bidMatches = tradedLegs.filter((l) => L(l, "low") != null && Math.abs((L(l, "low_bid") ?? -1) - L(l, "low")) < 1e-9 && Math.abs((L(l, "high_bid") ?? -1) - L(l, "high")) < 1e-9).length;
    const quirk = [
      zeroCols.length ? `The report's ${zeroCols.join(" and ")} price columns are 0 for every leg here (shown as –).` : "A price of 0 in the report is shown as –.",
      tradedLegs.length && dmr && !dmr.fallback ? `Its Low/High Bid columns equal the day's lowest/highest trade price from Time & Sales for ${nf0.format(bidMatches)} of ${nf0.format(tradedLegs.length)} traded legs.` : "",
    ].filter(Boolean).join(" ");

    els.dBody.innerHTML = `${notes.join("")}
      <div class="mini-kpis">
        <div class="tile"><div class="tile-label">Legs</div><div class="tile-value">${nf0.format(legs.length)}</div><div class="tile-note">${nf0.format(traded)} traded on ${esc(fmtDate(detail.date, { month: "short", day: "numeric" }))}</div></div>
        <div class="tile"><div class="tile-label">Dollar volume</div><div class="tile-value">${esc(fmtMoneyCompact(sum("usd")))}</div><div class="tile-note">all legs</div></div>
        <div class="tile"><div class="tile-label">Contracts traded</div><div class="tile-value">${esc(fmtCountCompact(sum("contracts")))}</div><div class="tile-note">${esc(compact.format(sum("trades")))} trades</div></div>
        <div class="tile"><div class="tile-label">Open interest</div><div class="tile-value">${hasOI ? esc(fmtCountCompact(sum("open_interest"))) : "–"}</div><div class="tile-note">contracts, end of day</div></div>
      </div>
      <section class="card">
        <div class="card-head">
          <div><h2>Legs</h2><p class="card-sub">Every contract in this market, with all Daily Market Report columns plus Time &amp; Sales stats. Click a leg for its trades.</p></div>
          <button type="button" class="btn" id="legsCsv">Download legs CSV</button>
        </div>
        ${legs.length > 8 ? `<div class="legs-tools">
          <input type="search" id="legFilter" placeholder="Filter legs by person, e.g. a player's last name" aria-label="Filter legs" value="${esc(detail.filter)}">
          <label class="check-line" style="margin:0"><input type="checkbox" id="tradedOnly" ${detail.tradedOnly ? "checked" : ""}> Only legs that traded</label>
          <span class="note" id="legCount" style="margin:0"></span>
        </div>` : ""}
        <div class="legs-wrap"><table id="legsTable"><thead></thead><tbody></tbody></table></div>
        <p class="note">${hiddenNames.length ? `${esc(hiddenNames.join(", "))} volume ${hiddenNames.length === 1 ? "is" : "are"} 0 for every leg, so ${hiddenNames.length === 1 ? "that column is" : "those columns are"} hidden. ` : ""}${esc(quirk)}</p>
      </section>
      <section class="card" id="legDetail"></section>`;
    renderLegsTable();
  }

  function legRows() {
    const q = detail.filter.trim();
    let rows = detail.legs.filter((l) => {
      if (detail.tradedOnly && !(L(l, "trades") > 0) && L(l, "symbol") !== detail.sel) return false;
      if (!q) return true;
      const sym = L(l, "symbol");
      return K.personMatches(detail.legPersons?.get(sym), q)
        || K.textMatches(detail.legHay?.get(sym) || "", q);
    });
    const col = LEG_TABLE.find((c) => c.k === detail.sort);
    if (col) {
      const f = col.sort || ((l) => L(l, col.k) ?? -Infinity);
      const dir = detail.dir === "asc" ? 1 : -1;
      rows = rows.slice().sort((a, b) => { const x = f(a), y = f(b); return dir * (x < y ? -1 : x > y ? 1 : 0); });
    }
    return rows;
  }

  function renderLegsTable() {
    const table = document.getElementById("legsTable");
    if (!table) return;
    const cols = LEG_TABLE.filter((c) => !detail.hidden.has(c.k));
    table.querySelector("thead").innerHTML = `<tr>${cols.map((c) => {
      const sorted = detail.sort === c.k ? (detail.dir === "asc" ? "ascending" : "descending") : "none";
      return `<th scope="col" class="sortable ${c.num ? "num" : ""} ${c.cls || ""}" data-k="${c.k}" aria-sort="${sorted}">${esc(c.label)}</th>`;
    }).join("")}</tr>`;
    const rows = legRows();
    table.querySelector("tbody").innerHTML = rows.map((l) => {
      const sym = L(l, "symbol");
      const cells = cols.map((c) => {
        if (c.k === "leg") {
          const suffix = legSuffix(l);
          const person = detail.legPersons?.get(sym);
          const personLine = person && !K.normalize(legDesc(l)).includes(K.normalize(person))
            ? `<div class="m-person">${esc(person)}</div>` : "";
          return `<td class="legcell" title="${esc(legDesc(l))}">${personLine}<div class="m-title clamp">${esc(legDesc(l))}</div><div class="m-sym">${esc(suffix)}</div></td>`;
        }
        const html = c.cell ? c.cell(l) : esc(c.f(L(l, c.k)));
        return `<td class="${c.num ? "num" : ""}">${html}</td>`;
      }).join("");
      return `<tr data-leg="${esc(sym)}" class="${sym === detail.sel ? "sel" : ""} ${L(l, "trades") > 0 ? "" : "zero"}" tabindex="0" aria-selected="${sym === detail.sel}">${cells}</tr>`;
    }).join("") || `<tr><td colspan="${cols.length}" class="empty">No legs match.</td></tr>`;
    const count = document.getElementById("legCount");
    if (count) count.textContent = `Showing ${nf0.format(rows.length)} of ${nf0.format(detail.legs.length)} legs`;
  }

  async function selectLeg(sym, scroll) {
    detail.sel = sym;
    detail.tradesShown = 100;
    detail.trades = null;
    state.leg = sym; writeUrl();
    document.querySelectorAll("#legsTable tbody tr[data-leg]").forEach((tr) => {
      const on = tr.dataset.leg === sym;
      tr.classList.toggle("sel", on);
      tr.setAttribute("aria-selected", String(on));
      if (on && scroll) tr.scrollIntoView({ block: "nearest" });
    });
    const leg = detail.legs.find((l) => L(l, "symbol") === sym);
    const box = document.getElementById("legDetail");
    if (!leg || !box) return;
    const req = detail.req;
    renderLegPanel(leg, null);
    const ts = L(leg, "trade_shard");
    const shards = dayEntry().shards || {};
    if (!(L(leg, "trades") > 0)) { renderLegPanel(leg, { none: true }); return; }
    if (!shards.trade || ts == null) { renderLegPanel(leg, { unavailable: true }); return; }
    try {
      const shard = await getShard("t", detail.date, ts);
      if (req !== detail.req || detail.sel !== sym) return;
      const entry = shard.legs[sym];
      if (!entry) { renderLegPanel(leg, { unavailable: true }); return; }
      detail.trades = decodeTrades(entry, shard);
      renderLegPanel(leg, detail.trades);
    } catch (e) {
      if (detail.sel === sym) renderLegPanel(leg, { error: e.message });
    }
  }

  function decodeTrades(entry, shard) {
    const out = [];
    let t = shard.anchor_ms;
    for (let i = 0; i < entry.t.length; i++) {
      t += entry.t[i];
      out.push({ ms: t, p: entry.p[i], q: entry.q[i] });
    }
    const bars = (entry.b || []).map(([k, o, h, l, c, v, n]) => ({ start: shard.anchor_ms + k * shard.bar_ms, o, h, l, c, v, n }));
    return { list: out, bars, total: entry.n, cap: shard.cap, anchor: shard.anchor_ms, barMs: shard.bar_ms };
  }

  const fmtNotional = (v) => v > 0 && v < 0.005 ? "<$0.01" : fmtMoney(v);
  const sizeLabel = (bytes) => bytes ? ` (${nf0.format(Math.max(1, Math.round(bytes / 1e6)))} MB)` : "";

  function upstreamFile(kind, file) {
    return `${(index.upstream || UPSTREAM_DEFAULT).replace(/\/$/, "")}/files/${kind}/${file}`;
  }

  function renderLegPanel(leg, tr) {
    const box = document.getElementById("legDetail");
    const sym = L(leg, "symbol");
    const dmr = detail.shard.dmr;
    const anchor = detail.shard.anchor_ms;
    const rel = (k) => L(leg, k) == null ? null : anchor + L(leg, k);
    const kvNum = (k) => esc(L(leg, k) == null ? "–" : fmtCount(L(leg, k)));
    const dmrRows = dmr ? `
      <dt>Report ID</dt><dd>${esc(L(leg, "report_id") ?? "–")}</dd>
      <dt>Business date</dt><dd>${esc(dmr.date)}</dd>
      <dt>Symbol</dt><dd><code>${esc(sym)}</code></dd>
      <dt>Description</dt><dd>${esc(L(leg, "description") || "–")}</dd>
      <dt>Maturity</dt><dd>${esc(L(leg, "maturity_date") || "–")} ${esc(L(leg, "maturity_time") || "")}</dd>
      <dt>Strike price</dt><dd>${esc(L(leg, "strike") ?? "–")}</dd>
      <h4>Volume &amp; interest (contracts)</h4>
      <dt>Open interest</dt><dd>${kvNum("open_interest")}</dd>
      <dt>Trade volume</dt><dd>${kvNum("trade_volume")}</dd>
      <dt>Block volume</dt><dd>${kvNum("block_volume")}</dd>
      <dt>Exchange for Physical</dt><dd>${kvNum("efp_volume")}</dd>
      <dt>Exchange for Risk</dt><dd>${kvNum("efr_volume")}</dd>
      <dt>Threshold volume</dt><dd>${kvNum("threshold_volume")}</dd>
      <dt>Other volume</dt><dd>${kvNum("other_volume")}</dd>
      <h4>Prices (per $1 contract)</h4>
      <dt>Low / high bid</dt><dd>${fmtPriceRaw(L(leg, "low_bid"))} / ${fmtPriceRaw(L(leg, "high_bid"))}</dd>
      <dt>Low / high offer</dt><dd>${fmtPriceRaw(L(leg, "low_offer"))} / ${fmtPriceRaw(L(leg, "high_offer"))}</dd>
      <dt>Low / high trade</dt><dd>${fmtPriceRaw(L(leg, "low_trade"))} / ${fmtPriceRaw(L(leg, "high_trade"))}</dd>
      <dt>Settlement price</dt><dd>${fmtPriceRaw(L(leg, "settle"))}</dd>` : `<dt>Daily Market Report</dt><dd>not available</dd>`;

    // Price stats from the stored trades/bars when present.
    const lo = L(leg, "low"), hi = L(leg, "high");
    const last = tr && tr.list && tr.list.length ? tr.list[tr.list.length - 1].p : null;
    const tasRows = `
      <dt>Trades</dt><dd>${esc(nf0.format(L(leg, "trades") || 0))}</dd>
      <dt>Contracts traded</dt><dd>${esc(fmtCount(L(leg, "contracts") || 0))}</dd>
      <dt>Dollar volume</dt><dd>${esc(fmtMoney(L(leg, "usd") || 0))}</dd>
      <dt>VWAP</dt><dd>${fmtPriceRaw(L(leg, "vwap"))}</dd>
      <dt>First trade</dt><dd>${esc(rel("first_ms") ? fmtMs(rel("first_ms")) + " ET" : "–")}</dd>
      <dt>Last trade</dt><dd>${esc(rel("last_ms") ? fmtMs(rel("last_ms")) + " ET" : "–")}</dd>
      ${lo != null ? `<dt>Low / high trade</dt><dd>${fmtPriceRaw(lo)} / ${fmtPriceRaw(hi)}</dd>` : ""}
      ${last != null ? `<dt>Last price</dt><dd>${fmtPriceRaw(last)}</dd>` : ""}`;

    const tasEntry = day.sources?.tas;
    const dmrSrc = dmr;
    let tradesHtml;
    if (!tr) tradesHtml = `<div class="loading">Loading trades…</div>`;
    else if (tr.none) tradesHtml = `<p class="note">This leg didn't trade on ${esc(fmtDate(detail.date))}.</p>`;
    else if (tr.unavailable) tradesHtml = `<p class="note">Individual trades are kept for the latest ${esc(index.trade_days || "few")} trade dates only. The full ${esc(fmtDate(detail.date))} Time &amp; Sales file is linked above.</p>`;
    else if (tr.error) tradesHtml = `<p class="note warn">Couldn't load trades: ${esc(tr.error)}</p>`;
    else tradesHtml = `
      <p class="chart-title">Trade prices</p>
      ${tr.bars.length ? `<p class="note">Before ${esc(fmtMs(tr.list[0]?.ms).replace(/:\d\d\.\d+/, ""))} ET the lighter line shows 5-minute bar closes (only the latest ${nf0.format(tr.cap)} trades are stored individually).</p>` : ""}
      <div class="mchart" id="priceChart"></div>
      <p class="chart-title" id="volTitle">Contracts traded</p><div class="mchart" id="volChart"></div>
      <div class="card-head" style="margin-top:14px">
        <div><h3 style="margin:0;font-size:14px">Trades</h3>
        <p class="card-sub">${tr.list.length < tr.total
          ? `Latest ${nf0.format(tr.list.length)} of ${nf0.format(tr.total)} trades. Earlier trades appear in the charts as 5-minute bars.`
          : `All ${nf0.format(tr.total)} trade${tr.total === 1 ? "" : "s"}, newest first.`} Times are ET.</p></div>
        <button type="button" class="btn" id="tradesCsv">Download trades CSV</button>
      </div>
      <div class="trades-wrap"><table><thead><tr><th scope="col">Time (ET)</th><th scope="col" class="num">Price</th><th scope="col" class="num">Contracts</th><th scope="col" class="num">Notional</th></tr></thead><tbody id="tradesBody"></tbody></table></div>
      <div id="tradesMore"></div>`;

    box.innerHTML = `
      <div class="card-head">
        <div>
          <h2>${esc(legDesc(leg))}</h2>
          <p class="card-sub"><code>${esc(sym)}</code></p>
        </div>
        <div class="leg-actions">
          ${tasEntry ? `<a class="btn" href="${esc(upstreamFile("time-and-sales", tasEntry.file))}" rel="noopener">Full Time &amp; Sales CSV${sizeLabel(tasEntry.size)}</a>` : ""}
          ${dmrSrc ? `<a class="btn" href="${esc(upstreamFile("daily-market-report", dmrSrc.file))}" rel="noopener">Full Daily Market Report CSV${sizeLabel(dmrSrc.size)}</a>` : ""}
        </div>
      </div>
      <div class="leg-grid">
        <div><h3 class="chart-title">Daily Market Report${dmr && dmr.fallback ? ` (${esc(fmtDate(dmr.date))})` : ""}</h3><dl class="kv">${dmrRows}</dl></div>
        <div><h3 class="chart-title">Time &amp; Sales, ${esc(fmtDate(detail.date))}</h3><dl class="kv">${tasRows}</dl></div>
      </div>
      ${tradesHtml}`;
    if (tr && tr.list) {
      const H = 3600 * 1000;
      const first = rel("first_ms") ?? tr.anchor, lastMs = rel("last_ms") ?? tr.anchor + DAY_MS;
      tr.x0 = Math.floor(first / H) * H;
      tr.x1 = Math.max(Math.ceil((lastMs + 1) / H) * H, tr.x0 + H);
      renderPriceChart(tr);
      renderVolumeChart(tr);
      renderTrades();
    }
  }

  function renderTrades() {
    const tr = detail.trades;
    const body = document.getElementById("tradesBody");
    if (!tr || !body) return;
    const n = Math.min(detail.tradesShown, tr.list.length);
    let html = "";
    for (let i = tr.list.length - 1; i >= tr.list.length - n; i--) {
      const t = tr.list[i];
      html += `<tr><td>${esc(fmtMs(t.ms))}</td><td class="num">${fmtCents(t.p)}</td><td class="num">${esc(fmtCount(t.q))}</td><td class="num">${esc(fmtNotional(t.p * t.q))}</td></tr>`;
    }
    body.innerHTML = html;
    const more = document.getElementById("tradesMore");
    more.innerHTML = n < tr.list.length
      ? `<p style="text-align:center"><button type="button" class="btn" id="moreTrades">Show ${nf0.format(Math.min(200, tr.list.length - n))} more (${nf0.format(n)} of ${nf0.format(tr.list.length)} shown)</button></p>` : "";
  }

  // --- small charts (single series each; no shared y-axis)
  const DAY_MS = 24 * 3600 * 1000;
  function timeTicks(x0, x1) {
    const out = [];
    const span = (x1 - x0) / 3600000;
    const step = (span <= 3 ? 0.5 : span <= 8 ? 1 : span <= 16 ? 2 : 3) * 3600 * 1000;
    for (let t = Math.ceil(x0 / step) * step; t <= x1; t += step) out.push(t);
    return out;
  }
  function niceRange(lo, hi) {
    if (lo === hi) { lo = Math.max(0, lo - 0.05); hi = Math.min(1, hi + 0.05); }
    const span = hi - lo;
    const raw = span / 4;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
    const a = Math.max(0, Math.floor(lo / step) * step), b = Math.min(1, Math.ceil(hi / step) * step);
    const ticks = [];
    for (let v = a; v <= b + step / 2; v += step) ticks.push(+v.toFixed(6));
    return { lo: a, hi: Math.max(b, a + step), ticks };
  }

  function chartFrame(el, H) {
    const W = Math.max(el.clientWidth || 700, 300);
    return { W, H, padL: 48, padR: 12, padT: 10, padB: 26 };
  }

  function renderPriceChart(tr) {
    const el = document.getElementById("priceChart");
    if (!el) return;
    const pts = [
      ...tr.bars.map((b) => ({ ms: b.start + tr.barMs / 2, p: b.c, bar: b })),
      ...tr.list.map((t) => ({ ms: t.ms, p: t.p, q: t.q })),
    ];
    if (!pts.length) { el.innerHTML = ""; return; }
    const f = chartFrame(el, 200);
    const x0 = tr.x0, x1 = tr.x1;
    let lo = Infinity, hi = -Infinity;
    for (const b of tr.bars) { lo = Math.min(lo, b.l); hi = Math.max(hi, b.h); }
    for (const t of tr.list) { lo = Math.min(lo, t.p); hi = Math.max(hi, t.p); }
    const yr = niceRange(lo, hi);
    const plotW = f.W - f.padL - f.padR, plotH = f.H - f.padT - f.padB;
    const x = (ms) => f.padL + ((ms - x0) / (x1 - x0)) * plotW;
    const y = (p) => f.padT + plotH - ((p - yr.lo) / (yr.hi - yr.lo)) * plotH;
    const step = (arr) => arr.map((pt, i) => `${i ? "H" : "M"}${x(pt.ms).toFixed(1)}${i ? "" : `,${y(pt.p).toFixed(1)}`}V${y(pt.p).toFixed(1)}`).join("");
    const nb = tr.bars.length;
    let svg = `<svg viewBox="0 0 ${f.W} ${f.H}" width="${f.W}" height="${f.H}" role="img" aria-label="Trade prices over the trade date; values are in the trades table.">`;
    svg += `<g class="grid">`;
    for (const v of yr.ticks) svg += `<line x1="${f.padL}" x2="${f.W - f.padR}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${f.padL - 6}" y="${y(v) + 4}" text-anchor="end">${esc(fmtCents(v))}</text>`;
    for (const t of timeTicks(x0, x1)) svg += `<text class="tick" x="${x(t)}" y="${f.H - 8}" text-anchor="middle">${esc(etShort.format(t))}</text>`;
    svg += `</g>`;
    if (nb) {
      svg += `<path class="line binned" d="${step(pts.slice(0, nb + (tr.list.length ? 1 : 0)))}"/>`;
      const sx = x(tr.list.length ? tr.list[0].ms : x1);
      svg += `<line class="split" x1="${sx}" x2="${sx}" y1="${f.padT}" y2="${f.padT + plotH}"/>`;
    }
    if (tr.list.length) svg += `<path class="line" d="${step(pts.slice(nb))}"/>`;
    if (pts.length === 1) svg += `<circle class="dot" cx="${x(pts[0].ms)}" cy="${y(pts[0].p)}" r="4"/>`;
    svg += `<g class="hover" visibility="hidden"><line class="cross" y1="${f.padT}" y2="${f.padT + plotH}"/><circle class="dot" r="4"/></g>`;
    svg += `<rect class="overlay" x="${f.padL}" y="${f.padT}" width="${plotW}" height="${plotH}" fill="transparent"/>`;
    svg += `</svg><div class="tooltip" hidden></div>`;
    el.innerHTML = svg;

    const hover = el.querySelector(".hover"), tip = el.querySelector(".tooltip");
    const overlay = el.querySelector(".overlay");
    const svgEl = el.querySelector("svg");
    const xs = pts.map((p) => p.ms);
    overlay.addEventListener("mousemove", (e) => {
      const r = svgEl.getBoundingClientRect();
      const ms = x0 + ((e.clientX - r.left) * (f.W / r.width) - f.padL) / plotW * (x1 - x0);
      let lo2 = 0, hi2 = xs.length - 1;
      while (lo2 < hi2) { const m = (lo2 + hi2) >> 1; if (xs[m] < ms) lo2 = m + 1; else hi2 = m; }
      const i = lo2 > 0 && Math.abs(xs[lo2 - 1] - ms) < Math.abs(xs[lo2] - ms) ? lo2 - 1 : lo2;
      const pt = pts[i];
      hover.setAttribute("visibility", "visible");
      hover.querySelector("line").setAttribute("x1", x(pt.ms)); hover.querySelector("line").setAttribute("x2", x(pt.ms));
      hover.querySelector("circle").setAttribute("cx", x(pt.ms)); hover.querySelector("circle").setAttribute("cy", y(pt.p));
      tip.innerHTML = pt.bar
        ? `<div class="tt-title">${esc(etShort.format(pt.bar.start))} – ${esc(etShort.format(pt.bar.start + tr.barMs))} ET</div><dl>
           <dt>Open / close</dt><dd>${fmtCents(pt.bar.o)} / ${fmtCents(pt.bar.c)}</dd><dt>Low / high</dt><dd>${fmtCents(pt.bar.l)} / ${fmtCents(pt.bar.h)}</dd>
           <dt>Contracts</dt><dd>${esc(fmtCount(pt.bar.v))}</dd><dt>Trades</dt><dd>${nf0.format(pt.bar.n)}</dd></dl>`
        : `<div class="tt-title">${esc(fmtMs(pt.ms))} ET</div><dl><dt>Price</dt><dd>${fmtCents(pt.p)}</dd><dt>Contracts</dt><dd>${esc(fmtCount(pt.q))}</dd><dt>Notional</dt><dd>${esc(fmtNotional(pt.p * pt.q))}</dd></dl>`;
      tip.hidden = false;
      const px = (x(pt.ms) / f.W) * r.width;
      const tw = tip.offsetWidth;
      tip.style.left = `${px + 14 + tw > r.width ? px - tw - 14 : px + 14}px`;
      tip.style.top = `${Math.max(0, (y(pt.p) / f.H) * r.height - 30)}px`;
    });
    overlay.addEventListener("mouseleave", () => { hover.setAttribute("visibility", "hidden"); tip.hidden = true; });
  }

  function renderVolumeChart(tr) {
    const el = document.getElementById("volChart");
    if (!el) return;
    const spanH = (tr.x1 - tr.x0) / 3600000;
    const BUCKET = (spanH <= 3 ? 5 : spanH <= 12 ? 15 : 30) * 60 * 1000;
    const vt = document.getElementById("volTitle");
    if (vt) vt.textContent = `Contracts traded per ${BUCKET / 60000} minutes`;
    const buckets = new Map();
    const add = (ms, v, n) => {
      const k = Math.floor((ms - tr.x0) / BUCKET);
      const b = buckets.get(k) || { v: 0, n: 0 };
      b.v += v; b.n += n; buckets.set(k, b);
    };
    for (const b of tr.bars) add(b.start, b.v, b.n);
    for (const t of tr.list) add(t.ms, t.q, 1);
    const f = chartFrame(el, 150);
    const nSlots = (tr.x1 - tr.x0) / BUCKET;
    const plotW = f.W - f.padL - f.padR, plotH = f.H - f.padT - f.padB;
    const slot = plotW / nSlots;
    const colW = Math.max(1, Math.min(24, slot - 2));   // 2px surface gap between columns
    const maxV = Math.max(...[...buckets.values()].map((b) => b.v), 1);
    const yt = ticks(maxV, 3);
    const yMax = yt[yt.length - 1];
    const y = (v) => f.padT + plotH - (v / yMax) * plotH;
    const x = (ms) => f.padL + ((ms - tr.x0) / (tr.x1 - tr.x0)) * plotW;
    let svg = `<svg viewBox="0 0 ${f.W} ${f.H}" width="${f.W}" height="${f.H}" role="img" aria-label="Contracts traded per 15 minutes; values are in the trades table.">`;
    svg += `<g class="grid">`;
    for (const v of yt) svg += `<line x1="${f.padL}" x2="${f.W - f.padR}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${f.padL - 6}" y="${y(v) + 4}" text-anchor="end">${esc(fmtCountCompact(v))}</text>`;
    for (const t of timeTicks(tr.x0, tr.x1)) svg += `<text class="tick" x="${x(t)}" y="${f.H - 8}" text-anchor="middle">${esc(etShort.format(t))}</text>`;
    svg += `</g>`;
    for (const [k, b] of [...buckets.entries()].sort((a, c) => a[0] - c[0])) {
      const cx = f.padL + slot * k + slot / 2, top = y(b.v), base = y(0);
      const rad = Math.min(colW / 2, 4, base - top);
      const x0 = cx - colW / 2, x1c = cx + colW / 2;
      svg += `<g class="vcol" data-k="${k}"><rect class="hitcol" x="${f.padL + slot * k}" y="${f.padT}" width="${slot}" height="${plotH}"/>`;
      svg += `<path class="bar" d="M${x0},${base}V${top + rad}Q${x0},${top} ${x0 + rad},${top}H${x1c - rad}Q${x1c},${top} ${x1c},${top + rad}V${base}Z"/></g>`;
    }
    svg += `</svg><div class="tooltip" hidden></div>`;
    el.innerHTML = svg;
    const tip = el.querySelector(".tooltip"), svgEl = el.querySelector("svg");
    el.addEventListener("mousemove", (e) => {
      const g = e.target.closest(".vcol");
      if (!g) { tip.hidden = true; return; }
      const k = Number(g.dataset.k), b = buckets.get(k), start = tr.x0 + k * BUCKET;
      tip.innerHTML = `<div class="tt-title">${esc(etShort.format(start))} – ${esc(etShort.format(start + BUCKET))} ET</div><dl><dt>Contracts</dt><dd>${esc(fmtCount(b.v))}</dd><dt>Trades</dt><dd>${nf0.format(b.n)}</dd></dl>`;
      tip.hidden = false;
      const r = svgEl.getBoundingClientRect();
      const px = ((f.padL + slot * k) / f.W) * r.width;
      tip.style.left = `${px + 14 + tip.offsetWidth > r.width ? px - tip.offsetWidth - 6 : px + 14}px`;
      tip.style.top = `0px`;
    });
    el.addEventListener("mouseleave", () => { tip.hidden = true; });
  }

  function csvDownload(name, head, rows) {
    const q = (s) => /[",\n]/.test(String(s ?? "")) ? `"${String(s).replace(/"/g, '""')}"` : String(s ?? "");
    const text = [head.join(",")].concat(rows.map((r) => r.map(q).join(","))).join("\n") + "\n";
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function bindDetail() {
    els.dClose.addEventListener("click", closeDetail);
    els.drawer.addEventListener("close", () => { detail.req++; state.leg = null; state.legShard = null; writeUrl(); });
    // click on the backdrop (outside the panel) closes
    els.drawer.addEventListener("click", (e) => { if (e.target === els.drawer) closeDetail(); });
    els.dBody.addEventListener("click", (e) => {
      const th = e.target.closest("#legsTable th.sortable");
      if (th) {
        const k = th.dataset.k, col = LEG_TABLE.find((c) => c.k === k);
        if (detail.sort === k) detail.dir = detail.dir === "desc" ? "asc" : "desc";
        else { detail.sort = k; detail.dir = col?.asc ? "asc" : "desc"; }
        renderLegsTable();
        return;
      }
      const tr = e.target.closest("#legsTable tr[data-leg]");
      if (tr) { selectLeg(tr.dataset.leg, false); document.getElementById("legDetail")?.scrollIntoView({ behavior: "smooth", block: "start" }); return; }
      if (e.target.id === "moreTrades") { detail.tradesShown += 200; renderTrades(); return; }
      if (e.target.id === "legsCsv") {
        csvDownload(`${detail.key}-${detail.date}-legs.csv`, detail.shard.columns,
          detail.legs.map((l) => l.map((v, i) => (detail.shard.columns[i] === "first_ms" || detail.shard.columns[i] === "last_ms") && v != null ? new Date(detail.shard.anchor_ms + v).toISOString() : v)));
        return;
      }
      if (e.target.id === "tradesCsv" && detail.trades) {
        csvDownload(`${detail.sel}-${detail.date}-trades.csv`, ["time_utc", "epoch_ms", "price", "contracts", "notional"],
          detail.trades.list.map((t) => [new Date(t.ms).toISOString(), t.ms, t.p, t.q, +(t.p * t.q).toFixed(6)]));
      }
    });
    els.dBody.addEventListener("keydown", (e) => {
      const tr = e.target.closest?.("#legsTable tr[data-leg]");
      if (tr && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); selectLeg(tr.dataset.leg, false); }
    });
    let fTimer;
    els.dBody.addEventListener("input", (e) => {
      if (e.target.id === "legFilter") { clearTimeout(fTimer); fTimer = setTimeout(() => { detail.filter = e.target.value; renderLegsTable(); }, 150); }
    });
    els.dBody.addEventListener("change", (e) => {
      if (e.target.id === "tradedOnly") { detail.tradedOnly = e.target.checked; renderLegsTable(); }
    });
  }

  // --------------------------------------------------------- freshness check
  function setStatus(kind, text, title = "") {
    els.status.innerHTML = `<span class="dot ${kind}" aria-hidden="true"></span><span>${esc(text)}</span>`;
    els.status.title = title;
  }

  async function checkUpstream() {
    const latest = index.days[0];
    if (!latest) { setStatus("bad", "No data yet"); showBanner("The dashboard has no data yet."); return; }
    const base = (index.upstream || UPSTREAM_DEFAULT).replace(/\/$/, "");
    const label = `Data for ${fmtDate(latest.date)}`;
    try {
      const [tas, dmr] = await Promise.all([
        getJson(`${base}/files/time-and-sales/manifest.json`),
        getJson(`${base}/files/daily-market-report/manifest.json`),
      ]);
      const byDate = (m) => {
        const out = {};
        for (const f of m.files || []) {
          const g = /^(\d{4})(\d{2})(\d{2})-/.exec(f.filename || "");
          if (g) out[`${g[1]}-${g[2]}-${g[3]}`] = f;
        }
        return out;
      };
      const t = byDate(tas), d = byDate(dmr);
      const upLatest = Object.keys(t).sort().pop();
      const msgs = [];
      if (upLatest && upLatest > latest.date) {
        msgs.push(`Polymarket US published Time & Sales for ${fmtDate(upLatest)} at ${fmtTime(t[upLatest].lastModified)}; this dashboard shows ${fmtDate(latest.date)}.`);
      } else {
        const tasEntry = t[latest.date];
        if (tasEntry && tasEntry.eTag !== latest.sources.tas.etag) msgs.push(`The ${fmtDate(latest.date)} Time & Sales report was revised at ${fmtTime(tasEntry.lastModified)}.`);
        const dmrEntry = d[latest.date];
        const have = latest.sources.dmr;
        if (dmrEntry && (!have || have.date !== latest.date)) msgs.push(`The ${fmtDate(latest.date)} Daily Market Report (descriptions, open interest) is now available.`);
        else if (dmrEntry && have && dmrEntry.eTag !== have.etag) msgs.push(`The ${fmtDate(latest.date)} Daily Market Report was revised.`);
      }
      if (msgs.length) {
        setStatus("warn", `${label} · update available`, msgs.join(" "));
        showBanner(msgs.join(" "));
      } else {
        const partial = latest.sources.dmr?.fallback;
        setStatus(partial ? "idle" : "good",
          `${label} · up to date${partial ? " (Daily Market Report pending)" : ""}`,
          `Checked against polymarketexchange.com at ${fmtTime(new Date().toISOString())}`);
        els.banner.hidden = true;
      }
    } catch (e) {
      setStatus("idle", `${label} · built ${fmtTime(index.generated)}`, `Couldn't check upstream for newer reports: ${e.message}`);
    }
  }
  function showBanner(msg) { els.bannerMsg.textContent = msg + " Run the update job to refresh."; els.banner.hidden = false; }

  // --------------------------------------------------------- manual run (GitHub Actions)
  function repoInfo() {
    let repo = index?.repo;
    if (!repo && location.hostname.endsWith(".github.io")) {
      const owner = location.hostname.split(".")[0];
      const seg = location.pathname.split("/").filter(Boolean)[0];
      repo = `${owner}/${seg || `${owner}.github.io`}`;
    }
    return { repo, workflow: index?.workflow || "update.yml", branch: index?.branch || "main" };
  }

  function openRunDialog() {
    const { repo, workflow } = repoInfo();
    const token = localStorage.getItem(TOKEN_KEY);
    els.actionsLink.href = repo ? `https://github.com/${repo}/actions/workflows/${workflow}` : "https://github.com";
    els.runWithToken.hidden = !token || !repo;
    els.runNoToken.hidden = !!(token && repo);
    if (!els.dialog.open) els.dialog.showModal();
  }

  const gh = async (path, opts = {}) => {
    const res = await fetch(`https://api.github.com${path}`, {
      ...opts,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${localStorage.getItem(TOKEN_KEY)}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(opts.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    if (!res.ok) {
      let msg = `${res.status} ${res.statusText}`;
      try { const j = await res.json(); if (j.message) msg += ` – ${j.message}`; } catch { /* empty body */ }
      throw new Error(msg);
    }
    return res.status === 204 ? null : res.json();
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function progress(lines) {
    els.runProgress.innerHTML = lines.map(([kind, html]) =>
      `<div class="step"><span class="${kind}">${kind === "ok" ? "✓" : kind === "err" ? "✕" : "…"}</span><span>${html}</span></div>`).join("");
  }

  async function dispatchRun() {
    const { repo, workflow, branch } = repoInfo();
    const force = els.forceRun.checked;
    els.dispatchBtn.disabled = true;
    const log = [["wait", "Starting workflow…"]];
    progress(log);
    try {
      const startedAt = Date.now();
      await gh(`/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
        method: "POST", body: JSON.stringify({ ref: branch, inputs: { force: String(force) } }),
      });
      log[0] = ["ok", "Workflow started"];
      // Find the run we just created and follow it.
      let run = null;
      for (let i = 0; i < 40 && !run; i++) {
        await sleep(3000);
        const res = await gh(`/repos/${repo}/actions/workflows/${workflow}/runs?event=workflow_dispatch&per_page=5`);
        run = (res.workflow_runs || []).find((r) => Date.parse(r.created_at) >= startedAt - 120000);
      }
      if (!run) throw new Error("Couldn't find the run. Check the Actions tab.");
      const link = `<a href="${esc(run.html_url)}" target="_blank" rel="noopener">run #${run.run_number}</a>`;
      while (run.status !== "completed") {
        log[1] = ["wait", `${link} is ${esc(run.status.replace("_", " "))}…`];
        progress(log);
        await sleep(6000);
        run = await gh(`/repos/${repo}/actions/runs/${run.id}`);
      }
      if (run.conclusion !== "success") { log[1] = ["err", `${link} finished: ${esc(run.conclusion)}`]; progress(log); return; }
      log[1] = ["ok", `${link} succeeded`];
      const jobs = await gh(`/repos/${repo}/actions/runs/${run.id}/jobs`);
      const deploy = (jobs.jobs || []).find((j) => j.name === "deploy");
      if (!deploy || deploy.conclusion === "skipped") {
        log.push(["ok", "Upstream had no new reports, so there was nothing to deploy. Tick “Rebuild” to force it."]);
        progress(log);
        return;
      }
      log.push(["wait", "Waiting for GitHub Pages to serve the new data…"]);
      progress(log);
      const before = index.generated;
      for (let i = 0; i < 60; i++) {
        await sleep(10000);
        try {
          const fresh = await getJson(`data/index.json?t=${Date.now()}`);
          if (fresh.generated !== before) {
            log[log.length - 1] = ["ok", "New data is live. Reloaded."];
            progress(log);
            state.date = fresh.latest;
            await init(true);
            return;
          }
        } catch { /* keep polling */ }
      }
      log[log.length - 1] = ["err", "Deployed, but the new data isn't showing yet. Reload the page in a minute."];
      progress(log);
    } catch (e) {
      log.push(["err", esc(e.message)]);
      progress(log);
    } finally {
      els.dispatchBtn.disabled = false;
    }
  }

  // ------------------------------------------------------------------- events
  function bind() {
    let tTimer;
    const applyThreshold = () => {
      const v = parseNum(els.threshold.value);
      if (v > 0) { state.threshold = v; state.sort = null; syncControls(); render(); }
    };
    els.threshold.addEventListener("input", () => { clearTimeout(tTimer); tTimer = setTimeout(() => {
      const v = parseNum(els.threshold.value);
      if (v > 0) { state.threshold = v; els.chips.forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.t) === v))); render(); }
    }, 250); });
    els.threshold.addEventListener("change", applyThreshold);
    els.threshold.addEventListener("keydown", (e) => { if (e.key === "Enter") applyThreshold(); });
    els.chips.forEach((b) => b.addEventListener("click", () => { state.threshold = Number(b.dataset.t); syncControls(); render(); }));
    els.seg.forEach((b) => b.addEventListener("click", () => {
      if (state.metric === b.dataset.m) return;
      state.metric = b.dataset.m; state.sort = null; syncControls(); render();
    }));
    els.levelSeg.forEach((b) => b.addEventListener("click", () => {
      if (state.level === b.dataset.l) return;
      state.level = b.dataset.l; state.sort = null; syncLevel(); render();
    }));
    els.topN.addEventListener("change", () => { state.topN = Number(els.topN.value); render(); });
    els.product.addEventListener("change", () => { state.product = els.product.value; render(); });
    els.category.addEventListener("change", () => { state.category = els.category.value; render(); });
    els.searchScope.addEventListener("change", () => { state.scope = els.searchScope.value; syncSearchScope(); render(); });
    els.legsAll.addEventListener("change", () => { state.legsAll = els.legsAll.checked; render(); });
    els.peopleResults.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-sym]");
      if (b) openDetail(b.dataset.sym, Number(b.dataset.gs));
    });
    let sTimer;
    els.search.addEventListener("input", () => { clearTimeout(sTimer); sTimer = setTimeout(() => { state.q = els.search.value; render(); }, 200); });
    els.minVol.addEventListener("change", () => { const v = parseNum(els.minVol.value); state.min = v >= 0 ? v : 0; syncControls(); render(); });
    els.combos.addEventListener("change", () => { state.combos = els.combos.checked; render(); });
    els.date.addEventListener("change", async () => {
      state.date = els.date.value;
      closeDetail();
      try { await loadDay(state.date); render(); } catch (e) { setStatus("bad", `Couldn't load ${state.date}: ${e.message}`); }
    });
    els.table.querySelector("thead").addEventListener("click", (e) => {
      const th = e.target.closest("th.sortable");
      if (!th) return;
      const k = th.dataset.k;
      if ((state.sort || state.metric) === k) state.dir = state.dir === "desc" ? "asc" : "desc";
      else state.dir = "desc";
      state.sort = k;
      renderTable();
    });
    els.csvBtn.addEventListener("click", downloadCsv);
    els.tbody.addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-sym]");
      if (tr && !e.target.closest("a")) openDetail(tr.dataset.sym);
    });
    bindDetail();

    els.chart.addEventListener("mousemove", (e) => { const g = e.target.closest(".row"); g ? showTip(g, e) : hideTip(); });
    els.chart.addEventListener("mouseleave", hideTip);
    els.chart.addEventListener("focusin", (e) => { const g = e.target.closest(".row"); if (g) showTip(g); });
    els.chart.addEventListener("focusout", hideTip);
    let rTimer;
    window.addEventListener("resize", () => { clearTimeout(rTimer); rTimer = setTimeout(() => day && renderChart(), 150); });

    els.runBtn.addEventListener("click", openRunDialog);
    els.bannerRun.addEventListener("click", openRunDialog);
    els.saveToken.addEventListener("click", () => {
      const v = els.tokenInput.value.trim();
      if (!v) return;
      localStorage.setItem(TOKEN_KEY, v);
      els.tokenInput.value = "";
      openRunDialog();
    });
    els.forgetToken.addEventListener("click", () => { localStorage.removeItem(TOKEN_KEY); els.runProgress.innerHTML = ""; openRunDialog(); });
    els.dispatchBtn.addEventListener("click", dispatchRun);
  }

  async function init(reload = false) {
    try {
      await loadIndex();
      if (!index.latest) { setStatus("bad", "No data yet"); showBanner("The dashboard has no data yet."); return; }
      await loadDay(state.date);
      syncControls();
      render();
      checkUpstream();
      if (state.leg && state.legShard != null && !reload) openDetail(state.leg, state.legShard);
    } catch (e) {
      setStatus("bad", "Couldn't load dashboard data");
      showBanner(`Data failed to load (${e.message}).`);
      if (!reload) console.error(e);
    }
  }

  readUrl();
  syncControls();
  bind();
  init();
})();
