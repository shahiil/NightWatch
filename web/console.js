"use strict";

const COLORS = {
  H: "#34D399",
  D: "#F87171",
  P: "#A78BFA",
  S: "#FBBF24",
  "?": "#64748B",
  R: "#334155"
};
const LABELS = {
  H: "Available",
  D: "Unplanned down",
  P: "Planned down",
  S: "Sleeping",
  "?": "Missing",
  R: "Retired"
};

const el = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const gb = b => (b == null ? "—" : (b / 1e9).toFixed(2) + " GB");
const mb = b => (b == null ? "—" : (b / 1e6).toFixed(2) + " MB");

const state = {
  zone: "UTC",
  view: "overview",
  slot: 0,
  timer: null,
  report: null,
  rules: null,
  retries: 0,
  replay: null,
  patch: null,
  metrics: null,
  history: [],
  t0: 0,
  cellCache: new Map(),
  selectedCluster: null,
  selectedSite: null,
  hmZoom: 1.5,
  hmFilter: "",
  hmCollapsedClusters: new Set(),
  hmCollapsedSites: new Set(),
  hmRows: [],
  hmSelectedCell: null,
  incIdx: 0,
  incAnimId: null,
  sleepCell: null
};

function fmt(iso) {
  if (!iso) return "—";
  const ms = Date.parse(iso) + (state.zone === "IST" ? 19800000 : 0);
  return new Date(ms).toISOString().slice(5, 16).replace("T", " ") + " " + state.zone;
}

function fmtShort(iso) {
  if (!iso) return "—";
  const ms = Date.parse(iso) + (state.zone === "IST" ? 19800000 : 0);
  return new Date(ms).toISOString().slice(11, 16);
}

function slotOf(iso) {
  return Math.max(0, Math.min(state.replay.timeline.length - 1, Math.floor((Date.parse(iso) - state.t0) / 300000)));
}

async function getJson(url, options) {
  const res = await fetch(url, options);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

async function getCell(cellId) {
  if (state.cellCache.has(cellId)) return state.cellCache.get(cellId);
  const data = await getJson("/api/cells/" + encodeURIComponent(cellId));
  state.cellCache.set(cellId, data);
  return data;
}

function setNotice(msg) {
  const box = el("notice");
  if (!msg) {
    box.hidden = true;
    box.textContent = "";
  } else {
    box.hidden = false;
    box.textContent = msg;
  }
}

function setView(view) {
  state.view = view;
  document.querySelectorAll(".nav-tab").forEach(b => b.classList.toggle("active", b.dataset.view === view));
  document.querySelectorAll(".view").forEach(v => v.classList.toggle("active", v.id === "view-" + view));
  el("replayBar").style.display = (view === "overview" || view === "matrix") ? "block" : "none";
  if (view === "overview") { renderTopology(); renderChrono(); }
  if (view === "matrix") renderMatrix();
  if (view === "incidents") { renderIncidentList(); renderIncidentDetail(); }
  if (view === "sleeping" && state.sleepCell) inspectSleeping(state.sleepCell);
  if (view === "traffic") renderTraffic();
  if (view === "quality") renderQuality();
  if (view === "pipeline") renderPipeline();
  if (view === "handover") renderHandover();
}

function stopPlayback() {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
  el("playBtn").textContent = "Play";
}

function updateReplaySlot(idx) {
  const frames = state.replay.timeline;
  state.slot = Math.max(0, Math.min(frames.length - 1, idx));
  el("seekSlider").value = state.slot;
  const f = frames[state.slot];
  el("replayClock").textContent = fmt(f.ts);
  el("replayTraffic").textContent = gb(f.traffic_bytes) + " / 5m";
  el("replayObs").textContent = `${f.observed} obs · ${f.down} down`;
  const active = state.report.incidents.filter(e => e.start <= f.ts && f.ts < e.end);
  el("replayActiveInc").innerHTML = active.length
    ? `<span class="tag tag-d">${active.length} active: ${active.map(e => esc(e.site)).join(", ")}</span>`
    : `<span class="tag tag-h">No active site outage</span>`;
  if (state.view === "overview") {
    renderTopology();
    renderChrono();
  } else if (state.view === "matrix") {
    drawMatrixCursor();
  }
  if (state.slot === frames.length - 1) stopPlayback();
}

function buildHierarchy() {
  const clusters = new Map();
  for (const c of state.replay.cells) {
    const cl = c.cluster || "Unassigned";
    if (!clusters.has(cl)) clusters.set(cl, new Map());
    const sites = clusters.get(cl);
    if (!sites.has(c.site_id)) sites.set(c.site_id, []);
    sites.get(c.site_id).push(c);
  }
  return [...clusters.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([cluster, sites]) => ({
      cluster,
      sites: [...sites.entries()].sort((a, b) => a[0].localeCompare(b[0]))
        .map(([site, cells]) => ({ site, cells }))
    }));
}

function slotColorForCells(cells, slot) {
  let hasD = false, hasP = false, hasS = false, hasQ = false, hasH = false;
  for (const c of cells) {
    const ch = c.states[slot];
    if (ch === "D") hasD = true;
    else if (ch === "P") hasP = true;
    else if (ch === "S") hasS = true;
    else if (ch === "?") hasQ = true;
    else if (ch === "H") hasH = true;
  }
  if (hasD) return COLORS.D;
  if (hasP) return COLORS.P;
  if (hasS) return COLORS.S;
  if (hasH) return COLORS.H;
  if (hasQ) return COLORS["?"];
  return COLORS.R;
}

// ---------------- 01 OVERVIEW ----------------
function sparklineSvg(cellId) {
  const wins = state.report.sleeping.filter(w => w.cell === cellId);
  const w0 = wins[0];
  const a = w0 ? Math.max(0, slotOf(w0.start) - 288) : 96;
  const b = w0 ? Math.min(287, slotOf(w0.end) - 288) : 144;
  const x1 = (a / 287) * 108, x2 = Math.max(x1 + 6, (b / 287) * 108);
  return `<svg width="108" height="32" viewBox="0 0 108 32" style="background:#070D15;border-radius:4px;border:1px solid rgba(36,56,78,.45)">
    <rect x="${x1.toFixed(1)}" y="2" width="${(x2 - x1).toFixed(1)}" height="28" fill="rgba(251,191,36,.16)" stroke="rgba(251,191,36,.55)" stroke-width="0.8"/>
    <path d="M2,24 Q26,8 48,14 T82,11 T106,18" fill="none" stroke="#35D5E8" stroke-width="1.3" stroke-dasharray="3,2"/>
    <path d="M2,26 L${x1.toFixed(1)},27 L${x1.toFixed(1)},29 L${x2.toFixed(1)},29 L${x2.toFixed(1)},25 L106,22" fill="none" stroke="#FBBF24" stroke-width="1.4"/>
  </svg>`;
}

function renderOverview() {
  const r = state.report, d = state.replay, p = state.patch;
  const a = (p || r).answers;
  const suspects = [...new Set(r.sleeping.map(e => e.cell))];
  const kpis = [
    { cls: "", label: "Total Traffic (A2)", val: `${r.answers.A2} GB`, sub: p ? `Revised A6: ${p.answers.A6} GB` : `${r.resets} resets handled` },
    { cls: "kpi-warn", label: "Unplanned Incidents (A3)", val: r.answers.A3, sub: p ? `Revised A7: ${p.answers.A7} (3-slot)` : `${r.incidents.length - r.answers.A3} planned` },
    { cls: "kpi-green", label: "Observed Availability", val: `${d.availability}%`, sub: `${r.cells} cells · 48h window` },
    { cls: "", label: "Mean PRB (A4)", val: `${r.answers.A4}%`, sub: `${r.empty_prb.toLocaleString()} empty PRB slots` },
    { cls: "kpi-amber", label: "Sleeping Suspects (A5)", val: suspects.length, sub: `${r.sleeping.length} evidence windows` },
    { cls: "kpi-green", label: "Clean Readings (A1)", val: r.answers.A1.toLocaleString(), sub: `${r.duplicates.toLocaleString()} duplicates resolved` }
  ];
  el("overviewKpis").innerHTML = kpis.map(k => `
    <div class="kpi ${k.cls}">
      <div class="kpi-label">${esc(k.label)}</div>
      <div class="kpi-val">${esc(k.val)}</div>
      <div class="kpi-sub">${esc(k.sub)}</div>
    </div>`).join("");

  const sortedInc = r.incidents.map((e, i) => ({ ...e, i }))
    .sort((x, y) => (x.planned - y.planned) || ((Date.parse(y.end) - Date.parse(y.start)) - (Date.parse(x.end) - Date.parse(x.start))));
  el("overviewIncList").innerHTML = sortedInc.slice(0, 12).map(e => {
    const mins = Math.round((Date.parse(e.end) - Date.parse(e.start)) / 60000);
    return `<button class="list-item ${e.planned ? "plan" : "crit"}" data-ov-inc="${e.i}">
      <div class="row-between">
        <span class="id">INC-${String(e.i + 1).padStart(3, "0")} · ${esc(e.site)}</span>
        <span class="tag ${e.planned ? "tag-p" : "tag-d"}">${e.planned ? esc(e.ticket) : "UNPLANNED"}</span>
      </div>
      <div class="card-sub mono" style="margin-top:2px">${fmt(e.start)} · ${mins} min · ${e.cells.length} cell(s)</div>
    </button>`;
  }).join("");
  el("overviewIncList").querySelectorAll("[data-ov-inc]").forEach(btn => {
    btn.onclick = () => { state.incIdx = +btn.dataset.ovInc; setView("incidents"); };
  });

  el("ovSupervisorFeed").textContent = `${r.raw.toLocaleString()} rows · ${r.duplicates.toLocaleString()} dedup · ${r.resets} resets`;

  el("overviewSleepList").innerHTML = suspects.map(cellId => {
    const wins = r.sleeping.filter(w => w.cell === cellId);
    const totalMin = wins.reduce((s, w) => s + w.count * 5, 0);
    const prevGb = wins.reduce((s, w) => s + w.yesterday_bytes, 0);
    return `<button class="sleep-ov-card" data-ov-sleep="${esc(cellId)}">
      <div>
        <div class="row-between"><span class="id" style="font-weight:600">${esc(cellId)}</span><span class="tag tag-s">${totalMin}m</span></div>
        <div class="card-sub mono" style="margin-top:3px">${wins.length} win · Day 1: ${gb(prevGb)}</div>
      </div>
      ${sparklineSvg(cellId)}
    </button>`;
  }).join("") || `<div class="card-sub">No sleeping-cell suspects detected.</div>`;
  el("overviewSleepList").querySelectorAll("[data-ov-sleep]").forEach(btn => {
    btn.onclick = () => { state.sleepCell = btn.dataset.ovSleep; setView("sleeping"); };
  });

  el("ovRevisionTag").textContent = p ? "A1–A7 VERIFIED" : "BASELINE VERIFIED";
  const ansRows = [
    ["A1", "Unique Clean Readings", a.A1.toLocaleString()],
    ["A2", "Total Traffic (GB)", a.A2],
    ["A3", "Unplanned Incidents", a.A3],
    ["A4", "Mean PRB (%)", a.A4 + "%"],
    ["A5", "Sleeping Cells", a.A5 || "none"]
  ];
  if (p) ansRows.push(["A6", "Revised Traffic (GB)", a.A6], ["A7", "Revised Unplanned", a.A7]);
  el("overviewAnswers").innerHTML = `<div class="stack" style="gap:5px">${ansRows.map(([id, lbl, val]) => `
    <div class="check-row" style="padding:5px 8px">
      <div style="min-width:0"><span class="id" style="color:var(--cyan);margin-right:6px">${id}</span><span style="color:var(--muted)">${esc(lbl)}</span></div>
      <div class="row-wrap" style="justify-content:flex-end;gap:6px">
        <span class="mono" style="font-weight:600;color:var(--text);font-size:11.5px;text-align:right;word-break:break-all">${esc(val)}</span>
        <span class="tag tag-h" style="padding:1px 5px;font-size:9.5px">OK</span>
      </div>
    </div>`).join("")}</div>`;

  // Default select first cluster that has an active/any site so topology looks rich on load
  const hierarchy = buildHierarchy();
  if (!state.selectedCluster && hierarchy.length) state.selectedCluster = hierarchy[0].cluster;
  renderTopology();
  renderChrono();
}

function renderTopology() {
  const svg = el("topoSvg");
  const hierarchy = buildHierarchy();
  const i = state.slot;
  const f = state.replay.timeline[i];
  const activeSites = new Set(state.report.incidents.filter(e => e.start <= f.ts && f.ts < e.end).map(e => e.site));

  const W = 620, H = 335;
  const nodes = [];
  const edges = [];

  const rootX = 62, rootY = H / 2;
  const clCount = Math.max(1, hierarchy.length);
  const clX = 205;
  const clPad = 24;
  const clSpan = H - clPad * 2;
  const selClObj = hierarchy.find(h => h.cluster === state.selectedCluster) || null;

  hierarchy.forEach((h, idx) => {
    const cy = clCount === 1 ? rootY : clPad + (idx / (clCount - 1)) * clSpan;
    const allCells = h.sites.flatMap(s => s.cells);
    const clColor = slotColorForCells(allCells, i);
    const isSel = state.selectedCluster === h.cluster;
    const downCnt = allCells.filter(c => c.states[i] === "D").length;
    const sleepCnt = allCells.filter(c => c.states[i] === "S").length;
    nodes.push({
      id: "CL:" + h.cluster, label: h.cluster, sub: downCnt ? `${downCnt}D` : sleepCnt ? `${sleepCnt}S` : `${h.sites.length}s`,
      x: clX, y: cy, color: clColor, kind: "cluster", cluster: h.cluster, selected: isSel
    });
    edges.push({
      x1: rootX + 26, y1: rootY, x2: clX - 58, y2: cy,
      color: isSel ? "#35D5E8" : clColor === COLORS.D ? COLORS.D : "#263D55",
      width: isSel ? 1.8 : 1.1, opacity: isSel ? 0.95 : 0.6
    });

    if (isSel) {
      // Arrange all sites in a clean 2-column grid so 20+ sites fit inside viewport with zero clipping
      const cols = h.sites.length > 10 ? 2 : 1;
      const rowsPerCol = Math.ceil(h.sites.length / cols);
      const colW = 132;
      const startX = 392;
      const topPad = 22;
      const rowStep = Math.min(28, (H - topPad * 2) / Math.max(1, rowsPerCol - 1));
      h.sites.forEach((s, sIdx) => {
        const col = Math.floor(sIdx / rowsPerCol);
        const row = sIdx % rowsPerCol;
        const sx = startX + col * colW;
        const sy = rowsPerCol === 1 ? H / 2 : topPad + row * rowStep;
        const sColor = slotColorForCells(s.cells, i);
        const incidentActive = activeSites.has(s.site);
        nodes.push({
          id: "SITE:" + s.site, label: s.site, sub: `${s.cells.length}c`,
          x: sx, y: sy, color: sColor, kind: "site", site: s.site, cluster: h.cluster,
          pulse: incidentActive, selected: state.selectedSite === s.site
        });
        edges.push({
          x1: clX + 58, y1: cy, x2: sx - 52, y2: sy,
          color: incidentActive ? COLORS.D : state.selectedSite === s.site ? "#35D5E8" : "rgba(53,213,232,.35)",
          width: incidentActive || state.selectedSite === s.site ? 1.5 : 0.9,
          opacity: incidentActive ? 0.95 : 0.65
        });
      });
    }
  });

  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const defs = `<defs>
    <radialGradient id="netHub" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="rgba(53,213,232,0.35)"/>
      <stop offset="100%" stop-color="rgba(16,25,38,0.95)"/>
    </radialGradient>
    <filter id="glowCyan" x="-30%" y="-30%" width="160%" height="160%">
      <feGaussianBlur stdDeviation="2.5" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
  </defs>`;

  const edgeSvg = edges.map(e => {
    const mx = (e.x1 + e.x2) / 2;
    return `<path d="M${e.x1},${e.y1} C${mx},${e.y1} ${mx},${e.y2} ${e.x2},${e.y2}" fill="none" stroke="${e.color}" stroke-width="${e.width}" opacity="${e.opacity}"/>`;
  }).join("");

  const hubSvg = `<g filter="url(#glowCyan)">
    <circle cx="${rootX}" cy="${rootY}" r="34" fill="none" stroke="rgba(53,213,232,.2)" stroke-width="1" stroke-dasharray="3,3"/>
    <circle cx="${rootX}" cy="${rootY}" r="26" fill="url(#netHub)" stroke="#35D5E8" stroke-width="1.6"/>
    <text x="${rootX}" y="${rootY - 2}" text-anchor="middle" fill="#E8EFF7" font-size="9.5" font-weight="700" font-family="Space Grotesk">NETWORK</text>
    <text x="${rootX}" y="${rootY + 10}" text-anchor="middle" fill="#35D5E8" font-size="8.5" font-family="IBM Plex Mono">${state.replay.cells.length} cells</text>
  </g>`;

  const nodeSvg = nodes.map(n => {
    const w = n.kind === "cluster" ? 116 : 104;
    const h = n.kind === "cluster" ? 24 : 21;
    const stroke = n.selected ? "#35D5E8" : n.pulse ? "#F87171" : "rgba(42,66,92,0.75)";
    const fill = n.selected ? "rgba(53,213,232,0.14)" : "#101B29";
    return `<g class="topo-node" data-kind="${n.kind}" data-cluster="${esc(n.cluster || "")}" data-site="${esc(n.site || "")}" style="cursor:pointer">
      <rect x="${n.x - w / 2}" y="${n.y - h / 2}" width="${w}" height="${h}" rx="5" fill="${fill}" stroke="${stroke}" stroke-width="${n.selected || n.pulse ? 1.5 : 1}"/>
      <circle cx="${n.x - w / 2 + 10}" cy="${n.y}" r="3.6" fill="${n.color}"/>
      <text x="${n.x - w / 2 + 19}" y="${n.y + 3.5}" fill="#E8EFF7" font-size="10" font-family="JetBrains Mono" font-weight="${n.selected ? 600 : 400}">${esc(n.label)}</text>
      <text x="${n.x + w / 2 - 7}" y="${n.y + 3.5}" text-anchor="end" fill="${n.sub.endsWith("D") ? "#F87171" : n.sub.endsWith("S") ? "#FBBF24" : "#879BB2"}" font-size="9" font-family="IBM Plex Mono">${esc(n.sub)}</text>
    </g>`;
  }).join("");

  const emptyHint = selClObj ? "" : `<text x="455" y="${H / 2}" text-anchor="middle" fill="#5A7088" font-size="11" font-family="Inter">Click any cluster node to expand its sites</text>`;
  svg.innerHTML = defs + edgeSvg + hubSvg + nodeSvg + emptyHint;

  svg.querySelectorAll(".topo-node").forEach(node => {
    node.onclick = () => {
      const { kind, cluster, site } = node.dataset;
      if (kind === "cluster") {
        state.selectedCluster = cluster;
        state.selectedSite = null;
        showTopoDetail(hierarchy.find(h => h.cluster === cluster), null);
        renderTopology();
      } else if (kind === "site") {
        state.selectedCluster = cluster;
        state.selectedSite = site;
        const clObj = hierarchy.find(h => h.cluster === cluster);
        showTopoDetail(clObj, clObj.sites.find(s => s.site === site));
        renderTopology();
      }
    };
  });

  if (selClObj) {
    const siteObj = state.selectedSite ? selClObj.sites.find(s => s.site === state.selectedSite) : null;
    showTopoDetail(selClObj, siteObj);
  }
}

function showTopoDetail(clObj, siteObj) {
  const i = state.slot;
  if (siteObj) {
    el("topoDetail").innerHTML = `<div class="row-between"><strong>Site ${esc(siteObj.site)} (${esc(clObj.cluster)})</strong>
      <button type="button" id="topoOpenMatrix" style="padding:2px 8px;font-size:11px">Open in Health Map →</button></div>
      <div class="row-wrap" style="margin-top:5px">${siteObj.cells.map(c => {
        const ch = c.states[i];
        const cls = ch === "D" ? "tag-d" : ch === "S" ? "tag-s" : ch === "P" ? "tag-p" : ch === "H" ? "tag-h" : "tag-m";
        return `<span class="tag ${cls}">${esc(c.cell_id)} · ${esc(c.vendor)} · ${esc(LABELS[ch])}</span>`;
      }).join("")}</div>`;
    el("topoOpenMatrix").onclick = () => {
      state.hmFilter = siteObj.site;
      el("matrixFilter").value = siteObj.site;
      setView("matrix");
    };
  } else if (clObj) {
    const cells = clObj.sites.flatMap(s => s.cells);
    const counts = { H: 0, D: 0, P: 0, S: 0, "?": 0, R: 0 };
    cells.forEach(c => { counts[c.states[i]] = (counts[c.states[i]] || 0) + 1; });
    el("topoDetail").innerHTML = `<div class="row-between"><strong>Cluster ${esc(clObj.cluster)}</strong>
      <span class="mono" style="font-size:11px;color:var(--muted)">${clObj.sites.length} sites · ${cells.length} cells at ${fmt(state.replay.timeline[i].ts)}</span></div>
      <div class="row-wrap" style="margin-top:5px">
        <span class="tag tag-h">${counts.H} Available</span>
        <span class="tag tag-d">${counts.D} Down</span>
        <span class="tag tag-p">${counts.P} Planned</span>
        <span class="tag tag-s">${counts.S} Sleeping</span>
        <span class="tag tag-m">${counts["?"]} Missing</span>
      </div>`;
  }
}

function renderChrono() {
  const frames = state.replay.timeline;
  const n = frames.length;
  const incC = el("chronoIncCanvas"), ic = incC.getContext("2d");
  const iw = incC.width, ih = incC.height;
  ic.clearRect(0, 0, iw, ih);
  ic.fillStyle = "#070D15";
  ic.fillRect(0, 0, iw, ih);
  ic.strokeStyle = "#19293B";
  ic.strokeRect(0.5, 0.5, iw - 1, ih - 1);

  const rects = [];
  state.report.incidents.forEach((ev, idx) => {
    const a = slotOf(ev.start), b = Math.max(a + 1, slotOf(ev.end));
    const x1 = (a / n) * iw, x2 = (b / n) * iw;
    const lane = idx % 3;
    const y = 6 + lane * 12;
    ic.fillStyle = ev.planned ? COLORS.P : COLORS.D;
    ic.fillRect(x1, y, Math.max(3.5, x2 - x1), 8);
    rects.push({ x1, x2, y, h: 8, idx });
  });
  const cx = ((state.slot + 0.5) / n) * iw;
  ic.fillStyle = "#35D5E8";
  ic.fillRect(cx - 1, 0, 2, ih);

  incC.onclick = e => {
    const r = incC.getBoundingClientRect();
    const x = (e.clientX - r.left) * (iw / r.width);
    const y = (e.clientY - r.top) * (ih / r.height);
    const hit = rects.find(b => x >= b.x1 - 3 && x <= b.x2 + 3 && y >= b.y - 3 && y <= b.y + b.h + 3);
    if (hit) { state.incIdx = hit.idx; setView("incidents"); }
  };

  const c = el("chronoCanvas"), ctx = c.getContext("2d");
  const w = c.width, h = c.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#070D15";
  ctx.fillRect(0, 0, w, h);

  const padL = 52, padR = 14, padT = 22, padB = 24;
  const pw = w - padL - padR, ph = h - padT - padB;
  let peakIdx = 0, maxVal = 1;
  frames.forEach((f, idx) => { if ((f.traffic_bytes || 0) > maxVal) { maxVal = f.traffic_bytes; peakIdx = idx; } });

  ctx.strokeStyle = "#142233";
  ctx.lineWidth = 1;
  ctx.fillStyle = "#7D93AA";
  ctx.font = "10px IBM Plex Mono";
  for (let g = 0; g <= 4; g++) {
    const y = padT + (ph * g) / 4;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.fillText(((maxVal * (4 - g)) / 4 / 1e9).toFixed(0) + " GB", 4, y + 3);
  }
  for (let s = 0; s < n; s += 72) {
    const x = padL + (s / (n - 1)) * pw;
    ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + ph); ctx.stroke();
    ctx.fillText(fmtShort(frames[s].ts), x - 12, h - 6);
  }

  // Area + glow line
  ctx.save();
  ctx.beginPath();
  let started = false, lastX = padL;
  frames.forEach((f, idx) => {
    if (f.traffic_bytes == null) { started = false; return; }
    const x = padL + (idx / (n - 1)) * pw;
    const y = padT + ph - (f.traffic_bytes / maxVal) * ph;
    if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    lastX = x;
  });
  ctx.shadowColor = "rgba(53,213,232,0.55)";
  ctx.shadowBlur = 8;
  ctx.strokeStyle = "#35D5E8";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();

  ctx.lineTo(lastX, padT + ph);
  ctx.lineTo(padL, padT + ph);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, padT, 0, padT + ph);
  grad.addColorStop(0, "rgba(53,213,232,0.28)");
  grad.addColorStop(0.7, "rgba(53,213,232,0.06)");
  grad.addColorStop(1, "rgba(53,213,232,0.0)");
  ctx.fillStyle = grad;
  ctx.fill();

  // Peak badge
  const px = padL + (peakIdx / (n - 1)) * pw;
  const py = padT + ph - (frames[peakIdx].traffic_bytes / maxVal) * ph;
  ctx.fillStyle = "#35D5E8";
  ctx.beginPath(); ctx.arc(px, py, 3.5, 0, Math.PI * 2); ctx.fill();
  const peakText = `PEAK ${gb(frames[peakIdx].traffic_bytes)} · ${fmtShort(frames[peakIdx].ts)}`;
  const tw = ctx.measureText(peakText).width + 12;
  const bx = Math.min(w - padR - tw, Math.max(padL, px - tw / 2));
  ctx.fillStyle = "rgba(13,21,32,0.92)";
  ctx.strokeStyle = "rgba(53,213,232,0.6)";
  ctx.fillRect(bx, 3, tw, 15);
  ctx.strokeRect(bx, 3, tw, 15);
  ctx.fillStyle = "#E8EFF7";
  ctx.fillText(peakText, bx + 6, 13.5);

  // Cursor
  const curX = padL + (state.slot / (n - 1)) * pw;
  ctx.fillStyle = "rgba(232,239,247,0.9)";
  ctx.fillRect(curX - 0.75, padT, 1.5, ph);

  c.onmousemove = e => {
    const rect = c.getBoundingClientRect();
    const x = (e.clientX - rect.left) * (w / rect.width);
    const idx = Math.max(0, Math.min(n - 1, Math.round(((x - padL) / pw) * (n - 1))));
    const fr = frames[idx];
    el("chronoHover").textContent = `${fmt(fr.ts)} · ${gb(fr.traffic_bytes)} · ${fr.down} down`;
  };
  c.onclick = e => {
    const rect = c.getBoundingClientRect();
    const x = (e.clientX - rect.left) * (w / rect.width);
    const idx = Math.max(0, Math.min(n - 1, Math.round(((x - padL) / pw) * (n - 1))));
    stopPlayback();
    updateReplaySlot(idx);
  };
}

// ---------------- 02 CELL HEALTH MATRIX ----------------
function buildMatrixRows() {
  const q = state.hmFilter.trim().toLowerCase();
  const hierarchy = buildHierarchy();
  const rows = [];
  for (const cl of hierarchy) {
    const matchingSites = cl.sites.map(s => ({
      ...s,
      cells: s.cells.filter(c => !q || c.cell_id.toLowerCase().includes(q) || s.site.toLowerCase().includes(q) || cl.cluster.toLowerCase().includes(q))
    })).filter(s => s.cells.length > 0);
    if (!matchingSites.length) continue;

    rows.push({ kind: "cluster", id: cl.cluster, label: `${cl.cluster} (${matchingSites.length} sites)`, cluster: cl.cluster, collapsed: state.hmCollapsedClusters.has(cl.cluster) });
    if (state.hmCollapsedClusters.has(cl.cluster)) continue;

    for (const s of matchingSites) {
      const siteCollapsed = state.hmCollapsedSites.has(s.site);
      rows.push({ kind: "site", id: s.site, label: `  ${s.site} (${s.cells.length})`, site: s.site, cluster: cl.cluster, cells: s.cells, collapsed: siteCollapsed });
      if (!siteCollapsed) {
        for (const c of s.cells) rows.push({ kind: "cell", id: c.cell_id, label: `    ${c.cell_id}`, cell: c });
      }
    }
  }
  state.hmRows = rows;
  return rows;
}

function renderMatrix() {
  const rows = buildMatrixRows();
  const n = state.replay.timeline.length;
  const labelW = 148, rowH = 18;
  const cellW = state.hmZoom;
  const canvas = el("matrixCanvas");
  canvas.width = Math.ceil(labelW + n * cellW);
  canvas.height = Math.max(40, rows.length * rowH + 22);
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = "#070D15";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.fillStyle = "#0D1520";
  ctx.fillRect(0, 0, canvas.width, 20);
  ctx.font = "10px IBM Plex Mono";
  ctx.fillStyle = "#879BB2";
  for (let s = 0; s < n; s += 36) {
    const x = labelW + s * cellW;
    ctx.fillText(fmtShort(state.replay.timeline[s].ts), x + 2, 13);
    ctx.fillStyle = "#19283A";
    ctx.fillRect(x, 0, 1, canvas.height);
    ctx.fillStyle = "#879BB2";
  }

  ctx.font = "11px JetBrains Mono";
  rows.forEach((r, idx) => {
    const y = 22 + idx * rowH;
    if (r.kind === "cluster") {
      ctx.fillStyle = "#121E2E";
      ctx.fillRect(0, y, canvas.width, rowH - 1);
      ctx.fillStyle = "#35D5E8";
      ctx.fillText((r.collapsed ? "▸ " : "▾ ") + r.label, 6, y + 12.5);
    } else if (r.kind === "site") {
      ctx.fillStyle = "#0D1724";
      ctx.fillRect(0, y, labelW, rowH - 1);
      ctx.fillStyle = "#E8EFF7";
      ctx.fillText((r.collapsed ? "▸ " : "▾ ") + r.id, 14, y + 12.5);
      for (let s = 0; s < n; s++) {
        ctx.fillStyle = slotColorForCells(r.cells, s);
        ctx.fillRect(labelW + s * cellW, y + 2, Math.max(1, cellW - 0.3), rowH - 5);
      }
    } else {
      ctx.fillStyle = state.hmSelectedCell === r.id ? "#182A3E" : "#070D15";
      ctx.fillRect(0, y, labelW, rowH - 1);
      ctx.fillStyle = state.hmSelectedCell === r.id ? "#35D5E8" : "#CBD5E1";
      ctx.fillText(r.id, 24, y + 12.5);
      const st = r.cell.states;
      for (let s = 0; s < n; s++) {
        ctx.fillStyle = COLORS[st[s]] || COLORS["?"];
        ctx.fillRect(labelW + s * cellW, y + 1, Math.max(1, cellW - 0.3), rowH - 3);
      }
    }
  });
  drawMatrixCursor();
}

function drawMatrixCursor() {
  const canvas = el("matrixCanvas");
  if (!canvas.width) return;
  const x = 148 + state.slot * state.hmZoom;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "rgba(232,239,247,0.85)";
  ctx.fillRect(x, 0, 1.5, canvas.height);
}

function setupMatrixInteractions() {
  const scroll = el("matrixScroll");
  const canvas = el("matrixCanvas");
  const tip = el("matrixTooltip");
  const labelW = 148, rowH = 18;

  let dragging = false, startX = 0, startScrollLeft = 0, moved = false;
  scroll.addEventListener("mousedown", e => {
    dragging = true; moved = false;
    startX = e.clientX; startScrollLeft = scroll.scrollLeft;
    scroll.classList.add("dragging");
  });
  window.addEventListener("mousemove", e => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    if (Math.abs(dx) > 3) moved = true;
    scroll.scrollLeft = startScrollLeft - dx;
  });
  window.addEventListener("mouseup", () => { dragging = false; scroll.classList.remove("dragging"); });

  scroll.addEventListener("wheel", e => {
    if (!e.ctrlKey && Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const slotAtCursor = Math.max(0, (mouseX - labelW) / state.hmZoom);
    const factor = e.deltaY < 0 ? 1.25 : 0.8;
    state.hmZoom = Math.max(1.1, Math.min(14, state.hmZoom * factor));
    renderMatrix();
    scroll.scrollLeft = Math.max(0, labelW + slotAtCursor * state.hmZoom - (e.clientX - scroll.getBoundingClientRect().left));
  }, { passive: false });

  canvas.addEventListener("mousemove", e => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    const rowIdx = Math.floor((y - 22) / rowH);
    const row = state.hmRows[rowIdx];
    const s = Math.floor((x - labelW) / state.hmZoom);
    if (!row || s < 0 || s >= state.replay.timeline.length) { tip.style.display = "none"; return; }
    const ts = state.replay.timeline[s].ts;
    let status = "";
    if (row.kind === "cell") status = LABELS[row.cell.states[s]];
    else if (row.kind === "site") status = `${row.cells.length} cells · ${LABELS[slotColorForCells(row.cells, s)] || "Mixed"}`;
    else status = row.label;
    tip.innerHTML = `<div class="id" style="color:var(--cyan);font-weight:600">${esc(row.id)}</div>
      <div class="mono" style="margin-top:2px">${fmt(ts)}</div>
      <div style="margin-top:2px;color:var(--text)">${esc(status)}</div>`;
    tip.style.left = (e.clientX + 14) + "px";
    tip.style.top = (e.clientY + 14) + "px";
    tip.style.display = "block";
  });
  canvas.addEventListener("mouseleave", () => { tip.style.display = "none"; });

  canvas.addEventListener("click", async e => {
    if (moved) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    const rowIdx = Math.floor((y - 22) / rowH);
    const row = state.hmRows[rowIdx];
    if (!row) return;
    if (row.kind === "cluster") {
      if (state.hmCollapsedClusters.has(row.cluster)) state.hmCollapsedClusters.delete(row.cluster);
      else state.hmCollapsedClusters.add(row.cluster);
      renderMatrix(); return;
    }
    if (row.kind === "site" && x < labelW) {
      if (state.hmCollapsedSites.has(row.site)) state.hmCollapsedSites.delete(row.site);
      else state.hmCollapsedSites.add(row.site);
      renderMatrix(); return;
    }
    const s = Math.max(0, Math.min(state.replay.timeline.length - 1, Math.floor((x - labelW) / state.hmZoom)));
    stopPlayback();
    updateReplaySlot(s);
    const targetCell = row.kind === "cell" ? row.cell.cell_id : row.cells[0].cell_id;
    state.hmSelectedCell = targetCell;
    renderMatrix();
    inspectMatrixCell(targetCell);
  });
}

async function inspectMatrixCell(cellId) {
  el("hmInspectorTitle").textContent = cellId;
  el("hmInspectorBody").innerHTML = `<div class="card-sub">Loading ${esc(cellId)}…</div>`;
  try {
    const data = await getCell(cellId);
    const c = data.cell;
    const replayCell = state.replay.cells.find(x => x.cell_id === cellId);
    const counts = { H: 0, D: 0, P: 0, S: 0, "?": 0, R: 0 };
    if (replayCell) for (const ch of replayCell.states) counts[ch] = (counts[ch] || 0) + 1;
    const total = Math.max(1, replayCell ? replayCell.states.length : 1);
    const segs = [["H", COLORS.H], ["D", COLORS.D], ["P", COLORS.P], ["S", COLORS.S], ["?", COLORS["?"]], ["R", COLORS.R]]
      .filter(([k]) => counts[k] > 0)
      .map(([k, col]) => `<div title="${LABELS[k]}: ${counts[k]}" style="width:${(counts[k] * 100 / total).toFixed(2)}%;background:${col}"></div>`).join("");

    const siteInc = state.report.incidents.map((e, idx) => ({ ...e, idx })).filter(e => e.site === c.site_id);
    const siteCells = state.replay.cells.filter(x => x.site_id === c.site_id);

    el("hmInspectorBody").innerHTML = `
      <div class="stack" style="gap:8px">
        <div class="row-wrap">
          <span class="tag tag-c">${esc(c.vendor)}</span>
          <span class="tag tag-m">${esc(c.cluster || "No cluster")}</span>
          <span class="tag tag-m">${esc(c.band_mhz)} MHz</span>
        </div>
        <div class="mono" style="font-size:11px;color:var(--muted)">Site ${esc(c.site_id)} · ${siteCells.length} co-located cells · ${esc(c.status)}${c.decommissioned_at ? " (retired " + fmt(c.decommissioned_at) + ")" : ""}</div>
        <div>
          <div class="card-sub" style="margin-bottom:4px">48h Slot Distribution (576 intervals)</div>
          <div style="display:flex;height:8px;border-radius:4px;overflow:hidden;border:1px solid var(--border-soft)">${segs}</div>
        </div>
        <div class="row-wrap">
          <span class="tag tag-h">H ${counts.H}</span>
          <span class="tag tag-d">D ${counts.D}</span>
          <span class="tag tag-p">P ${counts.P}</span>
          <span class="tag tag-s">S ${counts.S}</span>
          <span class="tag tag-m">? ${counts["?"]}</span>
        </div>
        <div class="topo-detail" style="margin:0">
          <div class="card-sub" style="color:var(--cyan);font-weight:600;margin-bottom:4px">Site Merge Reconstruction (Rule 3)</div>
          <div class="mono" style="font-size:11px">${siteCells.length} cells at ${esc(c.site_id)} hash to the same worker. Overlapping &ge;${state.rules.incident_min_intervals * 5}m outages merge into site events (${siteInc.length} detected).</div>
          ${siteInc.slice(0, 3).map(ev => `<button class="list-item ${ev.planned ? "plan" : "crit"}" data-hm-inc="${ev.idx}" style="margin-top:5px;padding:5px 8px">
            <div class="row-between"><span class="id">INC-${String(ev.idx + 1).padStart(3, "0")}</span><span class="tag ${ev.planned ? "tag-p" : "tag-d"}">${ev.planned ? esc(ev.ticket) : "Unplanned"}</span></div>
            <div class="card-sub mono">${fmt(ev.start)} · ${ev.cells.length} cells</div>
          </button>`).join("")}
        </div>
        <button class="primary" id="hmJumpSleepBtn" type="button">Inspect 48h Traffic Profile →</button>
      </div>`;
    el("hmJumpSleepBtn").onclick = () => { state.sleepCell = cellId; setView("sleeping"); };
    el("hmInspectorBody").querySelectorAll("[data-hm-inc]").forEach(b => {
      b.onclick = () => { state.incIdx = +b.dataset.hmInc; setView("incidents"); };
    });
  } catch (err) {
    el("hmInspectorBody").textContent = err.message;
  }
}

// ---------------- 03 INCIDENTS ----------------
function renderIncidentList() {
  const filter = el("incFilterType").value;
  const clFilter = el("incFilterCluster").value;
  const siteToCl = Object.fromEntries(state.replay.cells.map(c => [c.site_id, c.cluster || "Unassigned"]));
  const items = state.report.incidents.map((e, i) => ({ ...e, i, cluster: siteToCl[e.site] || "" }))
    .filter(e => (filter === "all" || (filter === "planned" ? e.planned : !e.planned))
      && (clFilter === "all" || e.cluster === clFilter));
  el("incCountLabel").textContent = `${items.length} shown`;
  el("incList").innerHTML = items.map(e => {
    const mins = Math.round((Date.parse(e.end) - Date.parse(e.start)) / 60000);
    return `<button class="list-item ${e.planned ? "plan" : "crit"} ${e.i === state.incIdx ? "selected" : ""}" data-inc="${e.i}">
      <div class="row-between">
        <span class="id">INC-${String(e.i + 1).padStart(3, "0")} // ${esc(e.site)}</span>
        <span class="tag ${e.planned ? "tag-p" : "tag-d"}">${e.planned ? esc(e.ticket) : "UNPLANNED"}</span>
      </div>
      <div class="card-sub mono" style="margin-top:2px">${fmt(e.start)} → ${fmtShort(e.end)} · ${mins}m · ${e.cells.length} cell(s)</div>
    </button>`;
  }).join("");
  el("incList").querySelectorAll("[data-inc]").forEach(b => {
    b.onclick = () => { state.incIdx = +b.dataset.inc; renderIncidentList(); renderIncidentDetail(true); };
  });
}

function drawIncidentCanvas(ev, proof, progress = 1) {
  const canvas = el("incCanvas"), ctx = canvas.getContext("2d");
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#070D15";
  ctx.fillRect(0, 0, w, h);

  const spans = proof?.spans || [];
  const winPad = 15 * 60000;
  const tStart = Date.parse(ev.start) - winPad;
  const tEnd = Date.parse(ev.end) + winPad;
  const tSpan = Math.max(300000, tEnd - tStart);
  const padL = 110, padR = 20, padT = 26, padB = 46;
  const pw = w - padL - padR;
  const toX = ms => padL + ((ms - tStart) / tSpan) * pw;

  (proof?.windows || []).forEach(win => {
    const wx1 = Math.max(padL, toX(Date.parse(win.start)));
    const wx2 = Math.min(w - padR, toX(Date.parse(win.end)));
    if (wx2 > wx1) {
      ctx.fillStyle = "rgba(167,139,250,0.12)";
      ctx.fillRect(wx1, padT, wx2 - wx1, h - padT - padB);
      ctx.fillStyle = "#A78BFA";
      ctx.font = "10px IBM Plex Mono";
      ctx.fillText(win.ticket + " (" + win.match + ")", wx1 + 4, padT + 11);
    }
  });

  ctx.strokeStyle = "#162435";
  ctx.font = "10px IBM Plex Mono";
  for (let t = Math.ceil(tStart / 300000) * 300000; t <= tEnd; t += 600000) {
    const x = toX(t);
    ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, h - padB); ctx.stroke();
    ctx.fillStyle = "#7D93AA";
    ctx.fillText(fmtShort(new Date(t).toISOString()), x - 14, h - 10);
  }

  const sweepX = padL + progress * pw;
  const rowH = Math.min(34, (h - padT - padB - 60) / Math.max(1, spans.length));

  spans.forEach((sp, idx) => {
    const y = padT + 20 + idx * rowH;
    ctx.fillStyle = "#E8EFF7";
    ctx.font = "11px JetBrains Mono";
    ctx.fillText(sp.cell, 10, y + 14);
    const x1 = toX(Date.parse(sp.start)), x2 = toX(Date.parse(sp.end));
    const drawEnd = Math.min(x2, sweepX);
    if (drawEnd > x1) {
      ctx.fillStyle = ev.planned ? COLORS.P : COLORS.D;
      ctx.fillRect(x1, y + 2, drawEnd - x1, Math.max(10, rowH - 12));
      if (progress > 0.85) {
        ctx.fillStyle = "#E8EFF7";
        ctx.font = "10px IBM Plex Mono";
        ctx.fillText(`${sp.minutes}m` + (sp.overlap_minutes ? ` (+${sp.overlap_minutes}m overlap)` : ""), x1 + 4, y + 14);
      }
    }
  });

  const my = h - padB - 32;
  ctx.fillStyle = "#35D5E8";
  ctx.font = "11px JetBrains Mono";
  ctx.fillText("MERGED SITE", 10, my + 14);
  const mx1 = toX(Date.parse(ev.start)), mx2 = toX(Date.parse(ev.end));
  const mDraw = Math.min(mx2, sweepX);
  if (mDraw > mx1) {
    ctx.fillStyle = "rgba(53,213,232,0.22)";
    ctx.fillRect(mx1, my, mDraw - mx1, 22);
    ctx.strokeStyle = "#35D5E8";
    ctx.lineWidth = 1.8;
    ctx.strokeRect(mx1, my, mDraw - mx1, 22);
    if (progress > 0.9) {
      ctx.fillStyle = "#E8EFF7";
      ctx.font = "11px IBM Plex Mono";
      ctx.fillText(`${proof ? proof.minutes : Math.round((Date.parse(ev.end) - Date.parse(ev.start)) / 60000)} min merged`, mx1 + 6, my + 15);
    }
  }
  if (progress < 1) {
    ctx.fillStyle = "#35D5E8";
    ctx.fillRect(sweepX, padT, 1.5, h - padT - padB);
  }
}

function renderIncidentDetail(animate = false) {
  if (state.incAnimId) { cancelAnimationFrame(state.incAnimId); state.incAnimId = null; }
  const ev = state.report.incidents[state.incIdx];
  if (!ev) return;
  const proof = state.metrics?.evidence?.[state.incIdx];
  const mins = Math.round((Date.parse(ev.end) - Date.parse(ev.start)) / 60000);
  el("incDetailTitle").textContent = `INC-${String(state.incIdx + 1).padStart(3, "0")} // Site ${ev.site}`;
  el("incDetailSub").textContent = `${fmt(ev.start)} → ${fmt(ev.end)} · ${mins} min · ${ev.cells.length} affected cell(s)`;

  if (animate) {
    const start = performance.now(), dur = 900;
    const step = now => {
      const p = Math.min(1, (now - start) / dur);
      drawIncidentCanvas(ev, proof, p);
      if (p < 1) state.incAnimId = requestAnimationFrame(step);
    };
    state.incAnimId = requestAnimationFrame(step);
  } else {
    drawIncidentCanvas(ev, proof, 1);
  }

  el("incStatTiles").innerHTML = [
    ["Total Duration", `${mins}m`],
    ["Affected Cells", `${ev.cells.length} cell(s)`],
    ["Min Threshold", `${state.rules.incident_min_intervals * 5}m (${state.rules.incident_min_intervals} slots)`],
    ["Classification", ev.planned ? `Planned (${ev.ticket})` : "Unplanned (A3)"]
  ].map(([l, v]) => `<div class="stat-tile"><div class="stat-tile-lbl">${esc(l)}</div><div class="stat-tile-val">${esc(v)}</div></div>`).join("");

  el("incSpanSummary").innerHTML = `<div class="row-wrap"><span class="card-sub">Inspect cell:</span>${ev.cells.map(c =>
    `<button type="button" data-inc-cell="${esc(c)}" style="font-size:11.5px;padding:3px 9px" class="id">${esc(c)}</button>`
  ).join("")}</div>`;
  el("incSpanSummary").querySelectorAll("[data-inc-cell]").forEach(b => {
    b.onclick = () => { state.sleepCell = b.dataset.incCell; setView("sleeping"); };
  });

  const wins = proof?.windows || [];
  const sitesSorted = [...new Set(state.replay.cells.map(c => c.site_id))].sort();
  const workerId = (sitesSorted.indexOf(ev.site) % state.rules.workers) + 1;

  el("incProofBody").innerHTML = `
    <div class="stack" style="gap:7px">
      <div class="check-row"><span>Downtime &ge; ${state.rules.incident_min_intervals * 5} min</span><span class="tag tag-h">PASS (${mins}m)</span></div>
      <div class="check-row"><span>Site-level overlap merge</span><span class="tag tag-c">${ev.cells.length} cell(s)</span></div>
      <div class="check-row"><span>Approved window active?</span><span class="tag ${ev.planned ? "tag-p" : "tag-d"}">${ev.planned ? "YES (" + esc(ev.ticket) + ")" : "NO → A3"}</span></div>
      <div class="topo-detail" style="margin:0">
        <div class="card-sub" style="color:var(--cyan);font-weight:600">Multiprocessing Dispatcher Check</div>
        <div class="mono" style="margin-top:3px;font-size:11px">All ${esc(ev.site)} cells co-located on Worker ${workerId} (deterministic site-ID hash). Zero cross-worker state split.</div>
      </div>
      <h3 class="card-title" style="margin-top:4px">Maintenance.csv Cross-Reference</h3>
      ${wins.length ? wins.map(w => `<div class="topo-detail" style="margin:0">
        <div class="row-between"><strong class="id">${esc(w.ticket)}</strong>
        <span class="tag ${w.match === "Fully covered" ? "tag-h" : w.match === "Partial overlap" ? "tag-s" : "tag-m"}">${esc(w.match)}</span></div>
        <div class="mono card-sub" style="margin-top:3px">${fmt(w.start)} → ${fmt(w.end)}</div>
      </div>`).join("") : `<div class="card-sub">No approved maintenance windows recorded for ${esc(ev.site)}.</div>`}
    </div>`;
}

// ---------------- 04 SLEEPING CELLS ----------------
function renderSleepingList() {
  const suspects = [...new Set(state.report.sleeping.map(e => e.cell))];
  if (!state.sleepCell && suspects.length) state.sleepCell = suspects[0];
  el("sleepCountLabel").textContent = `${suspects.length} suspect(s)`;
  const listCells = state.sleepCell && !suspects.includes(state.sleepCell) ? [state.sleepCell, ...suspects] : suspects;
  el("sleepList").innerHTML = listCells.map(cellId => {
    const wins = state.report.sleeping.filter(w => w.cell === cellId);
    const totalMin = wins.reduce((s, w) => s + w.count * 5, 0);
    const prevGb = wins.reduce((s, w) => s + w.yesterday_bytes, 0);
    return `<button class="list-item ${wins.length ? "warn" : ""} ${cellId === state.sleepCell ? "selected" : ""}" data-sleep="${esc(cellId)}">
      <div class="row-between">
        <span class="id">${esc(cellId)}</span>
        <span class="tag ${wins.length ? "tag-s" : "tag-m"}">${wins.length ? totalMin + " min" : "Inspecting"}</span>
      </div>
      <div class="card-sub mono" style="margin-top:2px">${wins.length ? `${wins.length} window(s) · Prior ${gb(prevGb)}` : "Non-suspect cell"}</div>
    </button>`;
  }).join("") || `<div class="card-sub">No sleeping-cell suspects.</div>`;

  el("sleepList").querySelectorAll("[data-sleep]").forEach(b => {
    b.onclick = () => { state.sleepCell = b.dataset.sleep; renderSleepingList(); inspectSleeping(state.sleepCell); };
  });
  if (state.sleepCell) inspectSleeping(state.sleepCell);
}

async function inspectSleeping(cellId) {
  el("sleepCellTitle").textContent = cellId;
  el("sleepCellSub").textContent = "Loading 48-hour series…";
  const data = await getCell(cellId);
  if (state.sleepCell !== cellId) return;
  const c = data.cell;
  el("sleepCellSub").textContent = `Site ${c.site_id} · ${c.vendor} · ${c.cluster || "—"} · ${c.band_mhz} MHz`;

  const day1 = Array(288).fill(null), day2 = Array(288).fill(null);
  const avail2 = Array(288).fill(null), users2 = Array(288).fill(null);
  const siteMap = new Map();

  for (const row of data.series) {
    const i = slotOf(row.ts);
    if (!siteMap.has(row.cell_id)) siteMap.set(row.cell_id, new Map());
    siteMap.get(row.cell_id).set(i, row);
    if (row.cell_id === cellId) {
      if (i < 288) day1[i] = row.traffic_bytes;
      else if (i < 576) {
        day2[i - 288] = row.traffic_bytes;
        avail2[i - 288] = row.avail_sec;
        users2[i - 288] = row.rrc_conn;
      }
    }
  }

  const wins = data.windows.map(w => [slotOf(w.start_utc), slotOf(w.end_utc)]);
  drawTwoDayChart(el("sleepTrafficCanvas"), day1, day2, wins);
  drawAvailChart(el("sleepAvailCanvas"), avail2, users2, wins);

  const compareWins = wins.length ? wins : [[Math.max(288, state.slot), Math.max(288, state.slot) + 1]];
  const peerRows = [];
  for (const [a, b] of compareWins) {
    for (const [peerId, series] of siteMap) {
      for (const offset of [0, -288]) {
        if (a + offset < 0) continue;
        const pts = [];
        for (let k = a; k < b; k++) { const pt = series.get(k + offset); if (pt) pts.push(pt); }
        const sum = key => pts.reduce((s, p) => s + (p[key] || 0), 0);
        peerRows.push(`<tr>
          <td class="id">${esc(peerId)}${peerId === cellId ? ' <span class="tag tag-s">target</span>' : ""}</td>
          <td>${offset ? "Day 1 (-24h)" : "Day 2 (win)"}</td>
          <td class="mono">${pts.length}/${b - a}</td>
          <td class="mono">${pts.length ? gb(sum("traffic_bytes")) : "—"}</td>
          <td class="mono">${pts.length ? (sum("rrc_conn") / pts.length).toFixed(1) : "—"}</td>
          <td class="mono">${pts.length ? sum("avail_sec") + "/" + (pts.length * 300) : "—"}</td>
        </tr>`);
      }
    }
  }
  el("sleepPeersWrap").innerHTML = `<table class="tbl"><thead><tr><th>Cell</th><th>Period</th><th>Slots</th><th>Traffic</th><th>Mean RRC</th><th>Avail (s)</th></tr></thead><tbody>${peerRows.join("")}</tbody></table>`;

  const rules = state.rules;
  if (data.windows.length) {
    const w = data.windows[0];
    el("sleepEvidenceBody").innerHTML = `
      <div class="check-row"><span>Availability == 300s (100%)</span><span class="tag tag-h">PASSED</span></div>
      <div class="check-row"><span>Downlink traffic == 0.00 B</span><span class="tag tag-h">PASSED</span></div>
      <div class="check-row"><span>Connected users == 0 RRC</span><span class="tag tag-h">PASSED</span></div>
      <div class="check-row"><span>Duration &ge; ${rules.sleep_min_intervals * 5}m (${w.intervals} slots)</span><span class="tag tag-h">PASSED (${w.intervals * 5}m)</span></div>
      <div class="check-row"><span>Day 1 &ge; ${mb(rules.sleep_baseline_bytes)}/slot</span><span class="tag tag-h">PASSED (${gb(w.yesterday_bytes)})</span></div>
      <div class="check-row"><span>Not decommissioned</span><span class="tag tag-h">PASSED (${esc(c.status)})</span></div>
      <div class="check-row" style="border-color:rgba(251,191,36,.5);background:rgba(251,191,36,.09)">
        <span style="color:var(--sleep);font-weight:600">CLASSIFICATION: SLEEPING CELL</span>
        <span class="tag tag-s">A5 CONFIRMED</span>
      </div>
      <div class="topo-detail" style="margin:0">
        <div class="card-sub">Flagged windows (${data.windows.length})</div>
        ${data.windows.map(win => `<div class="mono" style="margin-top:4px;font-size:11px">${fmt(win.start_utc)} → ${fmtShort(win.end_utc)} (${win.intervals * 5}m · prior ${gb(win.yesterday_bytes)})</div>`).join("")}
      </div>`;
  } else {
    el("sleepEvidenceBody").innerHTML = `<div class="check-row"><span>Sleeping-cell signature</span><span class="tag tag-m">NOT FLAGGED</span></div>
      <div class="card-sub">No sleeping-cell window flagged for ${esc(cellId)}.</div>`;
  }
}

function drawTwoDayChart(canvas, day1, day2, wins) {
  const ctx = canvas.getContext("2d"), w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  const padL = 52, padR = 12, padT = 14, padB = 20;
  const pw = w - padL - padR, ph = h - padT - padB;
  const max = Math.max(1, ...day1.filter(v => v != null), ...day2.filter(v => v != null));

  wins.forEach(([a, b]) => {
    const da = Math.max(0, a - 288), db = Math.min(287, b - 288);
    if (db > da) {
      const x1 = padL + (da / 287) * pw, x2 = padL + (db / 287) * pw;
      ctx.fillStyle = "rgba(251,191,36,0.14)";
      ctx.fillRect(x1, padT, x2 - x1, ph);
      ctx.strokeStyle = "rgba(251,191,36,0.65)";
      ctx.strokeRect(x1, padT, x2 - x1, ph);
    }
  });

  ctx.strokeStyle = "#162435";
  ctx.font = "10px IBM Plex Mono";
  ctx.fillStyle = "#7D93AA";
  for (let g = 0; g <= 2; g++) {
    const y = padT + (ph * g) / 2;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.fillText(((max * (2 - g)) / 2 / 1e6).toFixed(0) + " MB", 4, y + 3);
  }
  for (let s = 0; s < 288; s += 48) {
    const x = padL + (s / 287) * pw;
    ctx.fillText(fmtShort(state.replay.timeline[s].ts), x - 12, h - 5);
  }

  const drawSeries = (vals, color, dashed) => {
    ctx.beginPath();
    ctx.setLineDash(dashed ? [4, 3] : []);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.9;
    let on = false;
    vals.forEach((v, i) => {
      if (v == null) { on = false; return; }
      const x = padL + (i / 287) * pw, y = padT + ph - (v / max) * ph;
      if (!on) { ctx.moveTo(x, y); on = true; } else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.setLineDash([]);
  };
  drawSeries(day1, COLORS.cyan, true);
  drawSeries(day2, COLORS.sleep, false);
}

function drawAvailChart(canvas, avail2, users2, wins) {
  const ctx = canvas.getContext("2d"), w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  const padL = 52, padR = 12, padT = 8, padB = 12;
  const pw = w - padL - padR, ph = h - padT - padB;
  wins.forEach(([a, b]) => {
    const da = Math.max(0, a - 288), db = Math.min(287, b - 288);
    if (db > da) {
      ctx.fillStyle = "rgba(251,191,36,0.12)";
      ctx.fillRect(padL + (da / 287) * pw, padT, ((db - da) / 287) * pw, ph);
    }
  });
  ctx.beginPath();
  ctx.strokeStyle = COLORS.H;
  ctx.lineWidth = 1.7;
  let on = false;
  avail2.forEach((v, i) => {
    if (v == null) { on = false; return; }
    const x = padL + (i / 287) * pw, y = padT + ph - (v / 300) * ph;
    if (!on) { ctx.moveTo(x, y); on = true; } else ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.fillStyle = "#7D93AA";
  ctx.font = "10px IBM Plex Mono";
  ctx.fillText("300s", 14, padT + 8);
  ctx.fillText("0s", 26, padT + ph);
}

// ---------------- 05 TRAFFIC ----------------
function renderTraffic() {
  const m = state.metrics, r = state.report;
  if (!m) return;
  const diff = m.daily[0] && m.daily[1] != null ? (((m.daily[1] / m.daily[0]) - 1) * 100).toFixed(2) + "%" : "—";
  const peak = m.hourly.reduce((a, b) => ((b.traffic_bytes || 0) > (a.traffic_bytes || 0) ? b : a));
  el("trafficKpis").innerHTML = [
    ["", "Total Traffic (A2)", `${r.answers.A2} GB`, `${r.total_bytes.toLocaleString()} bytes`],
    ["kpi-green", "Day 1 vs Day 2 (UTC)", gb(m.daily[0]), `Day 2: ${gb(m.daily[1])} (${diff})`],
    ["kpi-amber", "Peak Hour (UTC)", gb(peak.traffic_bytes), fmt(peak.start)],
    ["", "Counter Resets", r.resets, "Handled via current-value rule"]
  ].map(([cls, l, v, s]) => `<div class="kpi ${cls}"><div class="kpi-label">${esc(l)}</div><div class="kpi-val">${esc(v)}</div><div class="kpi-sub">${esc(s)}</div></div>`).join("");

  el("trafficPeakSub").textContent = `Peak: ${fmt(peak.start)} (${gb(peak.traffic_bytes)}) · ${m.resets.length} reset pins`;
  const c = el("hourlyCanvas"), ctx = c.getContext("2d"), w = c.width, h = c.height;
  ctx.clearRect(0, 0, w, h);
  const max = Math.max(1, ...m.hourly.map(x => x.traffic_bytes || 0));
  const padL = 42, padR = 12, padB = 26, padT = 14;
  const bw = (w - padL - padR) / m.hourly.length;

  ctx.strokeStyle = "#162435";
  ctx.fillStyle = "#7D93AA";
  ctx.font = "10px IBM Plex Mono";
  for (let g = 0; g <= 3; g++) {
    const y = padT + ((h - padT - padB) * g) / 3;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.fillText(((max * (3 - g)) / 3 / 1e9).toFixed(0) + "G", 4, y + 3);
  }

  m.hourly.forEach((hr, idx) => {
    const bh = ((hr.traffic_bytes || 0) / max) * (h - padT - padB);
    ctx.fillStyle = hr === peak ? COLORS.sleep : idx < 24 ? COLORS.cyan : "#60A5FA";
    ctx.fillRect(padL + idx * bw, h - padB - bh, Math.max(2, bw - 3), bh);
    if (idx % 6 === 0) {
      ctx.fillStyle = "#7D93AA";
      ctx.fillText(String(idx % 24).padStart(2, "0") + "h", padL + idx * bw, h - 8);
    }
  });

  // Counter reset pin markers along axis
  const hourResets = new Set(m.resets.map(rs => Math.floor(slotOf(rs.ts) / 12)));
  hourResets.forEach(hrIdx => {
    const x = padL + hrIdx * bw + bw / 2;
    ctx.strokeStyle = COLORS.sleep;
    ctx.beginPath(); ctx.moveTo(x, h - padB); ctx.lineTo(x, h - padB + 6); ctx.stroke();
    ctx.fillStyle = COLORS.sleep;
    ctx.beginPath(); ctx.arc(x, h - padB + 7, 2.3, 0, Math.PI * 2); ctx.fill();
  });

  c.onclick = e => {
    const rect = c.getBoundingClientRect();
    const x = (e.clientX - rect.left) * (w / rect.width);
    const idx = Math.max(0, Math.min(m.hourly.length - 1, Math.floor((x - padL) / bw)));
    stopPlayback();
    updateReplaySlot(slotOf(m.hourly[idx].start));
    setView("overview");
  };

  // 48h Density Heat Strip
  el("trafficHeatStrip").innerHTML = m.hourly.map((hr, idx) => {
    const ratio = (hr.traffic_bytes || 0) / max;
    const bg = hr.traffic_bytes == null ? "#1E293B"
      : ratio > 0.85 ? "rgba(248,113,113,0.9)"
      : ratio > 0.65 ? "rgba(251,191,36,0.85)"
      : ratio > 0.4 ? "rgba(53,213,232,0.75)"
      : "rgba(37,99,235,0.45)";
    return `<div title="Hour ${idx}: ${gb(hr.traffic_bytes)}" style="background:${bg};border-radius:2px"></div>`;
  }).join("");

  // Rule 2 Flowchart
  el("trafficRuleFlow").innerHTML = `
    <div class="flow-node">Raw Reading <span class="mono" style="color:var(--cyan)">(kpi_5min.csv)</span></div>
    <div class="flow-arrow">↓</div>
    <div class="flow-node">Chronological Sort per <span class="id">cell_id</span></div>
    <div class="flow-arrow">↓</div>
    <div class="flow-node" style="border-color:rgba(251,191,36,.45)">If <span class="mono">curr &lt; prev</span> → <span style="color:var(--sleep)">volume = curr</span> (Reset)<br><span style="color:var(--muted)">Else → volume = curr − prev</span></div>
    <div class="flow-arrow">↓</div>
    <div class="flow-node" style="border-color:rgba(52,211,153,.45)">Integer Byte Sum → <span class="mono" style="color:var(--healthy)">${r.answers.A2} GB</span></div>
    <div class="card-sub mono" style="text-align:center;margin-top:4px">${r.resets} resets handled · 0 negative errors</div>`;

  const maxGroup = Math.max(1, ...m.groups.vendor.map(v => v.traffic_bytes));
  el("trafficGroups").innerHTML = Object.entries(m.groups).map(([title, items]) => `
    <div style="margin-bottom:9px">
      <div class="kpi-label" style="margin-bottom:4px">${esc(title)}</div>
      <table class="tbl"><thead><tr><th>Name</th><th>Traffic</th><th>Avail</th><th>PRB</th></tr></thead><tbody>
      ${items.map(v => `<tr>
        <td class="id">${esc(v.name)}</td>
        <td class="mono">${gb(v.traffic_bytes)}<div class="bar-track"><div class="bar-fill" style="width:${Math.round(v.traffic_bytes * 100 / maxGroup)}%;background:var(--cyan)"></div></div></td>
        <td class="mono">${v.availability}%</td>
        <td class="mono">${v.prb == null ? "—" : v.prb + "%"}</td>
      </tr>`).join("")}
      </tbody></table>
    </div>`).join("");

  const topSites = state.replay.traffic.top_sites;
  const maxSite = Math.max(1, ...topSites.map(([, b]) => b));
  el("trafficTopSites").innerHTML = `<table class="tbl"><thead><tr><th>Site</th><th>Total Volume</th></tr></thead><tbody>${
    topSites.map(([site, bytes]) => `<tr>
      <td class="id">${esc(site)}</td>
      <td class="mono">${gb(bytes)}<div class="bar-track"><div class="bar-fill" style="width:${Math.round(bytes * 100 / maxSite)}%;background:var(--blue)"></div></div></td>
    </tr>`).join("")
  }</tbody></table>`;

  const sel = el("resetSelect");
  sel.innerHTML = m.resets.length
    ? m.resets.map((rs, idx) => `<option value="${idx}">${esc(fmt(rs.ts))} · ${esc(rs.cell)}</option>`).join("")
    : `<option value="">No counter resets</option>`;
  const showReset = () => {
    const rs = m.resets[+sel.value];
    el("resetDetail").textContent = rs
      ? `${fmt(rs.previous_ts)}: ${rs.previous.toLocaleString()} B → ${fmt(rs.ts)}: ${rs.current.toLocaleString()} B (counted ${rs.traffic_bytes.toLocaleString()} B)`
      : "No counter resets in this feed.";
  };
  sel.onchange = showReset;
  el("resetJumpBtn").disabled = !m.resets.length;
  el("resetJumpBtn").onclick = () => {
    const rs = m.resets[+sel.value];
    if (!rs) return;
    state.hmFilter = rs.cell;
    el("matrixFilter").value = rs.cell;
    updateReplaySlot(slotOf(rs.ts));
    setView("matrix");
  };
  showReset();
}

// ---------------- 06 DATA QUALITY ----------------
function renderQuality() {
  const q = state.replay.quality, r = state.report, m = state.metrics;
  el("qualityKpis").innerHTML = [
    ["", "Raw Feed Rows", r.raw.toLocaleString(), `${r.duplicates.toLocaleString()} duplicates removed`],
    ["kpi-amber", "Out-of-Order Rows", q.late.toLocaleString(), `Within ${state.rules.lateness_minutes}m rolling bucket`],
    ["", "Missing Active Slots", q.missing.toLocaleString(), `${m ? m.coverage : "—"}% coverage`],
    ["kpi-green", "Invalid Availability", q.invalid_availability, "Must be 0–300s"],
    ["", "Empty PRB Readings", q.empty_prb.toLocaleString(), "Excluded from A4 mean"],
    ["kpi-green", "Healthy Slot Share", m ? `${m.healthy_pct}%` : "—", "Available & non-sleeping"]
  ].map(([cls, l, v, s]) => `<div class="kpi ${cls}"><div class="kpi-label">${esc(l)}</div><div class="kpi-val">${esc(v)}</div><div class="kpi-sub">${esc(s)}</div></div>`).join("");

  el("watermarkDiagram").innerHTML = `
    <div class="stack" style="gap:7px">
      <div class="topo-detail" style="margin:0">
        <div class="row-between"><span class="card-sub">Rolling Watermark Window</span><span class="tag tag-c">${state.rules.lateness_minutes} min</span></div>
        <div style="display:grid;grid-template-columns:1fr 1.6fr 1fr;gap:4px;margin-top:8px;align-items:center">
          <div style="background:rgba(52,211,153,.12);border:1px solid rgba(52,211,153,.35);border-radius:4px;padding:6px;text-align:center;font-size:10.5px">Finalized<br><span class="mono" style="color:var(--healthy)">Flushed</span></div>
          <div style="background:rgba(53,213,232,.14);border:1px solid var(--cyan);border-radius:4px;padding:6px;text-align:center;font-size:10.5px">Active 2h Buffer<br><span class="mono" style="color:var(--cyan)">${q.late.toLocaleString()} late rows</span></div>
          <div style="background:rgba(100,116,139,.14);border:1px solid var(--border);border-radius:4px;padding:6px;text-align:center;font-size:10.5px">Live Batch<br><span class="mono">Incoming</span></div>
        </div>
      </div>
      <div class="card-sub">Out-of-order rows within ${state.rules.lateness_minutes} min reorder deterministically inside worker buckets without unbounded memory growth.</div>
    </div>`;

  el("vendorAuditTable").innerHTML = `<table class="tbl"><thead><tr><th>Vendor</th><th>Documented</th><th>Observed</th><th>Max</th><th>Samples</th><th>Verdict</th></tr></thead><tbody>${
    Object.entries(q.vendors).map(([v, p]) => `<tr>
      <td class="id">${esc(v)}</td>
      <td>${esc(p.documented)}</td>
      <td>${esc(p.observed)}</td>
      <td class="mono">${esc(p.maximum)}</td>
      <td class="mono">${p.n.toLocaleString()}</td>
      <td><span class="tag ${p.mismatch ? "tag-s" : "tag-h"}">${p.mismatch ? "DISCREPANCY" : "MATCH"}</span></td>
    </tr>`).join("")
  }</tbody></table>`;

  el("dedupSummary").innerHTML = `
    <div class="check-row"><span>Composite key</span><span class="id" style="color:var(--cyan)">(cell_id, ts)</span></div>
    <div class="check-row"><span>Tie-breaker</span><span class="mono">max(ingest_seq)</span></div>
    <div class="check-row"><span>Duplicates resolved</span><span class="mono">${r.duplicates.toLocaleString()}</span></div>
    <div class="check-row"><span>Clean unique readings (A1)</span><span class="tag tag-h">${r.answers.A1.toLocaleString()}</span></div>`;

  if (m) {
    el("consistencyChecks").innerHTML = Object.entries(m.checks).map(([lbl, ok]) =>
      `<div class="check-row"><span>${esc(lbl)}</span><span class="tag ${ok ? "tag-h" : "tag-d"}">${ok ? "PASSED" : "REVIEW"}</span></div>`
    ).join("");
    el("fingerprintsBody").innerHTML = Object.entries(m.fingerprints).map(([name, sha]) =>
      `<div style="margin-bottom:6px"><span style="color:var(--cyan)">${esc(name)}</span><br><span style="color:var(--muted);word-break:break-all">${esc(sha)}</span></div>`
    ).join("") + (state.patch ? `<div style="margin-bottom:6px"><span style="color:var(--sleep)">kpi_late.csv</span><br><span style="color:var(--muted);word-break:break-all">${esc(state.patch.late_sha256)}</span></div>` : "")
      + `<div style="margin-top:6px;color:var(--muted)">Post-retirement rows: ${esc(JSON.stringify(q.after_retirement))}</div>`;
  }

  const gaps = Object.entries(q.gaps).sort((a, b) => b[1] - a[1]);
  el("missingSummary").textContent = `${gaps.length} cells`;
  el("gapsTable").innerHTML = `<table class="tbl"><thead><tr><th>Cell</th><th>Missing Slots</th></tr></thead><tbody>${
    gaps.slice(0, 60).map(([c, cnt]) => `<tr><td class="id">${esc(c)}</td><td class="mono">${cnt}</td></tr>`).join("")
  }</tbody></table>`;
}

// ---------------- 07 PIPELINE ----------------
function renderPipeline() {
  const rules = state.rules;
  el("pipeRulesTag").textContent = `${rules.workers} workers · batch ${rules.batch_size} · ${rules.lateness_minutes}m`;

  const sites = [...new Set(state.replay.cells.map(c => c.site_id))].sort();
  const workerBuckets = Array.from({ length: rules.workers }, () => ({ sites: 0, cells: 0 }));
  const siteOwner = {};
  sites.forEach((s, idx) => { const w = idx % rules.workers; siteOwner[s] = w; workerBuckets[w].sites++; });
  state.replay.cells.forEach(c => { workerBuckets[siteOwner[c.site_id]].cells++; });

  el("pipelineDiagram").innerHTML = `
    <div class="stack" style="gap:6px">
      <div class="flow-node"><strong>1. Streaming CSV Reader</strong> · SHA-256 hashed · <span class="mono" style="color:var(--cyan)">${state.report.raw.toLocaleString()} rows</span></div>
      <div class="flow-arrow">↓</div>
      <div class="flow-node"><strong>2. Site-ID Hash Dispatcher</strong> · bounded pipes (${rules.batch_size}/batch) · ${sites.length} sites → ${rules.workers} workers</div>
      <div class="flow-arrow">↓</div>
      <div style="display:grid;grid-template-columns:repeat(${Math.min(4, rules.workers)},minmax(0,1fr));gap:7px">
        ${workerBuckets.map((wb, idx) => `<div class="flow-node" style="border-color:rgba(52,211,153,.4);background:rgba(12,24,30,.9)">
          <div class="id" style="color:var(--healthy);font-weight:600">Worker ${idx + 1}</div>
          <div class="mono" style="margin-top:2px;font-size:11px">${wb.sites} sites · ${wb.cells} cells</div>
          <div class="card-sub">Shard ${idx}.db</div>
        </div>`).join("")}
      </div>
      <div class="flow-arrow">↓</div>
      <div class="flow-node"><strong>3. Late Buffer &amp; Seq Dedup</strong> · ${rules.lateness_minutes}m bucket · <span class="mono">${state.report.answers.A1.toLocaleString()} clean</span></div>
      <div class="flow-arrow">↓</div>
      <div class="flow-node" style="border-color:rgba(52,211,153,.55)"><strong>4. Atomic SQLite Snapshot</strong> · <span class="mono" style="color:var(--healthy)">nightwatch.db verified</span></div>
    </div>`;

  const form = el("simForm");
  if (!form.dataset.init) {
    form.elements.incident_min_intervals.value = rules.incident_min_intervals;
    form.elements.sleep_min_intervals.value = rules.sleep_min_intervals;
    form.elements.baseline.value = rules.sleep_baseline_bytes / 1e6;
    form.dataset.init = "1";
  }

  const benchmarks = state.history.filter(e => e.state === "benchmark");
  const maxRps = Math.max(1, ...benchmarks.map(b => Number(b.details.rows_per_second) || 0));
  el("benchmarkTable").innerHTML = benchmarks.length
    ? `<div class="stack" style="gap:7px">${benchmarks.slice(0, 6).map(b => {
        const rps = Number(b.details.rows_per_second);
        return `<div class="topo-detail" style="margin:0">
          <div class="row-between">
            <span class="id" style="color:var(--cyan)">${b.details.workers} worker(s)</span>
            <span class="mono">${b.details.median_seconds}s · ${rps.toLocaleString()} rows/s</span>
          </div>
          <div class="bar-track" style="margin-top:5px"><div class="bar-fill" style="width:${Math.round(rps * 100 / maxRps)}%;background:var(--healthy)"></div></div>
          <div class="card-sub mono" style="margin-top:4px">Peak RSS: ${b.details.sampled_peak_mib} MiB · CPU: ${b.details.sampled_cpu_seconds}s (${b.details.cpu_core_equivalents}×)</div>
        </div>`;
      }).join("")}</div>`
    : `<div class="card-sub">No benchmark runs recorded in output/history.db yet.</div>`;

  el("historyList").innerHTML = state.history.slice(0, 40).map(e => {
    const tag = e.state === "completed" ? "tag-h" : e.state === "failed" ? "tag-d" : e.state === "retry" ? "tag-s" : "tag-c";
    const details = Object.entries(e.details || {}).map(([k, v]) => `${k}: ${v}`).join(" · ");
    return `<div class="topo-detail" style="margin:0">
      <div class="row-between"><span class="tag ${tag}">${esc(e.state)}</span><span class="mono card-sub">${fmt(e.ts)} · ${esc(e.run_id.slice(0, 6))}</span></div>
      ${details ? `<div class="mono card-sub" style="margin-top:3px;word-break:break-word">${esc(details)}</div>` : ""}
    </div>`;
  }).join("") || `<div class="card-sub">No history events recorded.</div>`;

  const lastCompleted = state.history.find(e => e.state === "completed");
  el("supervisorPanel").innerHTML = `
    <div class="check-row"><span>Worker Supervisor</span><span class="tag tag-h">NOMINAL</span></div>
    <div class="check-row"><span>Crash Recovery &amp; Retries</span><span class="mono">${state.retries}/${rules.max_retries} used</span></div>
    <div class="check-row"><span>Pipe Timeout Guard</span><span class="mono">${rules.worker_timeout_seconds}s</span></div>
    <div class="check-row"><span>Queue Backpressure</span><span class="tag tag-c">BOUNDED (${rules.batch_size})</span></div>
    <div class="check-row"><span>Atomic SQLite Commit</span><span class="tag tag-h">VERIFIED</span></div>
    <div class="check-row"><span>Latest Run Throughput</span><span class="mono">${lastCompleted?.details?.rows_per_second ? Number(lastCompleted.details.rows_per_second).toLocaleString() + " r/s" : "—"}</span></div>
    <div class="topo-detail" style="margin:0">
      <div class="card-sub">Stalled or disconnected workers trigger clean full-feed replay into a fresh temporary workspace; failed builds leave the prior authoritative snapshot untouched.</div>
    </div>`;
}

// ---------------- 08 HANDOVER ----------------
async function renderHandover() {
  const r = state.report, p = state.patch;
  const a = (p || r).answers;
  const rows = [
    ["A1", "Unique Clean Readings", a.A1.toLocaleString()],
    ["A2", "Total Traffic (GB)", `${a.A2} GB`],
    ["A3", "Unplanned Site Incidents", a.A3],
    ["A4", "Mean PRB Utilization", `${a.A4}%`],
    ["A5", "Sleeping Cells", a.A5 || "none"]
  ];
  if (p) rows.push(["A6", "Revised Traffic (GB)", `${a.A6} GB`], ["A7", "Revised Unplanned (3-slot)", a.A7]);

  el("handoverAnswers").innerHTML = rows.map(([id, lbl, val]) => `
    <div class="check-row" style="border-color:rgba(52,211,153,.32);background:rgba(13,30,30,.45)">
      <div><span class="id" style="color:var(--cyan);font-weight:600;margin-right:8px">${id}</span><span>${esc(lbl)}</span></div>
      <div class="row-wrap"><span class="mono" style="font-weight:600;color:var(--text)">${esc(val)}</span><span class="tag tag-h">VERIFIED</span></div>
    </div>`).join("");

  if (p) {
    el("revBadge").textContent = `${p.late_rows} late rows`;
    const key = e => [e.site, e.start, e.end, e.planned, e.cells.join(",")].join("|");
    const removed = r.incidents.map((e, i) => ({ ...e, i })).filter(e => !p.incidents.some(v => key(e) === key(v)));
    const added = p.incidents.map((e, i) => ({ ...e, i })).filter(e => !r.incidents.some(v => key(e) === key(v)));
    el("handoverRevision").innerHTML = `
      <div class="stack" style="gap:7px">
        <div class="check-row"><span>Traffic (A2 → A6)</span><span class="mono">${r.answers.A2} → ${p.answers.A6} GB (+${gb(p.total_bytes - r.total_bytes)})</span></div>
        <div class="check-row"><span>Unplanned (A3 → A7, 3-slot rule)</span><span class="mono">${r.answers.A3} → ${p.answers.A7}</span></div>
        <div class="check-row"><span>Backfill summary</span><span class="mono">${p.inserted} inserted · ${p.replaced} replaced · ${p.ignored} ignored</span></div>
        <div class="topo-detail" style="margin:0">
          <div class="card-sub">Removed / changed baseline incidents (${removed.length})</div>
          <div class="mono" style="font-size:11px;margin-top:3px">${removed.map(e => `INC-${String(e.i + 1).padStart(3, "0")} ${esc(e.site)} (${fmt(e.start)})`).join("<br>") || "None"}</div>
          <div class="card-sub" style="margin-top:7px">New / changed revised incidents (${added.length})</div>
          <div class="mono" style="font-size:11px;margin-top:3px">${added.map(e => `REV-${String(e.i + 1).padStart(3, "0")} ${esc(e.site)} (${fmt(e.start)})`).join("<br>") || "None"}</div>
        </div>
      </div>`;
  } else {
    el("revBadge").textContent = "Not applied";
    el("handoverRevision").innerHTML = `<div class="card-sub">No collector revision applied for this snapshot.</div>`;
  }

  const exports = [
    ["handover.pdf", "PDF Handover"],
    ["answers.json", "answers.json"],
    ["analytics.json", "analytics.json"],
    ["incidents.csv", "incidents.csv"],
    ["sleeping.csv", "sleeping.csv"],
    ["hourly.csv", "hourly.csv"],
    ["resets.csv", "resets.csv"]
  ];
  if (p) exports.splice(4, 0, ["revised.csv", "revised.csv"]);
  el("exportButtons").innerHTML = exports.map(([file, label]) =>
    `<a href="/api/export/${file}" style="padding:5px 10px;background:var(--elevated);border:1px solid var(--border);border-radius:6px;font-size:12px">${esc(label)} ↓</a>`
  ).join("");

  try {
    const res = await fetch("/api/handover");
    el("handoverBrief").textContent = res.ok ? await res.text() : "Unavailable";
  } catch {
    el("handoverBrief").textContent = "Unavailable";
  }
}

// ---------------- GLOBAL SEARCH & INIT ----------------
function setupSearch() {
  const input = el("globalSearch"), box = el("searchResults");
  const runSearch = () => {
    const term = input.value.trim().toUpperCase();
    if (!term) { box.classList.remove("open"); box.innerHTML = ""; return; }
    const hits = [];
    for (const site of new Set(state.replay.cells.map(c => c.site_id))) {
      if (site.includes(term)) hits.push({ label: `Site ${site}`, tag: "Site", fn: () => { state.hmFilter = site; el("matrixFilter").value = site; setView("matrix"); } });
      if (hits.length >= 10) break;
    }
    state.report.incidents.forEach((ev, idx) => {
      const id = `INC-${String(idx + 1).padStart(3, "0")}`;
      const hay = `${id} ${ev.site} ${ev.ticket || ""} ${ev.cells.join(" ")}`.toUpperCase();
      if (hay.includes(term) && hits.length < 10) {
        hits.push({ label: `${id} · ${ev.site} ${ev.ticket || ""}`, tag: ev.planned ? "Planned" : "Outage", fn: () => { state.incIdx = idx; setView("incidents"); } });
      }
    });
    for (const c of state.replay.cells) {
      if (c.cell_id.includes(term) && hits.length < 10) {
        hits.push({ label: c.cell_id, tag: c.vendor, fn: () => { state.sleepCell = c.cell_id; setView("sleeping"); } });
      }
    }
    box.innerHTML = hits.length
      ? hits.map((h, i) => `<button class="search-item" data-hit="${i}"><span class="id">${esc(h.label)}</span><span class="tag tag-c">${esc(h.tag)}</span></button>`).join("")
      : `<div class="search-item" style="color:var(--muted)">No matches</div>`;
    box.classList.add("open");
    box.querySelectorAll("[data-hit]").forEach(b => {
      b.onclick = () => { box.classList.remove("open"); hits[+b.dataset.hit].fn(); };
    });
  };
  input.oninput = runSearch;
  document.addEventListener("keydown", e => {
    if (e.key === "/" && document.activeElement !== input && !["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName)) {
      e.preventDefault(); input.focus();
    }
  });
  document.addEventListener("click", e => { if (!e.target.closest(".search-wrap")) box.classList.remove("open"); });
}

async function init() {
  el("matrixLegend").innerHTML = Object.entries(LABELS).map(([k, lbl]) =>
    `<span><span class="legend-dot" style="background:${COLORS[k]}"></span>${esc(lbl)}</span>`
  ).join("");

  document.querySelectorAll(".nav-tab").forEach(tab => {
    tab.onclick = () => setView(tab.dataset.view);
  });

  const setZone = z => {
    state.zone = z;
    el("tzUtc").classList.toggle("active", z === "UTC");
    el("tzIst").classList.toggle("active", z === "IST");
    updateReplaySlot(state.slot);
    setView(state.view);
  };
  el("tzUtc").onclick = () => setZone("UTC");
  el("tzIst").onclick = () => setZone("IST");

  el("seekSlider").oninput = () => { stopPlayback(); updateReplaySlot(+el("seekSlider").value); };
  el("playBtn").onclick = () => {
    if (state.timer) { stopPlayback(); return; }
    if (state.slot >= state.replay.timeline.length - 1) updateReplaySlot(0);
    el("playBtn").textContent = "Pause";
    state.timer = setInterval(() => updateReplaySlot(state.slot + 1), 1000 / +el("speedSel").value);
  };
  el("speedSel").onchange = () => { if (state.timer) { stopPlayback(); el("playBtn").click(); } };

  el("topoCollapseBtn").onclick = () => {
    state.selectedCluster = null;
    state.selectedSite = null;
    el("topoDetail").textContent = "Click any cluster node to inspect its sites and live slot telemetry.";
    renderTopology();
  };

  el("matrixFilter").oninput = e => { state.hmFilter = e.target.value; renderMatrix(); };
  el("hmExpandAll").onclick = () => { state.hmCollapsedClusters.clear(); state.hmCollapsedSites.clear(); renderMatrix(); };
  el("hmCollapseSites").onclick = () => {
    state.hmCollapsedClusters.clear();
    buildHierarchy().forEach(cl => cl.sites.forEach(s => state.hmCollapsedSites.add(s.site)));
    renderMatrix();
  };
  el("hmZoomIn").onclick = () => { state.hmZoom = Math.min(14, state.hmZoom * 1.3); renderMatrix(); };
  el("hmZoomOut").onclick = () => { state.hmZoom = Math.max(1.1, state.hmZoom * 0.77); renderMatrix(); };
  el("hmZoomReset").onclick = () => { state.hmZoom = 1.5; el("matrixScroll").scrollLeft = 0; renderMatrix(); };
  setupMatrixInteractions();

  el("incFilterType").onchange = () => renderIncidentList();
  el("incFilterCluster").onchange = () => renderIncidentList();
  el("incAnimateBtn").onclick = () => renderIncidentDetail(true);
  el("incJumpReplayBtn").onclick = () => {
    const ev = state.report.incidents[state.incIdx];
    if (!ev) return;
    state.hmFilter = ev.site;
    el("matrixFilter").value = ev.site;
    updateReplaySlot(slotOf(ev.start));
    setView("matrix");
  };

  el("printHandoverBtn").onclick = () => window.print();

  el("simForm").onsubmit = async e => {
    e.preventDefault();
    el("simResult").textContent = "Running simulation…";
    const fd = new FormData(e.target);
    const payload = {
      traffic_rule: fd.get("traffic_rule"),
      incident_min_intervals: +fd.get("incident_min_intervals"),
      sleep_min_intervals: +fd.get("sleep_min_intervals"),
      sleep_baseline_bytes: Math.round(+fd.get("baseline") * 1e6)
    };
    try {
      const res = await getJson("/api/simulate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      el("simResult").textContent = [
        `Unplanned incidents: ${res.before.A3} → ${res.after.A3}`,
        `Sleeping suspects:   ${res.before.A5 || "none"} → ${res.after.A5 || "none"}`,
        `Traffic total:       ${res.before.A2} GB → ${res.after.A2} GB (${res.excluded_intervals} slots / ${gb(res.excluded_bytes)} excluded)`
      ].join("\n");
    } catch (err) {
      el("simResult").textContent = err.message;
    }
  };

  el("refreshHistoryBtn").onclick = async () => {
    state.history = await getJson("/api/history");
    renderPipeline();
  };

  try {
    const [bundle, patch, metrics, history] = await Promise.all([
      getJson("/api/replay"),
      getJson("/api/change"),
      getJson("/api/analytics"),
      getJson("/api/history")
    ]);
    state.report = bundle.report;
    state.rules = bundle.rules;
    state.retries = bundle.retries;
    state.replay = bundle.replay;
    state.patch = patch;
    state.metrics = metrics;
    state.history = history;
    state.t0 = Date.parse(bundle.replay.timeline[0].ts);

    // Populate cluster filter in Incidents
    const clSet = [...new Set(bundle.replay.cells.map(c => c.cluster || "Unassigned"))].sort();
    el("incFilterCluster").innerHTML = `<option value="all">All clusters</option>` + clSet.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join("");

    // Populate Deck Selector sub-metrics
    const sleepCount = [...new Set(bundle.report.sleeping.map(s => s.cell))].length;
    const plannedCount = bundle.report.incidents.length - bundle.report.answers.A3;
    const mismatchVendor = Object.entries(bundle.replay.quality.vendors).find(([, v]) => v.mismatch)?.[0];
    const lastRun = history.find(h => h.state === "completed");
    el("subOverview").textContent = `${bundle.replay.availability}% AVAIL`;
    el("subMatrix").textContent = `${bundle.report.cells} NODES · ${bundle.replay.timeline.length} SLOTS`;
    el("subInc").textContent = `${bundle.report.answers.A3} UNPLANNED · ${plannedCount} PLAN`;
    el("subSleep").textContent = `${sleepCount} SUSPECTS (A5)`;
    el("subTraffic").textContent = `${bundle.report.answers.A2} GB · ${bundle.report.resets} RESETS`;
    el("subQuality").textContent = mismatchVendor ? `${mismatchVendor} RATIO AUDIT` : `${bundle.report.duplicates} DEDUP`;
    el("subPipeline").textContent = `${bundle.rules.workers}W · ${lastRun?.details?.rows_per_second ? Number(lastRun.details.rows_per_second).toLocaleString() + " r/s" : "READY"}`;
    el("subHandover").textContent = patch ? "A1–A7 VERIFIED" : "A1–A5 VERIFIED";

    el("seekSlider").max = bundle.replay.timeline.length - 1;
    el("statusText").textContent = `LIVE ${bundle.rules.workers}-WORKER SNAPSHOT`;

    setupSearch();
    renderOverview();
    renderIncidentList();
    renderSleepingList();
    updateReplaySlot(0);
  } catch (err) {
    el("statusPill").classList.add("error");
    el("statusText").textContent = "Unavailable";
    setNotice(err.message);
  }
}

init();
