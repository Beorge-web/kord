import {
  getSlotForceSummary,
  getGlobalRulesOverview,
  renderGlobalBannerState,
  renderSlotGlobalRibbonHtml,
  renderDirectGlobalBadgeHtml,
  renderAppInspectorGlobalNoticeHtml,
  renderRulesSidebarSlotBadgesHtml
} from "./global-rules-ui.js";
import { appTileHtml, initAppIcons } from "./app-icons-ui.js";

const api = window.proxyStudio;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  }[c]));

const SLOT_COLORS = ["#f08a4b", "#4fb3d9", "#c084fc", "#7bd389", "#e8c547", "#f472b6"];
const PROTO_OPTIONS = ["http", "tls", "quic", "bittorrent"];

let state = {
  isAdmin: false,
  config: null,
  router: { mode: "monitor", running: false, logs: [], lastError: null },
  snapshot: null,
  liveConnections: [],
  appIcons: {}
};

let activeView = "map"; // "map" | "vpns" | "rules" | "conns"
let sel = null; // { kind: "app" | "slot", id: string } (for slot: "slot:<id>" or "direct")
let lastInspectorTrigger = null;
let selectedSourceId = null;
let vpnsSubpage = "sources"; // "sources" | "probe"
let serverSearchQuery = "";
let rulesSel = null; // { kind: "slot" | "preset", id: string }
let rulesDirty = false;
let probeHistory = [];
try {
  const savedHist = JSON.parse(localStorage.getItem("kord_probe_history") || "[]");
  if (Array.isArray(savedHist)) probeHistory = savedHist.filter((x) => typeof x === "string" && x.trim()).slice(0, 6);
} catch { /* ignore */ }
let resourceProbe = {
  runId: null,
  running: false,
  address: "",
  scope: "all", // "all" | "slots"
  filter: "all", // "all" | "ok" | "blocked" | "fail"
  target: null,
  total: 0,
  done: 0,
  aborted: false,
  error: "",
  items: []
};
let inspectedProc = null; // { appId, loading, matchedPaths, osConnections, routerConnections }

// Window activity & adaptive polling state
let windowActivity = {
  visible: typeof document !== "undefined" ? !document.hidden : true,
  focused: typeof document !== "undefined" ? document.hasFocus() : true
};
let pollTimer = null;
let scheduledPollIntervalMs = 0;
let lastSnapshotCompletedAt = 0;
let bootReady = false;
let liveWindowActivitySeen = false;

// Render diff caches to avoid redundant DOM & SVG rebuilds on unchanged poll ticks
let lastRunningExesKey = "";
let lastAppsHtml = "";
let lastSlotsHtml = "";
let lastCablesHtml = "";
let lastCableStateKey = "";
let lastHintHtml = "";
let lastMultiSelectHtml = "";
let lastInspectorHtml = "";
let lastHeaderCache = {
  sbModeHtml: "",
  globalBannerKey: "",
  sbRoutingHtml: "",
  sbRoutingClass: "",
  sbSysProxy: "",
  sbDefault: "",
  sbConns: "",
  sbUpdated: "",
  vpnsCount: "",
  rulesCount: "",
  connsCount: ""
};

function isWindowActive() {
  return Boolean(windowActivity.visible && windowActivity.focused && !document.hidden);
}

function getPollIntervalMs() {
  if (activeView === "conns") return 4000;
  if (activeView === "map") {
    return sel?.kind === "app" && sel.id !== "__default__" ? 6000 : 8000;
  }
  return 15000;
}

function stopPollTimer() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  scheduledPollIntervalMs = 0;
}

function scheduleNextPoll() {
  stopPollTimer();
  if (!bootReady || !isWindowActive()) return;
  const intervalMs = getPollIntervalMs();
  scheduledPollIntervalMs = intervalMs;
  pollTimer = setTimeout(async () => {
    pollTimer = null;
    scheduledPollIntervalMs = 0;
    if (!bootReady || !isWindowActive()) return;
    if (!drag && !marquee) {
      await refreshAll();
    }
    scheduleNextPoll();
  }, intervalMs);
}

function applyWindowActivity(patch, { fromEvent = false } = {}) {
  const wasActive = isWindowActive();
  if (fromEvent) liveWindowActivitySeen = true;
  if (patch && typeof patch === "object") {
    if (typeof patch.visible === "boolean") windowActivity.visible = patch.visible;
    if (typeof patch.focused === "boolean") windowActivity.focused = patch.focused;
  }
  const active = isWindowActive();
  document.body?.classList.toggle("is-window-inactive", !active);

  if (!active) {
    stopPollTimer();
    return;
  }

  if (!bootReady) return;

  if (!wasActive) {
    const staleMs = Date.now() - lastSnapshotCompletedAt;
    if (state.config && staleMs > 1500 && !drag && !marquee) {
      void refreshAll().finally(() => scheduleNextPoll());
      return;
    }
  }
  scheduleNextPoll();
}

let testingTargets = new Set(); // "ping:<target>" | "twitch:<target>"
let pingingSources = new Set();
let refreshingSources = new Set();
const pendingServerDisabled = new Map(); // "${sourceId}\0${serverId}" -> boolean
let serverDisabledFlushTimer = null;
let serverDisabledFlushPromise = null;

function serverToggleKey(sourceId, serverId) {
  return `${sourceId}\0${serverId}`;
}

function isServerDisabledEffective(sourceId, srv) {
  if (!srv) return false;
  const key = serverToggleKey(sourceId, srv.id);
  if (pendingServerDisabled.has(key)) return Boolean(pendingServerDisabled.get(key));
  const cfgSrc = (state.config?.sources || []).find((s) => s.id === sourceId);
  const cfgSrv = cfgSrc?.servers?.find((x) => x.id === srv.id);
  if (cfgSrv) return Boolean(cfgSrv.disabled);
  return Boolean(srv.disabled);
}
let suggestingFallbackSlots = new Set();
let checkingFallbackSlots = new Set();
let fallbackAnalysisBySlot = new Map();
let fbPendingAddBySlot = new Map();
let fbPickerState = null; // { slotId, checkedServers: Set, checkedSlots: Set, includeDirect: boolean, query: string }
let configMutationChain = Promise.resolve();
let configEpoch = 0;
let lastSeenFallbackEventSeq = 0;
let refreshInFlight = false;
let queuedRefreshOpts = null;
let connAppFilter = "all";
let connQuery = "";
let hideInactiveApps = localStorage.getItem("prs_hide_inactive") === "1";
let hideInactiveSlots = localStorage.getItem("prs_hide_inactive_slots") === "1";
let drag = null;
let selectedAppIds = new Set();
let marquee = null;
let suppressNextBoardClick = false;
let lastSelectedAppId = null;
let toastTimer = null;
let probeTimer = null;
let inspTab = "overview"; // "overview" | "fallback" | "plugs"
let hwidOpenSources = new Set();
let serverFilterMode = "all"; // "all" | "fast" | "used"
let serverSortByPing = false;
let serverViewMode = localStorage.getItem("kord_srv_view") || "table"; // "table" | "grid"
let slotRuleTab = "primary"; // "primary" | "force"
let connsPaused = false;
let logCollapsed = localStorage.getItem("kord_log_collapsed") === "1";

function formatLogHtml(lines) {
  if (!lines || !lines.length) {
    return `<div class="log-line dim">Роутер остановлен (режим Выкл).</div>`;
  }
  return lines.slice(-260).map((raw) => {
    const line = String(raw || "");
    let cls = "";
    if (/\b(ERROR|FATAL|ERR|ошибка)\b/i.test(line)) cls = "is-err";
    else if (/\b(WARN|WRN|пропущен|spike|не отвечает)\b/i.test(line)) cls = "is-warn";
    else if (/\b(INFO|INF|started|запущен|восстановлен)\b/i.test(line)) cls = "is-info";
    const safe = esc(line)
      .replace(/^(\[?\d{2}:\d{2}:\d{2}(?:\.\d+)?\]?)/, `<span class="ll-ts">$1</span>`)
      .replace(/\b(ERROR|FATAL)\b/g, `<span class="ll-bad">$1</span>`)
      .replace(/\b(WARN)\b/g, `<span class="ll-warn">$1</span>`)
      .replace(/\b(INFO)\b/g, `<span class="ll-ok">$1</span>`);
    return `<div class="log-line ${cls}">${safe}</div>`;
  }).join("");
}

// --- Helpers ---
function plural(n, a, b, c) {
  const m10 = Math.abs(n) % 10;
  const m100 = Math.abs(n) % 100;
  if (m10 === 1 && m100 !== 11) return a;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return b;
  return c;
}

function latClass(ms) {
  if (ms == null || !Number.isFinite(ms)) return "";
  return ms < 250 ? "s-ok" : ms < 700 ? "s-warn" : "s-bad";
}

function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} Б`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} КБ`;
  if (v < 1024 * 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} МБ`;
  return `${(v / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

function formatDate(tsSecOrMs) {
  if (!tsSecOrMs) return "";
  const ms = tsSecOrMs < 1e12 ? tsSecOrMs * 1000 : tsSecOrMs;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
}

function agoStr(ts) {
  if (!ts) return "не проверен";
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 10) return "только что";
  if (sec < 60) return `${sec} с назад`;
  if (sec < 3600) return `${Math.round(sec / 60)} мин назад`;
  return `${Math.round(sec / 3600)} ч назад`;
}

function sanitizeErrorText(msg) {
  return String(msg || "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function showError(msg) {
  const el = $("#errorBanner");
  const clean = sanitizeErrorText(msg);
  if (!clean) {
    el.hidden = true;
    return;
  }
  $("#errorBannerText").textContent = clean;
  el.hidden = false;
}

function toast(msg, color) {
  const t = $("#toast");
  t.querySelector("span").textContent = msg;
  t.style.setProperty("--c", color || "var(--bone)");
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2800);
}

function parseLines(text, { sort = false } = {}) {
  const items = String(text || "").split(/[\r\n,]+/);
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    const v = raw.trim().replace(/,$/, "");
    if (!v || v.startsWith("#")) continue;
    const k = v.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  if (sort) out.sort((a, b) => a.localeCompare(b));
  return out;
}

function splitIpAndPorts(text) {
  const items = parseLines(text);
  const ips = [];
  const ports = [];
  for (const item of items) {
    if (/^port:/i.test(item)) {
      const p = item.slice(5).trim();
      if (p) ports.push(p);
    } else if (/^\d{1,5}(-\d{1,5})?$/.test(item)) {
      ports.push(item);
    } else {
      ips.push(item);
    }
  }
  return { ips, ports };
}

function joinIpAndPorts(list) {
  if (!list) return "";
  return [...(list.ips || []), ...(list.ports || [])].join("\n");
}

function countRuleList(list) {
  if (!list) return 0;
  return (list.domains?.length || 0) +
    (list.ips?.length || 0) +
    (list.processes?.length || 0) +
    (list.ports?.length || 0) +
    (list.protocols?.length || 0) +
    (list.network ? 1 : 0);
}

function countPresetEntries(preset) {
  return countRuleList(preset);
}

function countSlotRules(slot) {
  const r = slot?.routing;
  if (!r) return 0;
  const primaryPresets = r.mode === "only" ? (r.onlyPresetIds?.length || 0) : (r.bypassPresetIds?.length || 0);
  const primaryList = r.mode === "only" ? countRuleList(r.onlyList) : countRuleList(r.bypassList);
  const forcePresets = r.forcePresetIds?.length || 0;
  const forceList = countRuleList(r.forceList);
  return primaryPresets + primaryList + forcePresets + forceList + (r.bypassTorrents ? 1 : 0);
}

function getSources() {
  return state.snapshot?.sources || state.config?.sources || [];
}

function getSourceById(sourceId) {
  return getSources().find((s) => s.id === sourceId) || null;
}

function getConfigSlots() {
  return state.config?.slots || [];
}

function getSlotById(slotId) {
  return getConfigSlots().find((s) => s.id === slotId) || null;
}

function handleRouterFallbackEvents(routerStatus) {
  const ev = routerStatus?.lastFallbackEvent;
  if (!ev || !ev.seq || ev.seq <= lastSeenFallbackEventSeq) return;
  lastSeenFallbackEventSeq = ev.seq;
  const color = ev.type === "failover" ? "var(--warn)" : "var(--ok)";
  toast(ev.message, color);
}

function getDefaultSlotFallback() {
  return {
    enabled: false,
    failThreshold: 3,
    recoverThreshold: 2,
    intervalSec: 20,
    timeoutMs: 4500,
    autoRecover: true,
    maxAutoSteps: 3,
    excludedServerIds: [],
    allowedSlotIds: null,
    chain: []
  };
}

function classifyServerWarningTag(srv) {
  const name = String(srv?.name || "");
  if (/⬇|⬆|---+|===+|для\s*wi\s*-?\s*fi|подписк|трафик|истекает|канал|поддержк|инфо/i.test(name)) {
    return { limited: true, label: "служебный" };
  }
  if (/\blte\b|⚠|белые\s*списки|лимит|\(x\d+\)|mobile|мобильн/i.test(name)) {
    return { limited: true, label: "LTE / лимит" };
  }
  return { limited: false, label: "" };
}

function enqueueClientConfigOp(fn) {
  const run = configMutationChain.then(fn, fn);
  configMutationChain = run.catch(() => {});
  return run;
}

function getEffectiveFallbackSteps(slot, allSlots) {
  const fb = slot.fallback || getDefaultSlotFallback();
  const chain = Array.isArray(fb.chain) ? fb.chain : [];
  const validServerIds = new Set((slot.servers || []).map((x) => x.id));
  const multiServer = (slot.servers || []).length > 1;
  const activeSlots = new Set(allSlots.filter((x) => !x.isDirect && x.online).map((x) => x.slotId));

  return chain.filter((step) => {
    if (!step || typeof step !== "object") return false;
    if (step.kind === "server") {
      if (step.serverId === slot.selectedServerId) return false;
      if (step.serverId === "__auto__") return multiServer;
      return validServerIds.has(step.serverId);
    }
    if (step.kind === "slot") {
      return step.slotId !== slot.slotId && activeSlots.has(step.slotId);
    }
    return step.kind === "direct";
  });
}

function describeFallbackStep(step, slot, allSlots) {
  if (!step || typeof step !== "object") {
    return { kindLabel: "?", kindClass: "", name: "—", key: "" };
  }
  if (step.kind === "server") {
    const name = step.serverId === "__auto__"
      ? "⚡ Авто (быстрейший)"
      : (slot.servers.find((x) => x.id === step.serverId)?.name || step.serverId);
    return { kindLabel: "Сервер", kindClass: "server", name, key: `server:${step.serverId}` };
  }
  if (step.kind === "slot") {
    const other = allSlots.find((x) => x.slotId === step.slotId);
    return { kindLabel: "Слот", kindClass: "slot", name: other?.name || step.slotId, key: `slot:${step.slotId}` };
  }
  return { kindLabel: "Прямой", kindClass: "direct", name: "Напрямую", key: "direct" };
}

// --- Normalized View Models ---
function buildSlotModels() {
  const snapSlots = state.snapshot?.slots || [];
  const cfgSlots = state.config?.slots || [];
  const byIdSnap = new Map(snapSlots.map((s) => [s.id, s]));
  const sourcesMap = new Map(getSources().map((s) => [s.id, s]));

  const list = cfgSlots.map((cfgSlot, idx) => {
    const snap = byIdSnap.get(cfgSlot.id) || {};
    const src = sourcesMap.get(cfgSlot.sourceId) || null;
    const servers = (src?.servers || []).filter((x) => !isServerDisabledEffective(cfgSlot.sourceId, x));
    const activeSrv = cfgSlot.selectedServerId === "__auto__"
      ? servers[0] || null
      : servers.find((x) => x.id === cfgSlot.selectedServerId) || servers[0] || null;

    return {
      id: `slot:${cfgSlot.id}`,
      slotId: cfgSlot.id,
      target: `slot:${cfgSlot.id}`,
      isDirect: false,
      sourceId: cfgSlot.sourceId,
      sourceName: snap.sourceName || src?.name || "VPN",
      sourceKind: snap.sourceKind || src?.kind || "single",
      name: cfgSlot.name,
      hex: cfgSlot.color || SLOT_COLORS[idx % SLOT_COLORS.length],
      isCopy: Boolean(cfgSlot.isCopy),
      localPort: cfgSlot.localPort ?? snap.localPort ?? null,
      selectedServerId: cfgSlot.selectedServerId || "__auto__",
      activeServerName: snap.activeServerName || activeSrv?.name || "—",
      activeProtocol: snap.activeProtocol || activeSrv?.protocol || "",
      serverCount: snap.serverCount ?? servers.length,
      servers,
      online: snap.online !== undefined ? Boolean(snap.online) : servers.length > 0,
      warning: snap.warning || src?.meta?.warning || "",
      meta: snap.meta || src?.meta || {},
      routing: cfgSlot.routing || snap.routing,
      fallback: cfgSlot.fallback || snap.fallback || getDefaultSlotFallback(),
      fbState: state.router?.fallbackStates?.[cfgSlot.id] || null,
      test: snap.test || null,
      ruleCount: countSlotRules(cfgSlot)
    };
  });

  list.push({
    id: "direct",
    slotId: null,
    target: "direct",
    isDirect: true,
    name: "Напрямую",
    subtitle: "Провайдер / локальная сеть",
    hex: "#d8d2c4",
    online: true,
    test: state.snapshot?.direct?.test || null,
    ruleCount: 0
  });

  return list;
}

function getSlotMap() {
  const m = new Map();
  for (const s of buildSlotModels()) m.set(s.id, s);
  return m;
}

function resolveTargetModel(targetOrTag, slotMap = getSlotMap()) {
  if (!targetOrTag || targetOrTag === "direct") {
    return slotMap.get("direct") || { id: "direct", name: "Напрямую", hex: "#d8d2c4" };
  }
  if (targetOrTag === "block") {
    return { id: "block", name: "Заблокировано", hex: "var(--bad)" };
  }
  if (slotMap.has(targetOrTag)) return slotMap.get(targetOrTag);
  if (targetOrTag.startsWith("slot-")) {
    const asTarget = `slot:${targetOrTag.slice(5)}`;
    if (slotMap.has(asTarget)) return slotMap.get(asTarget);
  }
  return { id: targetOrTag, name: targetOrTag, hex: "#8f968f" };
}

function routeOptionsHtml(selectedId, allowBlock = false) {
  const slots = buildSlotModels();
  let html = slots
    .map((s) => {
      const label = s.isDirect
        ? "Напрямую (без VPN)"
        : `${s.name}${s.activeServerName && s.activeServerName !== s.name ? ` · ${s.activeServerName}` : ""}`;
      return `<option value="${esc(s.id)}" ${s.id === selectedId ? "selected" : ""}>${esc(label)}</option>`;
    })
    .join("");
  if (allowBlock) {
    html += `<option value="block" ${selectedId === "block" ? "selected" : ""}>Заблокировать (Block)</option>`;
  }
  return html;
}

function appMark(app) {
  if (app.id === "chrome") return "Ch";
  if (app.id === "discord") return "Ds";
  if (app.id === "telegram") return "Tg";
  return (app.name || "AP").replace(/[^A-Za-zА-Яа-я0-9]/g, "").slice(0, 2).toUpperCase() || "AP";
}

function kindLabel(kind) {
  return { game: "Игра", browser: "Браузер", dev: "Разработка", app: "Приложение" }[kind] || "Приложение";
}

function sourceKindLabel(kind) {
  return { subscription: "Подписка", single: "Ключ", "manual-group": "Группа" }[kind] || "VPN";
}

function getEffectiveDefaultTarget(slotMap = getSlotMap()) {
  if (state.config?.routingMode === "global" && state.config.globalSlotId) {
    const gTarget = `slot:${state.config.globalSlotId}`;
    if (slotMap.has(gTarget)) return gTarget;
  }
  const def = state.config?.defaultTarget || "direct";
  return slotMap.has(def) ? def : "direct";
}

function getSortedApps() {
  return [...(state.snapshot?.apps || state.config?.apps || [])].sort((a, b) =>
    Number(Boolean(b.running)) - Number(Boolean(a.running)) ||
    a.name.localeCompare(b.name)
  );
}

function getVisibleApps(slots = buildSlotModels()) {
  const all = getSortedApps(slots);
  if (!hideInactiveApps) return all;
  return all.filter((a) => a.running);
}

function hasSlotForceRules(slot) {
  const r = slot?.routing;
  if (!r) return false;
  if ((r.forcePresetIds || []).length > 0) return true;
  return countRuleList(r.forceList) > 0;
}

function getSlotActivityContext(slots, slotMap, allLinks, isGlobal) {
  const pluggedCounts = new Map();
  for (const l of allLinks) {
    pluggedCounts.set(l.slotTarget, (pluggedCounts.get(l.slotTarget) || 0) + 1);
  }
  const liveBySlot = new Map();
  for (const c of state.liveConnections || []) {
    const dest = resolveTargetModel(c.outbound, slotMap);
    if (dest?.id) liveBySlot.set(dest.id, (liveBySlot.get(dest.id) || 0) + 1);
  }
  const fallbackTargets = new Set();
  for (const s of slots) {
    if (!s.isDirect && s.fbState?.inFallback && s.fbState.activeTargetKind === "slot" && s.fbState.activeTargetRef) {
      fallbackTargets.add(s.fbState.activeTargetRef);
    }
  }
  return { pluggedCounts, liveBySlot, fallbackTargets, isGlobal };
}

function isSlotActiveOnMap(slot, ctx) {
  if (!slot || slot.isDirect) return true;
  if (ctx.isGlobal && state.config?.globalSlotId === slot.slotId) return true;
  if ((ctx.pluggedCounts.get(slot.id) || 0) > 0) return true;
  if (slot.fbState?.inFallback) return true;
  if (ctx.fallbackTargets.has(slot.slotId)) return true;
  if ((ctx.liveBySlot.get(slot.id) || 0) > 0) return true;
  if (!ctx.isGlobal && hasSlotForceRules(slot)) return true;
  return false;
}

function getAllLinks(slotMap, visibleApps = null) {
  const apps = visibleApps ?? getVisibleApps([...slotMap.values()]);
  const isGlobal = state.config?.routingMode === "global";
  const globalTarget = getEffectiveDefaultTarget(slotMap);
  const out = [];

  for (const a of apps) {
    const splits = Array.isArray(a.portRoutes) ? a.portRoutes : [];
    if (splits.length > 0) {
      for (const pr of splits) {
        const sid = slotMap.has(pr.target) ? pr.target : "direct";
        out.push({
          key: `${a.id}:port:${pr.port}`,
          app: a,
          port: pr.port,
          label: pr.label,
          slotTarget: isGlobal ? globalTarget : sid,
          configuredTarget: sid
        });
      }
      const restSid = slotMap.has(a.target) ? a.target : "direct";
      out.push({
        key: `${a.id}:rest`,
        app: a,
        port: null,
        label: "Остальной трафик",
        slotTarget: isGlobal ? globalTarget : restSid,
        configuredTarget: restSid
      });
    } else {
      const sid = slotMap.has(a.target) ? a.target : "direct";
      out.push({
        key: a.id,
        app: a,
        port: null,
        label: a.name,
        slotTarget: isGlobal ? globalTarget : sid,
        configuredTarget: sid
      });
    }
  }

  out.push({
    key: "__default__",
    app: { id: "__default__", name: "Остальной трафик", running: true, catchall: true },
    port: null,
    label: isGlobal ? "Глобальный маршрут" : "По умолчанию",
    slotTarget: globalTarget,
    configuredTarget: state.config?.defaultTarget || "direct"
  });

  return out;
}

function getSelectionSets(allLinks) {
  if (!sel && selectedAppIds.size === 0) return null;
  const keys = new Set();
  const slots = new Set();
  const apps = new Set();

  if (selectedAppIds.size > 0) {
    for (const id of selectedAppIds) {
      if (id && id !== "__default__") apps.add(id);
    }
    for (const l of allLinks) {
      if (apps.has(l.app.id)) {
        keys.add(l.key);
        slots.add(l.slotTarget);
      }
    }
    return { keys, slots, apps };
  }

  if (sel.kind === "app") {
    apps.add(sel.id);
    for (const l of allLinks) {
      if (l.app.id === sel.id) {
        keys.add(l.key);
        slots.add(l.slotTarget);
      }
    }
  } else if (sel.kind === "slot") {
    slots.add(sel.id);
    for (const l of allLinks) {
      if (l.slotTarget === sel.id) {
        keys.add(l.key);
        apps.add(l.app.id);
      }
    }
  }
  return { keys, slots, apps };
}

// --- Data & Config persistence ---
function updateRunningExesDatalist() {
  const dl = $("#runningExesList");
  if (!dl) return;
  const apps = state.snapshot?.runningUserApps || [];
  const key = apps.join("\n");
  if (key === lastRunningExesKey) return;
  lastRunningExesKey = key;
  dl.innerHTML = apps.map((n) => `<option value="${esc(n)}"></option>`).join("");
}

async function refreshAll({ forceRules = false, forceVpns = false } = {}) {
  if (refreshInFlight) {
    queuedRefreshOpts = {
      forceRules: Boolean(queuedRefreshOpts?.forceRules || forceRules),
      forceVpns: Boolean(queuedRefreshOpts?.forceVpns || forceVpns)
    };
    return;
  }
  refreshInFlight = true;
  let nextForceRules = forceRules;
  let nextForceVpns = forceVpns;
  try {
    while (true) {
      const epochBefore = configEpoch;
      const data = await api.snapshot();
      if (configEpoch === epochBefore) {
        state = { ...state, ...data };
      } else {
        // A newer local config mutation completed while snapshot was in flight; keep fresher state.config and re-sync
        const { config: _staleCfg, ...rest } = data || {};
        state = { ...state, ...rest };
        queuedRefreshOpts = {
          forceRules: Boolean(queuedRefreshOpts?.forceRules || nextForceRules),
          forceVpns: Boolean(queuedRefreshOpts?.forceVpns || nextForceVpns)
        };
      }
      handleRouterFallbackEvents(state.router);
      lastSnapshotCompletedAt = Date.now();
      updateRunningExesDatalist();
      renderVisible({ forceRules: nextForceRules, forceVpns: nextForceVpns });
      if (activeView === "map" && sel?.kind === "app" && sel.id !== "__default__") {
        void loadProcessInspection(sel.id, false, { forceFresh: false });
      }
      if (!queuedRefreshOpts) break;
      nextForceRules = queuedRefreshOpts.forceRules;
      nextForceVpns = queuedRefreshOpts.forceVpns;
      queuedRefreshOpts = null;
    }
  } catch (err) {
    queuedRefreshOpts = null;
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    refreshInFlight = false;
  }
}

function applyServerMutationResult(res) {
  if (!res) return;
  if (res.config) {
    configEpoch += 1;
    state.config = res.config;
  }
  if (res.router) {
    state.router = res.router;
    handleRouterFallbackEvents(state.router);
  }
}

async function persistConfig(mutator, { refreshRules = false, refreshVpns = null } = {}) {
  return enqueueClientConfigOp(async () => {
    const next = structuredClone(state.config);
    const shouldSave = mutator(next);
    if (shouldSave === false) {
      return { skipped: true, config: state.config, router: state.router };
    }
    const res = await api.saveConfig(next);
    applyServerMutationResult(res);
    showError(res?.error || "");
    await refreshAll({
      forceRules: refreshRules || activeView === "rules",
      forceVpns: refreshVpns === false ? false : (Boolean(refreshVpns) || activeView === "vpns")
    });
    return res;
  });
}

async function loadProcessInspection(appId, showLoading = true, { forceFresh = false } = {}) {
  const app = (state.snapshot?.apps || state.config?.apps || []).find((a) => a.id === appId);
  if (!app) return;
  if (showLoading) {
    inspectedProc = { appId, loading: true, matchedPaths: [], osConnections: [], routerConnections: [] };
    renderInspector();
  }
  try {
    const data = await api.inspectProcess({
      id: app.id,
      processes: app.processes,
      pathIncludes: app.pathIncludes,
      pathExcludes: app.pathExcludes,
      forceFresh
    });
    if (sel?.kind === "app" && sel.id === appId) {
      inspectedProc = { appId, loading: false, ...data };
      renderInspector();
    }
  } catch {
    if (sel?.kind === "app" && sel.id === appId) {
      inspectedProc = { appId, loading: false, matchedPaths: [], osConnections: [], routerConnections: [] };
      renderInspector();
    }
  }
}

async function runTargetTest(target, kind) {
  const slotMap = getSlotMap();
  const model = slotMap.get(target);
  if (!model || !model.online) return;
  const key = `${kind}:${target}`;
  if (testingTargets.has(key)) return;
  testingTargets.add(key);
  renderMap();
  try {
    if (kind === "twitch") await api.testTwitch(target);
    else await api.testPing(target);
    await refreshAll();
    const updated = getSlotMap().get(target);
    const ping = updated?.test?.ping;
    const tw = updated?.test?.twitch;
    if (kind === "ping" && ping?.ok) {
      toast(`${model.name} (${ping.loc}/${ping.colo}): ${ping.ttfbMs} мс${ping.mbps != null ? `, ${ping.mbps} Мбит/с` : ""}`, model.hex);
    } else if (kind === "twitch" && tw?.ok) {
      toast(`Twitch через ${model.name}: ${tw.verdict} (${tw.segMbps} Мбит/с)`, model.hex);
    } else {
      toast(`${model.name}: тест завершился с ошибкой`, "var(--bad)");
    }
  } finally {
    testingTargets.delete(key);
    if (activeView === "map") renderMap();
  }
}

async function updateLinkRoute(linkKey, nextTarget) {
  const slotMap = getSlotMap();
  const dest = nextTarget === "block"
    ? { name: "Заблокировать", hex: "var(--bad)" }
    : slotMap.get(nextTarget);
  if (!dest) return;

  if (linkKey === "__default__") {
    if (state.config.routingMode === "global" && nextTarget.startsWith("slot:")) {
      const nextSlotId = nextTarget.slice(5);
      if (state.config.globalSlotId === nextSlotId) return;
      await persistConfig((cfg) => { cfg.globalSlotId = nextSlotId; });
      toast(`Глобальный VPN → ${dest.name}`, dest.hex);
      return;
    }
    if (state.config.defaultTarget === nextTarget) return;
    await persistConfig((cfg) => { cfg.defaultTarget = nextTarget; });
    toast(`Остальной трафик → ${dest.name}`, dest.hex);
    return;
  }

  const [appId, subType, portStr] = linkKey.split(":");
  await persistConfig((cfg) => {
    const app = cfg.apps.find((a) => a.id === appId);
    if (!app) return;
    if (subType === "port" && portStr) {
      const portNum = Number(portStr);
      const pr = (app.portRoutes || []).find((r) => r.port === portNum);
      if (pr) pr.target = nextTarget;
    } else {
      app.target = nextTarget;
    }
  });
  const appObj = (state.snapshot?.apps || state.config?.apps || []).find((a) => a.id === appId);
  const label = subType === "port" ? `${appObj?.name || appId} :${portStr}` : (appObj?.name || appId);
  const suffix = state.config.routingMode === "global" ? " (для Split)" : "";
  toast(`${label} → ${dest.name}${suffix}`, dest.hex);
}

async function updateMultipleAppsRoute(appIds, nextTarget) {
  const ids = [...new Set((appIds || []).filter((id) => id && id !== "__default__"))];
  if (!ids.length) return;
  const slotMap = getSlotMap();
  const dest = nextTarget === "block"
    ? { name: "Заблокировать", hex: "var(--bad)" }
    : slotMap.get(nextTarget);
  if (!dest) return;

  let changed = 0;
  await persistConfig((cfg) => {
    for (const id of ids) {
      const app = cfg.apps.find((a) => a.id === id);
      if (!app) continue;
      if (app.target !== nextTarget) {
        app.target = nextTarget;
        changed += 1;
      }
    }
    if (changed === 0) return false;
  });
  const suffix = state.config.routingMode === "global" ? " (для Split)" : "";
  if (changed === 0) {
    toast(`Уже направлено → ${dest.name}${suffix}`, dest.hex);
    return;
  }
  toast(`${changed} ${plural(changed, "приложение", "приложения", "приложений")} → ${dest.name}${suffix}`, dest.hex);
}

async function setRoutingMode(nextMode, slotIdOverride = null) {
  if (nextMode === "global") {
    const slots = getConfigSlots();
    if (slots.length === 0) {
      toast("Сначала добавьте хотя бы один VPN-слот", "var(--warn)");
      openVpnModal();
      return;
    }
    const targetSlotId = slotIdOverride || (getSlotById(state.config.globalSlotId)?.id) || slots[0].id;
    const sl = getSlotById(targetSlotId);
    await persistConfig((cfg) => {
      cfg.routingMode = "global";
      cfg.globalSlotId = targetSlotId;
    });
    toast(`Глобальный режим → ${sl?.name || "VPN"}`, sl?.color || "var(--c-copper)");
  } else {
    if (state.config.routingMode === "split") return;
    await persistConfig((cfg) => { cfg.routingMode = "split"; });
    toast("Режим «По правилам» (Split) включён", "var(--ok)");
  }
}

// --- Header & Status Bar ---
function renderHeaderAndStatus() {
  if (!state.config) return;
  const mode = state.router.mode || "monitor";
  const rMode = state.config.routingMode || "split";

  $$(".rmode button").forEach((b) => {
    const on = b.dataset.rmode === rMode;
    b.classList.toggle("is-on", on);
    b.setAttribute("aria-checked", String(on));
  });

  $$(".mode button").forEach((b) => {
    const on = b.dataset.mode === mode;
    b.classList.toggle("is-on", on);
    b.setAttribute("aria-checked", String(on));
  });
  $("#tunLockTag").hidden = state.isAdmin;

  const vpnsCountStr = String(getSources().length);
  if (vpnsCountStr !== lastHeaderCache.vpnsCount) {
    lastHeaderCache.vpnsCount = vpnsCountStr;
    $("#vpnsCount").textContent = vpnsCountStr;
  }
  const rulesCountStr = String((state.config.presets || []).length);
  if (rulesCountStr !== lastHeaderCache.rulesCount) {
    lastHeaderCache.rulesCount = rulesCountStr;
    $("#rulesCount").textContent = rulesCountStr;
  }
  const liveN = (state.liveConnections || []).length;
  const connsCountStr = String(liveN);
  if (connsCountStr !== lastHeaderCache.connsCount) {
    lastHeaderCache.connsCount = connsCountStr;
    $("#connsCount").textContent = connsCountStr;
  }

  const modeLabel = {
    tun: "TUN · перехват игр и приложений",
    proxy: `Proxy · 127.0.0.1:${state.config.routerPort}`,
    monitor: "Выкл · только мониторинг"
  }[mode] || mode;

  const sbMode = $("#sbMode");
  sbMode.classList.toggle("active", mode !== "monitor");
  const sbModeHtml = `<i></i>${esc(modeLabel)}`;
  if (sbModeHtml !== lastHeaderCache.sbModeHtml) {
    lastHeaderCache.sbModeHtml = sbModeHtml;
    sbMode.innerHTML = sbModeHtml;
  }

  const slots = buildSlotModels();
  const slotMap = new Map(slots.map((s) => [s.id, s]));
  const globalOverview = getGlobalRulesOverview(state.config, slots);

  // App-wide Global Mode banner (visible on ALL tabs)
  const gSlotModel = rMode === "global" ? slotMap.get(`slot:${state.config.globalSlotId}`) : null;
  const nextBannerKey = [
    rMode,
    state.config.globalSlotId || "",
    gSlotModel?.name || "",
    gSlotModel?.hex || "",
    globalOverview.globalDirectPresets.length
  ].join("|");
  if (nextBannerKey !== lastHeaderCache.globalBannerKey) {
    lastHeaderCache.globalBannerKey = nextBannerKey;
    renderGlobalBannerState({
      bannerEl: $("#globalBanner"),
      dotEl: $("#globalBannerDot"),
      slotEl: $("#globalBannerSlot"),
      detailEl: $("#globalBannerDetail"),
      config: state.config,
      slots
    });
  }

  const sbRouting = $("#sbRouting");
  let nextRoutingHtml = "";
  let nextRoutingClass = "";
  if (rMode === "global") {
    const gSlot = slotMap.get(`slot:${state.config.globalSlotId}`);
    nextRoutingHtml = `<i class="sb-led" aria-hidden="true"></i>Глобально → ${esc(gSlot ? gSlot.name : "—")}`;
    nextRoutingClass = "is-global";
  } else if (globalOverview.forceSlots.length > 0) {
    const fn = globalOverview.forceSlots.length;
    nextRoutingHtml = `<i class="sb-led" aria-hidden="true"></i>По правилам · Глоб. ПК (${fn} ${plural(fn, "слот", "слота", "слотов")})`;
    nextRoutingClass = "has-force";
  } else {
    nextRoutingHtml = "Режим: По правилам";
    nextRoutingClass = "";
  }
  if (nextRoutingHtml !== lastHeaderCache.sbRoutingHtml || nextRoutingClass !== lastHeaderCache.sbRoutingClass) {
    lastHeaderCache.sbRoutingHtml = nextRoutingHtml;
    lastHeaderCache.sbRoutingClass = nextRoutingClass;
    if (nextRoutingClass) sbRouting.innerHTML = nextRoutingHtml;
    else sbRouting.textContent = nextRoutingHtml;
    sbRouting.classList.toggle("is-global", nextRoutingClass === "is-global");
    sbRouting.classList.toggle("has-force", nextRoutingClass === "has-force");
  }

  const sp = state.snapshot?.systemProxy;
  const sysProxyTxt = sp?.enabled ? `System Proxy → ${sp.server}` : "System Proxy: выкл";
  if (sysProxyTxt !== lastHeaderCache.sbSysProxy) {
    lastHeaderCache.sbSysProxy = sysProxyTxt;
    $("#sbSysProxy").textContent = sysProxyTxt;
  }

  const defTarget = getEffectiveDefaultTarget(slotMap);
  const defModel = slotMap.get(defTarget) || { name: "Напрямую" };
  const defTxt = `Остальное → ${defModel.name}`;
  if (defTxt !== lastHeaderCache.sbDefault) {
    lastHeaderCache.sbDefault = defTxt;
    $("#sbDefault").textContent = defTxt;
  }
  const connsTxt = `${liveN} ${plural(liveN, "соединение", "соединения", "соединений")}`;
  if (connsTxt !== lastHeaderCache.sbConns) {
    lastHeaderCache.sbConns = connsTxt;
    $("#sbConns").textContent = connsTxt;
  }
  const updTxt = state.snapshot?.timestamp
    ? new Date(state.snapshot.timestamp).toLocaleTimeString("ru-RU")
    : "—";
  if (updTxt !== lastHeaderCache.sbUpdated) {
    lastHeaderCache.sbUpdated = updTxt;
    $("#sbUpdated").textContent = updTxt;
  }

  if (state.router.lastError) {
    showError(state.router.lastError);
  } else if (mode !== "monitor" && !$("#errorBanner").hidden) {
    showError("");
  }
}

function renderVisible({ forceRules = false, forceVpns = false } = {}) {
  if (!state.config) return;
  renderHeaderAndStatus();
  if (activeView === "map") {
    renderMap();
  } else if (activeView === "vpns") {
    if (vpnsSubpage === "probe") {
      renderProbeTab();
    } else {
      renderVpnsTab({ forceDetail: forceVpns });
      renderProbeTabChrome();
    }
  } else if (activeView === "rules") {
    renderRulesSidebar();
    if (forceRules || !$("#rulesEditor").children.length) {
      renderRulesEditor();
    }
  } else if (activeView === "conns") {
    renderConnectionsTab();
  }
}

// =============================================================================
// TAB 1: КАРТА (2-Column Patch Panel + Right Inspector)
// =============================================================================
function renderMap() {
  if (!state.config) return;
  const slots = buildSlotModels();
  const slotMap = new Map(slots.map((s) => [s.id, s]));
  const vpnSlots = slots.filter((s) => !s.isDirect);
  const isGlobal = state.config.routingMode === "global";
  const presetsById = new Map((state.config.presets || []).map((p) => [p.id, p]));
  const globalDirectCount = (state.config.presets || []).filter((p) => p.globalDirect).length;

  $("#board").classList.toggle("is-global-mode", isGlobal);

  const allApps = getSortedApps(slots);
  const apps = hideInactiveApps ? allApps.filter((a) => a.running) : allApps;
  const hiddenCount = allApps.length - apps.length;

  const allLinks = getAllLinks(slotMap, apps);
  const slotActCtx = getSlotActivityContext(slots, slotMap, allLinks, isGlobal);
  const visibleSlots = hideInactiveSlots ? slots.filter((s) => isSlotActiveOnMap(s, slotActCtx)) : slots;
  const visibleVpnSlots = visibleSlots.filter((s) => !s.isDirect);
  const hiddenSlotsCount = vpnSlots.length - visibleVpnSlots.length;

  if (sel?.kind === "app" && sel.id !== "__default__" && !apps.some((a) => a.id === sel.id)) {
    sel = null;
    inspectedProc = null;
  }
  if (sel?.kind === "slot" && !visibleSlots.some((s) => s.id === sel.id)) {
    sel = null;
  }

  const visibleAppIds = new Set(apps.map((a) => a.id));
  for (const id of [...selectedAppIds]) {
    if (!visibleAppIds.has(id)) selectedAppIds.delete(id);
  }
  if (selectedAppIds.size === 1) {
    const onlyId = [...selectedAppIds][0];
    selectedAppIds.clear();
    sel = { kind: "app", id: onlyId };
    lastSelectedAppId = onlyId;
  }

  const S = getSelectionSets(allLinks);

  const hideBtn = $("#btnHideInactive");
  if (hideBtn) {
    hideBtn.classList.toggle("is-on", hideInactiveApps);
    hideBtn.setAttribute("aria-pressed", String(hideInactiveApps));
    hideBtn.title = hideInactiveApps
      ? `Показать все приложения (скрыто неактивных: ${hiddenCount})`
      : "Скрыть не запущенные приложения";
  }

  const hideSlotsBtn = $("#btnHideInactiveSlots");
  if (hideSlotsBtn) {
    hideSlotsBtn.classList.toggle("is-on", hideInactiveSlots);
    hideSlotsBtn.setAttribute("aria-pressed", String(hideInactiveSlots));
    hideSlotsBtn.title = hideInactiveSlots
      ? `Показать все VPN-профили (скрыто неактивных: ${hiddenSlotsCount})`
      : "Скрыть неиспользуемые VPN-профили";
  }

  // Live connections count by process
  const liveByProc = new Map();
  for (const c of state.liveConnections || []) {
    const k = String(c.process || "").toLowerCase();
    liveByProc.set(k, (liveByProc.get(k) || 0) + 1);
  }

  // Column 1: Apps
  let appsHtml = apps.map((a) => {
    const splits = Array.isArray(a.portRoutes) ? a.portRoutes : [];
    const liveCount = (a.processes || []).reduce((sum, p) => sum + (liveByProc.get(p.toLowerCase()) || 0), 0);
    const sockCount = liveCount || a.totalSockets || 0;
    const sub = a.running
      ? (sockCount > 0 ? `${a.kind === "game" ? "В игре" : "Запущено"} · ${sockCount} ${plural(sockCount, "сокет", "сокета", "сокетов")}` : "Запущено")
      : "Не запущено";
    const cls = [
      "card", "app",
      !a.running ? "offline" : "",
      splits.length ? "split" : "",
      (sel?.kind === "app" && sel.id === a.id) || selectedAppIds.has(a.id) ? "is-sel" : "",
      S?.apps.has(a.id) ? "on-route" : ""
    ].filter(Boolean).join(" ");

    const row = `<div class="app-row">
      ${appTileHtml(a, state.appIcons, esc, appMark)}
      <div style="min-width:0;flex:1">
        <div class="nm">${esc(a.name)}</div>
        <div class="sub">${esc(sub)}</div>
      </div>
      <i class="live-dot" title="${a.running ? "Запущено" : "Не запущено"}"></i>
    </div>`;

    if (splits.length > 0) {
      const lanesHtml = splits.map((pr) => {
        const effTarget = isGlobal ? getEffectiveDefaultTarget(slotMap) : pr.target;
        const dst = slotMap.get(effTarget) || slotMap.get("direct");
        return `<div class="lane">
          <span class="lane-port">:${pr.port}</span>
          <span class="lane-label">${esc(pr.label)}</span>
          <button class="jack" type="button" data-key="${esc(a.id)}:port:${pr.port}" style="--c:${dst.hex}" aria-label="${esc(a.name)} :${pr.port} → ${esc(dst.name)}"></button>
        </div>`;
      }).join("");
      const restTarget = isGlobal ? getEffectiveDefaultTarget(slotMap) : a.target;
      const restDst = slotMap.get(restTarget) || slotMap.get("direct");
      const restLane = `<div class="lane">
        <span class="lane-port any">все</span>
        <span class="lane-label">Остальной трафик</span>
        <button class="jack" type="button" data-key="${esc(a.id)}:rest" style="--c:${restDst.hex}" aria-label="${esc(a.name)} остальное → ${esc(restDst.name)}"></button>
      </div>`;
      return `<article class="${cls}" data-app="${esc(a.id)}" tabindex="0">${row}${lanesHtml}${restLane}</article>`;
    }

    const effTarget = isGlobal ? getEffectiveDefaultTarget(slotMap) : a.target;
    const dst = a.target === "block" && !isGlobal
      ? { name: "Block", hex: "var(--bad)" }
      : (slotMap.get(effTarget) || slotMap.get("direct"));

    return `<article class="${cls}" data-app="${esc(a.id)}" tabindex="0">${row}
      <button class="jack" type="button" data-key="${esc(a.id)}" style="--c:${dst.hex}" aria-label="${esc(a.name)} → ${esc(dst.name)}"></button>
    </article>`;
  }).join("");

  // Bottom catch-all card
  const defTarget = getEffectiveDefaultTarget(slotMap);
  const defDst = slotMap.get(defTarget) || slotMap.get("direct");
  const defCls = [
    "card", "app", "catchall",
    sel?.kind === "app" && sel.id === "__default__" ? "is-sel" : "",
    S?.apps.has("__default__") ? "on-route" : ""
  ].filter(Boolean).join(" ");
  appsHtml += `<article class="${defCls}" data-app="__default__" tabindex="0">
    <div class="app-row">
      <span class="tile">∗</span>
      <div style="min-width:0;flex:1">
        <div class="nm">Остальной трафик</div>
        <div class="sub">${isGlobal ? "Глобальный режим" : "Маршрут по умолчанию"}</div>
      </div>
    </div>
    <button class="jack" type="button" data-key="__default__" style="--c:${defDst.hex}" aria-label="Остальной трафик → ${esc(defDst.name)}"></button>
  </article>`;

  if (hideInactiveApps && hiddenCount > 0) {
    appsHtml += `<button type="button" class="hidden-apps-bar" id="btnShowHiddenApps" title="Показать скрытые неактивные приложения">
      <span>Скрыто неактивных: ${hiddenCount}</span>
      <b>Показать</b>
    </button>`;
  }

  const appsChanged = appsHtml !== lastAppsHtml;
  if (appsChanged) {
    lastAppsHtml = appsHtml;
    $("#appsList").innerHTML = appsHtml;
  }
  const nextAppsN = hideInactiveApps && hiddenCount > 0 ? `${apps.length}/${allApps.length}` : String(allApps.length);
  if ($("#appsN").textContent !== nextAppsN) $("#appsN").textContent = nextAppsN;

  // Column 2: Merged VPN Slots + Exit metrics + Direct
  let slotsHtml = "";

  if (vpnSlots.length === 0) {
    slotsHtml += `<div class="card empty-cta-card">
      <h4>Нет добавленных VPN</h4>
      <p>Вставьте ссылку подписки или ключ (<code>vless://</code>, <code>hy2://</code>, <code>trojan://</code>) — встроенный движок сразу поднимет слот на Карте.</p>
      <button type="button" class="btn primary sm" id="btnEmptyAddVpn">+ Добавить VPN / Подписку</button>
    </div>`;
  }

  for (const s of visibleSlots) {
    const plugged = allLinks.filter((l) => l.slotTarget === s.id).length;
    const sockCount = Math.max(4, Math.min(7, plugged + 1));
    const gap = sockCount <= 5 ? 8 : 4;
    const ping = s.test?.ping;
    const pingBusy = testingTargets.has(`ping:${s.target}`);
    const isSlotGlobal = !s.isDirect && isGlobal && state.config.globalSlotId === s.slotId;

    const fb = s.fallback || getDefaultSlotFallback();
    const fbSt = s.fbState;
    const isFallbackActive = Boolean(!s.isDirect && fbSt?.inFallback);
    const forceSummary = !s.isDirect ? getSlotForceSummary(s, presetsById) : null;

    const cls = [
      "card", "slot-card",
      s.isDirect ? "direct-card" : "",
      isSlotGlobal ? "is-global" : "",
      forceSummary?.active ? "has-force-rules" : "",
      isFallbackActive ? "is-fallback" : "",
      sel?.kind === "slot" && sel.id === s.id ? "is-sel" : "",
      S?.slots.has(s.id) ? "on-route" : ""
    ].filter(Boolean).join(" ");

    if (s.isDirect) {
      const cc = ping?.ok ? ping.loc : "RU";
      slotsHtml += `<article class="${cls}" data-slot="direct" style="--c:${s.hex}" tabindex="0">
        <div class="sockets" style="--sg:${gap}px">${'<span class="socket"></span>'.repeat(sockCount)}</div>
        <div class="sl-r1">
          <span class="sl-dot" style="background:var(--c-direct)"></span>
          <div style="min-width:0;flex:1">
            <div class="sl-name">→ Напрямую</div>
            <div class="sub">${esc(s.subtitle)}</div>
          </div>
          ${renderDirectGlobalBadgeHtml(globalDirectCount, esc)}
          <span class="sl-plugged">${plugged} ${plural(plugged, "маршрут", "маршрута", "маршрутов")}</span>
        </div>
        <div class="sl-r3">
          <span class="cc">${esc(cc)}</span>
          <div class="sl-metrics">
            ${ping?.ok
              ? `<span class="sl-metric ${latClass(ping.ttfbMs)}">${ping.ttfbMs}<small>мс</small></span>`
              : `<span class="sl-metric none">${ping ? "ошибка" : "— мс"}</span>`}
            ${ping?.ok && ping.mbps != null
              ? `<span class="sl-metric">${ping.mbps}<small>Мбит/с</small></span>`
              : `<span class="sl-metric none">— Мбит/с</span>`}
          </div>
          <button class="mini ${pingBusy ? "busy" : ""}" type="button" data-test="ping" data-target="direct">
            <svg viewBox="0 0 8 8"><path d="M1 0l7 4-7 4z" fill="currentColor"/></svg>
            <span>${pingBusy ? "Пинг…" : "Пинг"}</span>
          </button>
        </div>
      </article>`;
      continue;
    }

    // Multi-server selector or single server pill
    let serverControlHtml = "";
    if (s.servers.length > 1) {
      const opts = [
        `<option value="__auto__" ${s.selectedServerId === "__auto__" ? "selected" : ""}>⚡ Авто (быстрейший)</option>`,
        ...s.servers.map((srv) => {
          const pStr = srv.ping?.ok ? ` · ${srv.ping.ms} мс` : (srv.ping && !srv.ping.ok ? " · err" : "");
          return `<option value="${esc(srv.id)}" ${s.selectedServerId === srv.id ? "selected" : ""}>${esc(srv.name)}${esc(pStr)}</option>`;
        })
      ].join("");
      serverControlHtml = `<select class="slot-srv-sel" data-slot-server="${esc(s.slotId)}" title="Выбрать сервер для слота">${opts}</select>`;
    } else {
      serverControlHtml = `<div class="slot-srv-pill" title="${esc(s.activeServerName)}">
        ${s.activeProtocol ? `<span class="proto-tag">${esc(s.activeProtocol)}</span>` : ""}
        <span>${esc(s.activeServerName)}</span>
      </div>`;
    }

    const cc = ping?.ok ? ping.loc : "--";
    const rulesModeHint = s.routing?.mode === "only" ? "только" : "";

    let fbPillHtml = "";
    let fbBannerHtml = "";
    const effectiveFbSteps = getEffectiveFallbackSteps(s, vpnSlots);
    if (fb.enabled && effectiveFbSteps.length > 0) {
      if (fbSt?.inFallback) {
        fbPillHtml = `<span class="sl-fb-pill active" title="Активен авто-резерв: ${esc(fbSt.activeLabel || "")}">⚡ Резерв</span>`;
        const recTxt = fbSt.primaryOkCount > 0
          ? `возврат ${fbSt.primaryOkCount}/${fb.recoverThreshold}`
          : "проверяю осн.";
        fbBannerHtml = `<div class="sl-fb-banner active">
          <span>⚡ Резерв → <b>${esc(fbSt.activeLabel || "—")}</b>${fbSt.lastActiveMs ? ` · ${fbSt.lastActiveMs} мс` : ""}</span>
          <span class="sl-fb-sub">${esc(recTxt)}</span>
        </div>`;
      } else if (fbSt?.failCount > 0) {
        fbPillHtml = `<span class="sl-fb-pill warn" title="Основной не отвечает (${fbSt.failCount}/${fb.failThreshold})">⚠ ${fbSt.failCount}/${fb.failThreshold}</span>`;
        fbBannerHtml = `<div class="sl-fb-banner warn">
          <span>⚠ Основной не отвечает (${fbSt.failCount}/${fb.failThreshold})</span>
          <span class="sl-fb-sub">${fbSt.lastError ? esc(fbSt.lastError.slice(0, 26)) : ""}</span>
        </div>`;
      } else {
        const msTip = fbSt?.lastPrimaryMs ? ` · осн. ${fbSt.lastPrimaryMs} мс` : "";
        fbPillHtml = `<span class="sl-fb-pill" title="Авто-резерв: ${effectiveFbSteps.length} шаг., каждые ${fb.intervalSec}с${esc(msTip)}">🛡 ${effectiveFbSteps.length}</span>`;
      }
    }

    // Slim subscription footer
    let metaHtml = "";
    if (s.warning) {
      metaHtml = `<div class="sl-meta warn" title="${esc(s.warning)}">⚠ ${esc(s.warning)}</div>`;
    } else if (s.meta?.total > 0 || s.meta?.expire > 0) {
      const used = (s.meta.upload || 0) + (s.meta.download || 0);
      const pct = s.meta.total > 0 ? Math.min(100, Math.round((used / s.meta.total) * 100)) : 0;
      const expStr = s.meta.expire > 0 ? `до ${formatDate(s.meta.expire)}` : "";
      metaHtml = `<div class="sl-meta">
        ${s.meta.total > 0 ? `<span>${formatBytes(used)} / ${formatBytes(s.meta.total)}</span><span class="tbar"><i style="width:${pct}%"></i></span>` : ""}
        ${expStr ? `<span>${esc(expStr)}</span>` : ""}
      </div>`;
    }

    const globalRibbonHtml = renderSlotGlobalRibbonHtml({
      isSlotGlobal,
      forceSummary,
      isGlobalMode: isGlobal,
      slotId: s.slotId,
      esc
    });

    slotsHtml += `<article class="${cls}" data-slot="${esc(s.id)}" style="--c:${s.hex}" tabindex="0">
      <div class="sockets" style="--sg:${gap}px">${'<span class="socket"></span>'.repeat(sockCount)}</div>
      ${globalRibbonHtml}
      <div class="sl-r1">
        <span class="sl-dot"></span>
        <span class="sl-name" title="${esc(s.name)}">${esc(s.name)}</span>
        ${s.isCopy ? `<span class="sl-tag">копия</span>` : ""}
        ${s.localPort ? `<button type="button" class="sl-port ${state.router.mode !== "monitor" ? "live" : ""}" data-copy-port="${s.localPort}" title="Локальный HTTP/SOCKS5 порт этого профиля (клик скопирует http://127.0.0.1:${s.localPort})">:${s.localPort}</button>` : ""}
        ${s.routing?.bypassTorrents ? `<span class="sl-p2p-pill" title="Торренты (BitTorrent и торрент-клиенты) идут Напрямую в обход этого VPN">Без P2P</span>` : ""}
        ${fbPillHtml}
        <div class="sl-r1-acts">
          <button type="button" class="sl-btn" data-dup-slot="${esc(s.slotId)}" title="Создать дубликат этого VPN-слота на Карте">⧉ Дубл.</button>
          <button type="button" class="sl-btn ${isSlotGlobal ? "is-global" : ""}" data-global-slot="${esc(s.slotId)}" title="${isSlotGlobal ? "Вернуться в режим «По правилам»" : "Направить весь трафик ПК через этот слот"}">
            ${isSlotGlobal ? "GLOBAL" : "Глобально"}
          </button>
        </div>
      </div>

      <div class="sl-r2">
        ${serverControlHtml}
        <button type="button" class="sl-rules-btn ${s.ruleCount > 0 ? "has-rules" : ""}" data-slot-rules="${esc(s.slotId)}" title="Настроить правила обхода и фильтрации этого слота">
          ⚙ Правила${rulesModeHint ? ` · ${rulesModeHint}` : ""}${s.ruleCount > 0 ? `<span class="rb-cnt">${s.ruleCount}</span>` : ""}
        </button>
      </div>

      <div class="sl-r3">
        <span class="cc">${esc(cc)}</span>
        <div class="sl-metrics">
          ${ping?.ok
            ? `<span class="sl-metric ${latClass(ping.ttfbMs)}">${ping.ttfbMs}<small>мс</small></span>`
            : `<span class="sl-metric none">${ping ? "ошибка" : (s.online ? "— мс" : "офлайн")}</span>`}
          ${ping?.ok && ping.mbps != null
            ? `<span class="sl-metric">${ping.mbps}<small>Мбит/с</small></span>`
            : `<span class="sl-metric none">— Мбит/с</span>`}
          <span class="sl-plugged">${plugged} ${plural(plugged, "штекер", "штекера", "штекеров")}</span>
        </div>
        <button class="mini ${pingBusy ? "busy" : ""}" type="button" data-test="ping" data-target="${esc(s.target)}" ${!s.online ? "disabled" : ""}>
          <svg viewBox="0 0 8 8"><path d="M1 0l7 4-7 4z" fill="currentColor"/></svg>
          <span>${pingBusy ? "Пинг…" : "Пинг"}</span>
        </button>
      </div>
      ${fbBannerHtml}
      ${metaHtml}
    </article>`;
  }

  if (hideInactiveSlots && hiddenSlotsCount > 0) {
    slotsHtml += `<button type="button" class="hidden-apps-bar" id="btnShowHiddenSlots" title="Показать скрытые неактивные VPN-профили">
      <span>Скрыто неактивных VPN: ${hiddenSlotsCount}</span>
      <b>Показать</b>
    </button>`;
  }

  const slotsChanged = slotsHtml !== lastSlotsHtml;
  if (slotsChanged) {
    lastSlotsHtml = slotsHtml;
    $("#slotsList").innerHTML = slotsHtml;
  }
  const nextSlotsN = hideInactiveSlots && hiddenSlotsCount > 0
    ? `${visibleVpnSlots.length}/${vpnSlots.length}`
    : String(vpnSlots.length);
  if ($("#slotsN").textContent !== nextSlotsN) $("#slotsN").textContent = nextSlotsN;
  const rpBtn = $("#btnCopyRouterPort");
  if (rpBtn) {
    const rp = state.config.routerPort || 10800;
    const rpTxt = `:${rp}`;
    if (rpBtn.textContent !== rpTxt) rpBtn.textContent = rpTxt;
    rpBtn.dataset.copyPort = String(rp);
    rpBtn.classList.toggle("live", state.router.mode !== "monitor");
    rpBtn.title = `Общий порт роутера http://127.0.0.1:${rp} (клик скопирует)`;
  }

  $("#board").classList.toggle("has-sel", Boolean(sel) || selectedAppIds.size > 0);
  renderMultiSelectBar(slots);
  renderHint();
  renderInspector();

  const cableStateKey = [
    state.router.mode || "monitor",
    isGlobal ? "g" : "s",
    sel ? `${sel.kind}:${sel.id}` : "",
    [...selectedAppIds].sort().join(","),
    allLinks.map((l) => `${l.key}->${l.slotTarget}:${l.app.running ? 1 : 0}:${l.app.kind || ""}`).join("|")
  ].join("#");
  if (appsChanged || slotsChanged || cableStateKey !== lastCableStateKey || !lastCablesHtml) {
    lastCableStateKey = cableStateKey;
    requestAnimationFrame(() => drawCables());
  }
  if (bootReady && isWindowActive() && scheduledPollIntervalMs !== getPollIntervalMs()) {
    scheduleNextPoll();
  }
}

function renderMultiSelectBar(slots = buildSlotModels()) {
  const bar = $("#multiSelectBar");
  if (!bar) return;
  const count = selectedAppIds.size;
  if (count <= 1) {
    if (!bar.hidden || bar.dataset.count !== "0") {
      bar.hidden = true;
      bar.dataset.count = "0";
      bar.innerHTML = "";
      lastMultiSelectHtml = "";
    }
    return;
  }

  // Avoid disrupting an open dropdown during background poll refresh
  if (document.activeElement?.id === "multiRouteSelect" && !bar.hidden && bar.dataset.count === String(count)) {
    return;
  }

  const vpnSlots = slots.filter((s) => !s.isDirect);
  const onlineVpns = vpnSlots.filter((s) => s.online);
  const quickVpns = (onlineVpns.length > 0 ? onlineVpns : vpnSlots).slice(0, 3);

  const chipsHtml = [
    ...quickVpns.map((s) =>
      `<button type="button" class="msb-chip" data-multi-route="${esc(s.id)}" style="--c:${s.hex}" title="Перевести выбранные в ${esc(s.name)}"><i></i><span>${esc(s.name)}</span></button>`
    ),
    `<button type="button" class="msb-chip is-direct" data-multi-route="direct" style="--c:var(--c-direct)" title="Перевести выбранные Напрямую"><i></i><span>Напрямую</span></button>`
  ].join("");

  const nextHtml = `
    <span class="msb-count">Выбрано: <b>${count}</b></span>
    <div class="msb-chips">${chipsHtml}</div>
    <select class="sel plain msb-select" id="multiRouteSelect" aria-label="Перевести выбранные приложения в маршрут">
      <option value="" selected disabled>Перевести в…</option>
      ${routeOptionsHtml("", true)}
    </select>
    <span class="msb-sep" aria-hidden="true"></span>
    <button type="button" class="btn sm msb-btn" id="btnMultiResetConns" title="Сбросить активные соединения выбранных приложений">Сбросить сокеты</button>
    <button type="button" class="btn sm danger msb-btn" id="btnMultiDelete" title="Удалить выбранные приложения с карты">Удалить</button>
    <button type="button" class="ico msb-close" id="btnMultiClear" title="Снять выделение (Esc)" aria-label="Снять выделение">✕</button>
  `;
  bar.dataset.count = String(count);
  if (nextHtml !== lastMultiSelectHtml) {
    lastMultiSelectHtml = nextHtml;
    bar.innerHTML = nextHtml;
  }
  bar.hidden = false;
}

function renderHint() {
  const mode = state.router.mode || "monitor";
  const rMode = state.config?.routingMode || "split";
  const nextHtml = rMode === "global"
    ? "<b>Глобальный режим:</b> весь трафик идёт через выбранный VPN-слот с учётом его правил обхода"
    : ({
        tun: "<b>Тяните любой конец кабеля</b> между приложением и VPN · <b>рамка на фоне</b> — выбор нескольких приложений",
        proxy: "<b>Proxy:</b> тяните любой конец кабеля или выделите несколько рамкой; для игр и портов включите TUN",
        monitor: "<b>Выкл (мониторинг):</b> тяните любой конец кабеля или выделите несколько рамкой — включите Proxy или TUN"
      }[mode] || "");
  if (nextHtml === lastHintHtml) return;
  lastHintHtml = nextHtml;
  $("#hint").innerHTML = nextHtml;
}

// --- SVG Catenary Patch Cables ---
function cablePath(a, b) {
  const dx = Math.max(54, (b.x - a.x) * 0.44);
  const sag = Math.min(46, 8 + Math.abs(b.y - a.y) * 0.065 + Math.max(0, b.x - a.x) * 0.05);
  return {
    d: `M${a.x},${a.y} C${a.x + dx},${a.y + sag} ${b.x - dx},${b.y + sag} ${b.x},${b.y}`,
    c1: { x: a.x + dx, y: a.y + sag },
    c2: { x: b.x - dx, y: b.y + sag }
  };
}

function plugSvg(s) {
  return `<g class="plug">
    <rect class="plug-boot" x="${s.x - 27}" y="${s.y - 5.5}" width="15" height="11" rx="3"/>
    <line class="plug-rib" x1="${s.x - 23}" y1="${s.y - 5}" x2="${s.x - 23}" y2="${s.y + 5}"/>
    <line class="plug-rib" x1="${s.x - 19}" y1="${s.y - 5}" x2="${s.x - 19}" y2="${s.y + 5}"/>
    <rect class="plug-sleeve" x="${s.x - 12.5}" y="${s.y - 3.5}" width="9" height="7" rx="1"/>
    <circle class="plug-tip" cx="${s.x - 2.5}" cy="${s.y}" r="3"/>
  </g>`;
}

function cableG(a, s, color, cls, key, fd, slotId = "") {
  const end = { x: s.x - 26, y: s.y };
  const { d } = cablePath(a, end);
  return `<g class="cable ${cls}" ${key ? `data-key="${esc(key)}"` : ""} style="--c:${color};--fd:${fd}s">
    <path class="c-shadow" d="${d}"/>
    <path class="c-core" d="${d}"/>
    <path class="c-sheen" d="${d}"/>
    <path class="c-flow" d="${d}"/>
    <g class="plug-handle" data-key="${esc(key || "")}" data-slot="${esc(slotId || "")}">
      <rect class="plug-hit" x="${s.x - 34}" y="${s.y - 12}" width="44" height="24" rx="6" />
      ${plugSvg(s)}
    </g>
  </g>`;
}

function drawCables() {
  const board = $("#board");
  if (!board || activeView !== "map" || !state.config) return;
  const B = board.getBoundingClientRect();
  if (B.width < 10) return;

  const ctr = (el) => {
    const r = el.getBoundingClientRect();
    return { x: (r.left + r.right) / 2 - B.left, y: (r.top + r.bottom) / 2 - B.top };
  };

  const slots = buildSlotModels();
  const slotMap = new Map(slots.map((s) => [s.id, s]));
  const allLinks = getAllLinks(slotMap);
  const S = getSelectionSets(allLinks);
  const mode = state.router.mode || "monitor";

  const bySlot = new Map();
  for (const l of allLinks) {
    if (!bySlot.has(l.slotTarget)) bySlot.set(l.slotTarget, []);
    bySlot.get(l.slotTarget).push(l);
  }

  let html = "";

  for (const s of slots) {
    const arr = bySlot.get(s.id) || [];
    const resolved = [];
    for (const l of arr) {
      const jEl = $(`.jack[data-key="${CSS.escape(l.key)}"]`, board);
      if (!jEl) continue;
      resolved.push({ ...l, a: ctr(jEl) });
    }
    resolved.sort((x, y) => x.a.y - y.a.y);

    const sockEls = $$(`.slot-card[data-slot="${CSS.escape(s.id)}"] .socket`, board);
    if (!sockEls.length) continue;
    const off = Math.max(0, Math.floor((sockEls.length - resolved.length) / 2));

    resolved.forEach((l, i) => {
      const sockEl = sockEls[Math.min(sockEls.length - 1, i + off)];
      if (!sockEl) return;
      const sock = ctr(sockEl);
      let cls = "";
      if (!l.app.running && !l.app.catchall) cls = "off";
      else if (mode === "monitor" || (mode === "proxy" && l.app.kind === "game" && !s.isDirect)) cls = "idle";
      if (!s.online) cls = "off";
      if (S) cls += S.keys.has(l.key) ? " hot" : " dim";
      html += cableG(l.a, sock, s.hex, cls, l.key, l.app.kind === "game" ? 2.1 : 1.35, s.id);
    });
  }

  const nextCablesHtml = html + `<g class="temp" id="tempCable"></g>`;
  if (nextCablesHtml !== lastCablesHtml) {
    lastCablesHtml = nextCablesHtml;
    $("#cables").innerHTML = nextCablesHtml;
  }
  const labelsEl = $("#labels");
  if (labelsEl && labelsEl.childNodes.length > 0) labelsEl.innerHTML = "";
}

// --- Right Inspector (Slide-out Drawer) ---
const INSP_CLOSE_BTN_HTML = `<button type="button" class="insp-close" data-close-inspector title="Скрыть панель (Esc)" aria-label="Скрыть панель">✕</button>`;

function clearAllSelections({ restoreFocus = false } = {}) {
  const hadMulti = selectedAppIds.size > 0;
  selectedAppIds.clear();
  if (sel) {
    closeInspector({ restoreFocus });
  } else if (hadMulti) {
    renderMap();
  }
}

function closeInspector({ restoreFocus = false } = {}) {
  const el = $("#inspector");
  if (el && document.activeElement && el.contains(document.activeElement)) {
    document.activeElement.blur();
  }
  const trigger = lastInspectorTrigger || sel;
  lastInspectorTrigger = null;
  if (!sel) return;
  sel = null;
  inspectedProc = null;
  renderMap();
  if (restoreFocus && trigger) {
    const selector = trigger.kind === "app"
      ? `.card[data-app="${CSS.escape(trigger.id)}"]`
      : `.card[data-slot="${CSS.escape(trigger.id)}"]`;
    $(selector, board)?.focus();
  }
}

function setInspectorHtml(el, nextHtml) {
  if (nextHtml === lastInspectorHtml) return;
  lastInspectorHtml = nextHtml;
  el.innerHTML = nextHtml;
}

function renderInspector() {
  const el = $("#inspector");
  if (!el || !state.config) return;

  if (!sel) {
    el.classList.remove("is-open");
    el.setAttribute("aria-hidden", "true");
    return;
  }

  el.classList.add("is-open");
  el.setAttribute("aria-hidden", "false");

  // Preserve active inline slot editing if focused
  const activeEl = document.activeElement;
  if (
    activeEl &&
    el.contains(activeEl) &&
    (activeEl.id === "inspSlotNameInput" ||
      activeEl.id === "inspSlotPortInput" ||
      activeEl.classList.contains("fb-input") ||
      activeEl.id === "fbAddSelect")
  ) return;

  const slotMap = getSlotMap();

  // 1. App selected
  if (sel.kind === "app") {
    if (sel.id === "__default__") {
      const eff = getEffectiveDefaultTarget(slotMap);
      const dst = slotMap.get(eff) || slotMap.get("direct");
      const isGlobal = state.config.routingMode === "global";
      setInspectorHtml(el, `
        <div class="insp-head" style="--c:${dst.hex}">
          <div class="i-head">
            <span class="tile">∗</span>
            <div class="i-head-txt">
              <div class="i-title">Остальной трафик</div>
              <div class="i-sub">${isGlobal ? "Глобальный режим активен" : "Маршрут по умолчанию"}</div>
            </div>
            ${INSP_CLOSE_BTN_HTML}
          </div>
        </div>
        <div class="insp-scroll">
          <div class="i-sec">
            <h3>${isGlobal ? "Глобальный VPN-слот" : "Маршрут по умолчанию"}</h3>
            <div class="route-row">
              <span class="rr-label" style="grid-column:1/-1">${isGlobal ? "Весь трафик ПК идёт через этот слот" : "Всё, что не совпало с правилами и карточками"}</span>
              <span class="rr-sel" style="--c:${dst.hex}">
                <select class="sel" data-route-key="__default__">${routeOptionsHtml(dst.id)}</select>
              </span>
            </div>
          </div>
          <div class="i-sec"><p class="note">Тяните штекер от «Остальной трафик» на Карте или выберите выход выше.</p></div>
        </div>
      `);
      return;
    }

    const app = (state.snapshot?.apps || state.config?.apps || []).find((a) => a.id === sel.id);
    if (!app) { sel = null; renderInspector(); return; }

    const splits = Array.isArray(app.portRoutes) ? app.portRoutes : [];
    const splitSet = new Set(splits.map((pr) => pr.port));
    const insp = inspectedProc?.appId === app.id ? inspectedProc : null;
    const matchedPath = insp?.matchedPaths?.[0] || app.matchedPaths?.[0] || "";
    const appAccent = app.target === "block" ? "var(--bad)" : (slotMap.get(app.target)?.hex || "var(--c-direct)");

    let routesHtml = "";
    if (splits.length > 0) {
      routesHtml = splits.map((pr) => {
        const dst = slotMap.get(pr.target) || slotMap.get("direct");
        return `<div class="route-row">
          <span class="lane-port">:${pr.port}</span>
          <span class="rr-label">${esc(pr.label)}</span>
          <button type="button" class="ico" data-remove-split="${pr.port}" title="Убрать выделение порта">✕</button>
          <span class="rr-sel" style="--c:${dst.hex}">
            <select class="sel" data-route-key="${esc(app.id)}:port:${pr.port}">${routeOptionsHtml(dst.id)}</select>
          </span>
        </div>`;
      }).join("");
      const restDst = app.target === "block"
        ? { id: "block", hex: "var(--bad)" }
        : (slotMap.get(app.target) || slotMap.get("direct"));
      routesHtml += `<div class="route-row">
        <span class="lane-port any">все</span>
        <span class="rr-label">Остальной трафик</span>
        <span></span>
        <span class="rr-sel" style="--c:${restDst.hex}">
          <select class="sel" data-route-key="${esc(app.id)}:rest">${routeOptionsHtml(restDst.id, true)}</select>
        </span>
      </div>`;
    } else {
      const dst = app.target === "block"
        ? { id: "block", hex: "var(--bad)" }
        : (slotMap.get(app.target) || slotMap.get("direct"));
      routesHtml = `<div class="route-row">
        <span class="rr-label" style="grid-column:1/-1">Весь трафик приложения</span>
        <span class="rr-sel" style="--c:${dst.hex}">
          <select class="sel" data-route-key="${esc(app.id)}">${routeOptionsHtml(dst.id, true)}</select>
        </span>
      </div>`;
    }

    let socksHtml = `<div class="empty" style="padding:14px">Нажмите «Обновить» для сканирования сокетов</div>`;
    if (insp?.loading) {
      socksHtml = `<div class="empty" style="padding:14px">Сканирование сокетов…</div>`;
    } else if (insp) {
      if (!insp.osConnections?.length) {
        socksHtml = `<div class="empty" style="padding:14px">${app.running ? "Нет TCP-соединений за последние 3 мин." : "Запустите программу и нажмите «Обновить»."}</div>`;
      } else {
        socksHtml = insp.osConnections.slice(0, 20).map((c) => {
          const isSplit = splitSet.has(c.remotePort);
          const barColor = c.hintKind === "router" ? "var(--c-copper)" : c.hintKind === "web" ? "var(--c-cyan)" : "var(--line-2)";
          const stTxt = c.live ? c.state : `закрыт ${c.closedAgoSec}с назад`;
          const shortLabel = c.remotePort === 443 ? "HTTPS"
            : c.remotePort === 80 ? "HTTP"
            : c.remotePort === 53 ? "DNS"
            : c.remotePort === 22 ? "SSH"
            : `Порт ${c.remotePort}`;
          const actionBtn = (c.remoteAddr !== "127.0.0.1" && c.remoteAddr !== "::1")
            ? (isSplit
                ? `<button type="button" class="s-btn on" data-remove-split="${c.remotePort}">× :${c.remotePort}</button>`
                : `<button type="button" class="s-btn" data-add-split="${c.remotePort}" data-split-label="${esc(shortLabel)}">+ Порт</button>`)
            : "";
          return `<div class="sock ${c.live ? "" : "closed"}" style="--c:${barColor}">
            <span class="bar"></span>
            <div style="min-width:0">
              <div class="addr">${esc(c.remoteAddr)}:${c.remotePort}</div>
              <div class="what">${esc(c.hint)} · ${esc(stTxt)}</div>
            </div>
            ${actionBtn}
          </div>`;
        }).join("");
      }
    }

    setInspectorHtml(el, `
      <div class="insp-head" style="--c:${appAccent}">
        <div class="i-head">
          ${appTileHtml(app, state.appIcons, esc, appMark)}
          <div class="i-head-txt">
            <div class="i-title">${esc(app.name)}</div>
            <div class="i-sub">${esc(matchedPath || app.processes?.[0] || "")}</div>
          </div>
          ${INSP_CLOSE_BTN_HTML}
        </div>
        <div class="chips">
          <span class="chip ${app.running ? "" : "off"}"><i></i>${app.running ? `Активно (${app.totalSockets || 0} TCP)` : "Не запущено"}</span>
          <span class="chip">${esc(kindLabel(app.kind))}</span>
          ${app.kind === "game" && state.router.mode !== "tun" ? `<span class="chip warn"><i></i>Нужен TUN</span>` : ""}
        </div>
      </div>

      <div class="insp-scroll">
        ${renderAppInspectorGlobalNoticeHtml(state.config, [...slotMap.values()], esc)}
        <div class="i-sec">
          <h3>${splits.length ? "Разделение трафика" : "Маршрут"}</h3>
          ${routesHtml}
        </div>

        <div class="i-sec">
          <h3>
            Соединения (3 мин) <span class="n">${insp?.osConnections?.length || 0}</span>
            <span class="h-acts">
              <button type="button" class="btn sm ghost" id="btnClearProcConns" title="Очистить историю">Очистить</button>
              <button type="button" class="btn sm" id="btnRefreshProcConns" title="Обновить">Обновить</button>
            </span>
          </h3>
          <div class="sock-list">${socksHtml}</div>
        </div>

        <div class="i-sec">
          <details class="proc-details">
            <summary>Процессы и папка (${(app.processes || []).length} .exe${app.pathIncludes ? ` · ${esc(app.pathIncludes)}` : ""})</summary>
            <div class="proc-tags">
              ${(app.processes || []).map((p) => `<span class="proc-tag">${esc(p)}</span>`).join("")}
              ${app.pathIncludes ? `<span class="proc-tag" style="border-color:rgba(240,138,75,.5);color:#f6b286">папка: ${esc(app.pathIncludes)}</span>` : ""}
            </div>
          </details>
        </div>
      </div>

      <div class="insp-foot">
        <button type="button" class="btn sm" id="btnEditApp">Изменить</button>
        ${state.router.mode !== "monitor" ? `<button type="button" class="btn sm" id="btnResetAppConns">Сброс сокетов</button>` : ""}
        <button type="button" class="btn sm danger" id="btnDeleteApp" style="margin-left:auto">Удалить</button>
      </div>
    `);
    return;
  }

  // 2. Slot or Direct selected
  const s = slotMap.get(sel.id);
  if (!s) { sel = null; renderInspector(); return; }
  const ping = s.test?.ping;
  const tw = s.test?.twitch;
  const pingBusy = testingTargets.has(`ping:${s.target}`);
  const twBusy = testingTargets.has(`twitch:${s.target}`);
  const pluggedLinks = getAllLinks(slotMap).filter((l) => l.slotTarget === s.id);

  // Direct inspector
  if (s.isDirect) {
    const wg = state.snapshot?.wireguard;
    const wgList = Array.isArray(wg) ? wg : (wg?.interfaces || []);
    const globalDirectCount = (state.config.presets || []).filter((p) => p.globalDirect).length;

    setInspectorHtml(el, `
      <div class="insp-head" style="--c:var(--c-direct)">
        <div class="i-head">
          <span class="mark" style="--c:var(--c-direct)">→</span>
          <div class="i-head-txt">
            <div class="i-title">Напрямую</div>
            <div class="i-sub">Провайдер / локальная сеть</div>
          </div>
          ${INSP_CLOSE_BTN_HTML}
        </div>
        <div class="chips">
          <span class="chip"><i></i>Всегда доступен</span>
          ${globalDirectCount > 0 ? `<span class="chip">${globalDirectCount} глоб. пресетов</span>` : ""}
        </div>
      </div>

      <div class="insp-scroll">
        <div class="i-sec">
          <h3>
            Телеметрия выхода
            <span class="h-acts">
              <button type="button" class="btn sm primary" data-test="ping" data-target="direct" ${pingBusy ? "disabled" : ""}>${pingBusy ? "Пинг…" : "Пинг"}</button>
              <button type="button" class="btn sm" data-test="twitch" data-target="direct" ${twBusy ? "disabled" : ""}>${twBusy ? "Тест…" : "Twitch"}</button>
            </span>
          </h3>
          <div class="telemetry-strip">
            <div class="tel-cell">
              <div class="tel-k">TTFB</div>
              <div class="tel-v ${latClass(ping?.ttfbMs)}">${ping?.ok ? `${ping.ttfbMs}<small>мс</small>` : "—"}</div>
            </div>
            <div class="tel-cell">
              <div class="tel-k">Канал</div>
              <div class="tel-v">${ping?.ok && ping.mbps != null ? `${ping.mbps}<small>Мб/с</small>` : "—"}</div>
            </div>
            <div class="tel-cell">
              <div class="tel-k">Twitch 1080p</div>
              <div class="tel-v ${tw?.ok ? "s-ok" : tw ? "s-bad" : ""}" style="font-size:11px;margin-top:6px">${tw ? (tw.ok ? `${esc(tw.verdict)}` : "Ошибка") : "—"}</div>
            </div>
          </div>
        </div>

        <div class="i-sec">
          <h3>Автоматический обход</h3>
          <div class="rack-box">
            <div class="kv-row"><span>Локальные сети</span><b>RFC1918</b></div>
            <div class="kv-row"><span>Системный файл</span><b>hosts</b></div>
            <div class="kv-row"><span>WireGuard</span><b>${wgList.length ? esc(wgList.map((x) => x.name || x).join(", ")) : "нет"}</b></div>
            <div class="kv-row"><span>Глоб. пресеты</span><b>${globalDirectCount}</b></div>
          </div>
        </div>

        <div class="i-sec">
          <h3>Подключено штекеров <span class="n">${pluggedLinks.length}</span></h3>
          <div class="sock-list">
            ${pluggedLinks.length
              ? pluggedLinks.map((l) => `<div class="sock" style="--c:var(--c-direct)">
                  <span class="bar"></span>
                  <div style="min-width:0">
                    <div class="addr" style="font-family:var(--f-body);font-weight:600">${esc(l.app.name)}${l.port ? ` · :${l.port}` : ""}</div>
                    <div class="what">${esc(l.label)}</div>
                  </div>
                  <span></span>
                </div>`).join("")
              : `<div class="empty" style="padding:14px">Пусто — перетащите сюда штекер</div>`}
          </div>
        </div>
      </div>
    `);
    return;
  }

  // VPN Slot Inspector
  const isSlotGlobal = state.config.routingMode === "global" && state.config.globalSlotId === s.slotId;
  const r = s.routing || {};
  const rModeLabel = r.mode === "only" ? "Только по фильтру" : "Всё, кроме исключений";
  const primaryPresetN = r.mode === "only" ? (r.onlyPresetIds?.length || 0) : (r.bypassPresetIds?.length || 0);
  const primaryCustomN = r.mode === "only" ? countRuleList(r.onlyList) : countRuleList(r.bypassList);
  const forceN = (r.forcePresetIds?.length || 0) + countRuleList(r.forceList);

  const fb = s.fallback || getDefaultSlotFallback();
  const fbSt = s.fbState;
  const allSlots = buildSlotModels().filter((x) => !x.isDirect);
  const effectiveFbSteps = getEffectiveFallbackSteps(s, allSlots);
  const chainKeys = new Set((fb.chain || []).map((st) => describeFallbackStep(st, s, allSlots).key));
  const fbSuggestBusy = suggestingFallbackSlots.has(s.slotId);
  const fbCheckBusy = checkingFallbackSlots.has(s.slotId) || Boolean(fbSt?.checking);
  const fbAnalysis = fallbackAnalysisBySlot.get(s.slotId) || null;
  const pendingAddVal = fbPendingAddBySlot.get(s.slotId) || "";

  const sameSlotOpts = [];
  const validAddValues = new Set();
  if (s.servers.length > 1 && s.selectedServerId !== "__auto__" && !chainKeys.has("server:__auto__")) {
    validAddValues.add("server:__auto__");
    sameSlotOpts.push(`<option value="server:__auto__" ${pendingAddVal === "server:__auto__" ? "selected" : ""}>Авто (быстрейший)</option>`);
  }
  for (const srv of s.servers) {
    if (srv.id === s.selectedServerId || chainKeys.has(`server:${srv.id}`)) continue;
    const val = `server:${srv.id}`;
    validAddValues.add(val);
    const pStr = srv.ping?.ok ? ` · ${srv.ping.ms} мс` : "";
    sameSlotOpts.push(`<option value="${esc(val)}" ${pendingAddVal === val ? "selected" : ""}>${esc(srv.name)}${esc(pStr)}</option>`);
  }
  const otherSlotOpts = allSlots
    .filter((o) => o.slotId !== s.slotId && o.online && !chainKeys.has(`slot:${o.slotId}`))
    .map((o) => {
      const val = `slot:${o.slotId}`;
      validAddValues.add(val);
      return `<option value="${esc(val)}" ${pendingAddVal === val ? "selected" : ""}>${esc(o.name)}</option>`;
    });
  let directOpt = "";
  if (!chainKeys.has("direct")) {
    validAddValues.add("direct");
    directOpt = `<option value="direct" ${pendingAddVal === "direct" ? "selected" : ""}>→ Напрямую (провайдер)</option>`;
  }
  if (pendingAddVal && !validAddValues.has(pendingAddVal)) {
    fbPendingAddBySlot.delete(s.slotId);
  }
  const hasAddOptions = sameSlotOpts.length > 0 || otherSlotOpts.length > 0 || Boolean(directOpt);

  const fbAddOptionsHtml = [
    `<option value="">+ Выбрать резерв…</option>`,
    sameSlotOpts.length ? `<optgroup label="Внутри этого конфига">${sameSlotOpts.join("")}</optgroup>` : "",
    otherSlotOpts.length ? `<optgroup label="Другой VPN-слот">${otherSlotOpts.join("")}</optgroup>` : "",
    directOpt ? `<optgroup label="Крайний вариант">${directOpt}</optgroup>` : ""
  ].filter(Boolean).join("");

  let fbStatusHtml = "";
  let fbDotColor = "var(--faint)";
  if (fbSt?.inFallback) {
    fbDotColor = "var(--warn)";
    const recInfo = fb.autoRecover
      ? (fbSt.primaryOkCount > 0
          ? `Основной ответил ${fbSt.lastPrimaryMs ?? "—"} мс (${fbSt.primaryOkCount}/${fb.recoverThreshold})`
          : `Основной проверяется каждые ${fb.intervalSec}с${fbSt.lastCheckAt ? ` · ${agoStr(fbSt.lastCheckAt)}` : ""}`)
      : "Автовозврат отключён";
    fbStatusHtml = `<div class="fb-status active">
      <div class="fb-status-top">
        <b>Резерв: ${esc(fbSt.activeLabel || "—")}${fbSt.lastActiveMs ? ` · ${fbSt.lastActiveMs} мс` : ""}</b>
        <button type="button" class="btn sm" data-fb-restore="${esc(s.slotId)}">Вернуть</button>
      </div>
      <div class="fb-status-sub">${esc(recInfo)}</div>
    </div>`;
  } else if (fb.enabled) {
    const noEffective = effectiveFbSteps.length === 0;
    const isWarn = noEffective || Boolean(fbSt?.failCount > 0);
    fbDotColor = isWarn ? "var(--c-copper)" : "var(--ok)";
    let topText = noEffective
      ? "Нет применимых шагов резерва"
      : (state.router.mode === "monitor"
          ? "Ждёт запуска Proxy / TUN"
          : (fbSt?.lastCheckAt
              ? (fbSt.primaryHealthy
                  ? `Основной в норме · ${fbSt.lastPrimaryMs ?? "—"} мс`
                  : `Основной не отвечает (${fbSt.failCount}/${fb.failThreshold})`)
              : `Мониторинг активен (каждые ${fb.intervalSec}с)`));
    const subText = noEffective
      ? "Добавьте другой сервер/слот или нажмите «Авто-подбор»"
      : (fbSt?.lastCheckAt
          ? `Проверка: ${agoStr(fbSt.lastCheckAt)}${fbSt.lastError ? ` · ${fbSt.lastError}` : ""}`
          : `Применимых шагов: ${effectiveFbSteps.length}`);
    fbStatusHtml = `<div class="fb-status ${isWarn ? "warn" : ""}">
      <div class="fb-status-top"><b>${esc(topText)}</b></div>
      <div class="fb-status-sub">${esc(subText)}</div>
    </div>`;
  }

  const fbChainHtml = (fb.chain || []).length
    ? (fb.chain || []).map((step, idx) => {
        const d = describeFallbackStep(step, s, allSlots);
        const isSameAsPrimary = step.kind === "server" && step.serverId === s.selectedServerId;
        const isStepActive = Boolean(
          fbSt?.inFallback && fbSt.activeTargetKind === step.kind && fbSt.activeTargetRef === (step.kind === "server" ? step.serverId : step.kind === "slot" ? step.slotId : "direct")
        );
        return `<div class="fb-step ${isStepActive ? "is-active" : ""}" style="${isSameAsPrimary ? "opacity:0.55" : ""}">
          <span class="fb-step-num">${idx + 1}</span>
          <span class="fb-step-kind ${d.kindClass}">${esc(d.kindLabel)}</span>
          <span class="fb-step-name" title="${esc(d.name)}${isSameAsPrimary ? " (совпадает с текущим основным — пропускается)" : ""}">${esc(d.name)}${isSameAsPrimary ? " (основной)" : ""}</span>
          <div class="fb-step-acts">
            <button type="button" class="fb-mini-btn" data-fb-move="1" data-slot-id="${esc(s.slotId)}" data-index="${idx}" data-dir="-1" title="Выше" ${idx === 0 ? "disabled" : ""}>↑</button>
            <button type="button" class="fb-mini-btn" data-fb-move="1" data-slot-id="${esc(s.slotId)}" data-index="${idx}" data-dir="1" title="Ниже" ${idx === fb.chain.length - 1 ? "disabled" : ""}>↓</button>
            <button type="button" class="fb-mini-btn del" data-fb-del="1" data-slot-id="${esc(s.slotId)}" data-index="${idx}" title="Удалить">×</button>
          </div>
        </div>`;
      }).join("")
    : `<div class="note" style="margin:0;font-size:11px">Цепочка пуста — нажмите <b>Авто-подбор</b> или добавьте шаг вручную.</div>`;

  const serverOpts = [
    ...(s.servers.length > 1 ? [`<option value="__auto__" ${s.selectedServerId === "__auto__" ? "selected" : ""}>Авто (быстрейший)</option>`] : []),
    ...s.servers.map((srv) => {
      const pStr = srv.ping?.ok ? ` · ${srv.ping.ms} мс` : "";
      return `<option value="${esc(srv.id)}" ${s.selectedServerId === srv.id ? "selected" : ""}>${esc(srv.name)}${esc(pStr)}</option>`;
    })
  ].join("");

  const activeSrvObj = s.servers.find((x) => x.id === s.selectedServerId) || s.servers[0];
  const activeProtoLabel = activeSrvObj
    ? [activeSrvObj.protocol, activeSrvObj.security !== "none" ? activeSrvObj.security : ""].filter(Boolean).join(" · ").toUpperCase()
    : "";

  const curTab = ["overview", "fallback", "plugs"].includes(inspTab) ? inspTab : "overview";
  const inspPresetsById = new Map((state.config.presets || []).map((p) => [p.id, p]));
  const inspForceSummary = getSlotForceSummary(s, inspPresetsById);

  setInspectorHtml(el, `
    <div class="insp-head" style="--c:${s.hex}">
      <div class="insp-title-line">
        <input class="i-title-input" id="inspSlotNameInput" value="${esc(s.name)}" data-slot-id="${esc(s.slotId)}" maxlength="64" aria-label="Название слота" />
        <div class="swatches" aria-label="Цвет слота">
          ${SLOT_COLORS.map((col) => `<button type="button" class="swatch ${s.hex.toLowerCase() === col ? "is-on" : ""}" style="--sw:${col}" data-slot-color="${col}" data-slot-id="${esc(s.slotId)}" title="Цвет ${col}" aria-label="Цвет ${col}"></button>`).join("")}
        </div>
        ${INSP_CLOSE_BTN_HTML}
      </div>
      <div class="insp-meta-line">
        <span class="i-sub">${esc(s.sourceName)} · ${s.serverCount} ${plural(s.serverCount, "серв.", "серв.", "серв.")}</span>
        ${isSlotGlobal ? `<span class="k-tag ok">Глобальный</span>` : ""}
        ${inspForceSummary.active ? `<button type="button" class="k-tag warn" style="cursor:pointer" data-open-force-slot="${esc(s.slotId)}" title="Открыть глобальные правила ПК для этого слота">Глоб. ПК · ${inspForceSummary.total}</button>` : ""}
        ${s.isCopy ? `<span class="k-tag">Копия</span>` : ""}
        ${s.warning ? `<span class="k-tag warn" title="${esc(s.warning)}">!</span>` : ""}
      </div>
    </div>

    <div class="insp-subtabs" role="tablist">
      <button type="button" class="insp-subtab ${curTab === "overview" ? "is-on" : ""}" data-insp-tab="overview">Обзор</button>
      <button type="button" class="insp-subtab ${curTab === "fallback" ? "is-on" : ""}" data-insp-tab="fallback">
        <i class="dot" style="background:${fbDotColor}"></i>Резерв${(fb.chain || []).length ? ` (${fb.chain.length})` : ""}
      </button>
      <button type="button" class="insp-subtab ${curTab === "plugs" ? "is-on" : ""}" data-insp-tab="plugs">Штекеры (${pluggedLinks.length})</button>
    </div>

    <div class="insp-scroll">
      ${curTab === "overview" ? `
        <div class="i-sec">
          <h3>Активный сервер ${activeProtoLabel ? `<span class="h-tag">${esc(activeProtoLabel)}</span>` : ""}</h3>
          <select class="sel plain" data-slot-server="${esc(s.slotId)}" ${s.servers.length === 0 ? "disabled" : ""}>${serverOpts || `<option>Нет серверов</option>`}</select>
        </div>

        <div class="i-sec">
          <h3>
            Телеметрия выхода
            <span class="h-acts">
              <button type="button" class="btn sm primary" data-test="ping" data-target="${esc(s.target)}" ${!s.online || pingBusy ? "disabled" : ""}>${pingBusy ? "Пинг…" : "Пинг"}</button>
              <button type="button" class="btn sm" data-test="twitch" data-target="${esc(s.target)}" ${!s.online || twBusy ? "disabled" : ""}>${twBusy ? "Тест…" : "Twitch"}</button>
            </span>
          </h3>
          <div class="telemetry-strip">
            <div class="tel-cell">
              <div class="tel-k">TTFB</div>
              <div class="tel-v ${latClass(ping?.ttfbMs)}">${ping?.ok ? `${ping.ttfbMs}<small>мс</small>` : "—"}</div>
            </div>
            <div class="tel-cell">
              <div class="tel-k">Канал</div>
              <div class="tel-v">${ping?.ok && ping.mbps != null ? `${ping.mbps}<small>Мб/с</small>` : "—"}</div>
            </div>
            <div class="tel-cell">
              <div class="tel-k">Twitch 1080p</div>
              <div class="tel-v ${tw?.ok ? "s-ok" : tw ? "s-bad" : ""}" style="font-size:11px;margin-top:6px" title="${tw ? esc(tw.ok ? `${tw.verdict} · ${tw.segMbps} Мбит/с` : tw.error) : ""}">${tw ? (tw.ok ? esc(tw.verdict) : "Ошибка") : "—"}</div>
            </div>
          </div>
          ${ping?.ok ? `<div class="tel-loc">${esc(ping.loc)} / ${esc(ping.colo || "—")} · ${esc(ping.ipPrefix || "")}</div>` : ""}
        </div>

        <div class="i-sec">
          <h3>Локальный порт <span class="h-tag">HTTP / SOCKS5</span></h3>
          <div class="insp-port-row">
            <input class="input mono" id="inspSlotPortInput" type="number" min="1024" max="65535" placeholder="выкл" value="${s.localPort ?? ""}" data-slot-id="${esc(s.slotId)}" />
            ${s.localPort ? `<button type="button" class="btn sm port-copy-btn" data-copy-port="${s.localPort}"><span>127.0.0.1:${s.localPort}</span><span class="dim">Копия</span></button>` : `<span class="port-off-hint">Отключён</span>`}
          </div>
        </div>

        <div class="i-sec">
          <h3>Правила слота</h3>
          <div class="rack-box">
            <div class="kv-row"><span>Режим</span><b>${esc(rModeLabel)}</b></div>
            <div class="kv-row"><span>${r.mode === "only" ? "Фильтр «Только»" : "Обход → Напрямую"}</span><b>${primaryPresetN} прес. · ${primaryCustomN} зап.</b></div>
            <div class="kv-row"><span>Принудительно в VPN</span><b>${forceN} правил</b></div>
            <div class="kv-row" style="margin-top:5px;padding-top:7px;border-top:1px solid var(--line-soft)">
              <div>
                <div style="color:var(--bone);font-size:12px;font-weight:500">Обход торрентов (P2P)</div>
                <div style="font-size:10.5px;color:var(--dim);margin-top:1px">BitTorrent и клиенты → Напрямую</div>
              </div>
              <label class="switch" title="Пропускать торрент-трафик мимо этого VPN (защита от бана)">
                <input type="checkbox" data-slot-bypass-torrents="${esc(s.slotId)}" ${r.bypassTorrents ? "checked" : ""} />
                <span></span>
              </label>
            </div>
            <button type="button" class="btn full" style="margin-top:9px" data-slot-rules="${esc(s.slotId)}">Открыть редактор правил</button>
          </div>
        </div>
      ` : ""}

      ${curTab === "fallback" ? `
        <div class="i-sec">
          <div class="rack-box fb-master-row">
            <div>
              <div style="font-weight:600;font-size:12.5px">Авто-переключение</div>
              <div class="fb-status-sub" style="margin-top:2px">${fb.enabled ? (fbSt?.inFallback ? "Сейчас на резерве" : "Мониторинг включён") : "Отключено"}</div>
            </div>
            <label class="switch" title="Включить или выключить авто-резерв">
              <input type="checkbox" data-fb-toggle="${esc(s.slotId)}" ${fb.enabled ? "checked" : ""} />
              <span></span>
            </label>
          </div>
        </div>

        ${fbStatusHtml ? `<div class="i-sec">${fbStatusHtml}</div>` : ""}

        <div class="i-sec">
          <h3>
            Цепочка резерва
            <span class="h-acts">
              <button type="button" class="btn sm" data-fb-open-picker="${esc(s.slotId)}" title="Открыть мультивыбор серверов и слотов">Мультивыбор</button>
            </span>
          </h3>
          <div class="fb-box">
            <div class="fb-pool-row">
              ${(() => {
                if (s.servers.length > 1) {
                  const candServers = s.servers.filter((srv) => srv.id !== s.selectedServerId);
                  const exclSet = new Set(fb.excludedServerIds || []);
                  const exclCount = candServers.filter((srv) => exclSet.has(srv.id)).length;
                  const allowedCount = candServers.length - exclCount;
                  return `<span>Пул: <b>${allowedCount} из ${candServers.length}</b>${exclCount > 0 ? ` · искл. ${exclCount}` : ""}</span>`;
                }
                return `<span>Резерв: другие слоты / напрямую</span>`;
              })()}
            </div>
            <div class="fb-chain">${fbChainHtml}</div>
            ${fbAnalysis ? `<div class="fb-status-sub" title="${esc(fbAnalysis)}">Анализ: ${esc(fbAnalysis)}</div>` : ""}
            <div class="fb-add-row">
              <select class="sel plain" id="fbAddSelect" data-fb-slot="${esc(s.slotId)}" ${!hasAddOptions ? "disabled" : ""}>${fbAddOptionsHtml}</select>
              <button type="button" class="btn sm" data-fb-add="${esc(s.slotId)}" ${!hasAddOptions ? "disabled" : ""} title="Добавить выбранный резерв в цепочку">+</button>
            </div>
          </div>
        </div>

        <div class="i-sec">
          <h3>Параметры проверки</h3>
          <div class="fb-box">
            <div class="fb-grid">
              <label class="fb-field" title="Сколько подряд неудачных проверок перед переключением">
                <span>Отказов (N)</span>
                <input class="input fb-input" type="number" min="1" max="10" value="${fb.failThreshold}" data-fb-param="failThreshold" data-slot-id="${esc(s.slotId)}" />
              </label>
              <label class="fb-field" title="Как часто проверять подключение в фоне (в секундах)">
                <span>Интервал (с)</span>
                <input class="input fb-input" type="number" min="5" max="300" value="${fb.intervalSec}" data-fb-param="intervalSec" data-slot-id="${esc(s.slotId)}" />
              </label>
              <label class="fb-field" title="Сколько подряд успешных ответов основного для возврата">
                <span>Возврат (M)</span>
                <input class="input fb-input" type="number" min="1" max="10" value="${fb.recoverThreshold}" data-fb-param="recoverThreshold" data-slot-id="${esc(s.slotId)}" />
              </label>
            </div>
            <label class="fb-switch-row">
              <span>Автовозврат на основной</span>
              <span class="switch"><input type="checkbox" data-fb-autorecover="${esc(s.slotId)}" ${fb.autoRecover !== false ? "checked" : ""} /><span></span></span>
            </label>
            <div class="fb-foot">
              <button type="button" class="btn sm primary" style="flex:1" data-fb-suggest="${esc(s.slotId)}" ${fbSuggestBusy ? "disabled" : ""}>${fbSuggestBusy ? "Анализ…" : "Авто-подбор"}</button>
              <button type="button" class="btn sm" data-fb-check="${esc(s.slotId)}" ${fbCheckBusy || state.router.mode === "monitor" ? "disabled" : ""}>${fbCheckBusy ? "Проверка…" : "Проверить"}</button>
            </div>
          </div>
        </div>
      ` : ""}

      ${curTab === "plugs" ? `
        <div class="i-sec">
          <h3>Подключённые приложения <span class="n">${pluggedLinks.length}</span></h3>
          <div class="sock-list">
            ${pluggedLinks.length
              ? pluggedLinks.map((l) => `<div class="sock" style="--c:${s.hex}">
                  <span class="bar"></span>
                  <div style="min-width:0">
                    <div class="addr" style="font-family:var(--f-body);font-weight:600">${esc(l.app.name)}${l.port ? ` · :${l.port}` : ""}</div>
                    <div class="what">${esc(l.label)}</div>
                  </div>
                  <span></span>
                </div>`).join("")
              : `<div class="empty" style="padding:18px">Пусто — перетащите сюда штекер приложения с Карты</div>`}
          </div>
        </div>
      ` : ""}
    </div>

    <div class="insp-foot">
      <button type="button" class="btn sm" data-dup-slot="${esc(s.slotId)}">Дублировать</button>
      <button type="button" class="btn sm ${isSlotGlobal ? "is-accent" : ""}" data-global-slot="${esc(s.slotId)}">${isSlotGlobal ? "Снять глоб." : "Глобально"}</button>
      <button type="button" class="btn sm danger" data-del-slot="${esc(s.slotId)}" style="margin-left:auto">Удалить</button>
    </div>
  `);
}

// =============================================================================
// TAB 2: ПОДПИСКИ (Built-in VPN Client Manager)
// =============================================================================
function renderVpnsTab({ forceDetail = false } = {}) {
  const sources = getSources();
  $("#vpnsSideCount").textContent = String(sources.length);

  if (!selectedSourceId || !sources.some((s) => s.id === selectedSourceId)) {
    selectedSourceId = sources[0]?.id || null;
  }

  $("#sourcesList").innerHTML = sources.length
    ? sources.map((src) => {
        const allSrvs = src.servers || [];
        const srvN = src.serverCount ?? allSrvs.length;
        const enabledN = allSrvs.length > 0
          ? allSrvs.filter((x) => !isServerDisabledEffective(src.id, x)).length
          : (src.enabledServerCount ?? srvN);
        const countStr = enabledN < srvN ? `${enabledN}/${srvN}` : String(srvN);
        const on = src.id === selectedSourceId;
        const hasWarn = Boolean(src.meta?.warning);
        return `<button type="button" class="side-item ${on ? "is-sel" : ""}" data-select-source="${esc(src.id)}">
          <span class="s-dot" style="--c:${src.kind === "subscription" ? "var(--c-cyan)" : "var(--c-copper)"}"></span>
          <div class="s-info">
            <div class="s-name">${esc(src.name)}</div>
            <div class="s-sub">${esc(sourceKindLabel(src.kind))} · ${countStr} ${plural(srvN, "сервер", "сервера", "серверов")}</div>
          </div>
          ${hasWarn ? `<span class="s-badge warn" title="${esc(src.meta.warning)}">!</span>` : `<span class="s-badge">${countStr}</span>`}
        </button>`;
      }).join("")
    : `<div class="empty" style="padding:20px 10px;font-size:12px">Пока нет подписок и ключей</div>`;

  // Skip overwriting detail pane while user is actively typing or toggling checkboxes in a burst
  const detailEl = $("#sourceDetail");
  const activeEl = document.activeElement;
  const activeInDetail = detailEl.contains(activeEl)
    && (["SELECT", "TEXTAREA"].includes(activeEl?.tagName) || (activeEl?.tagName === "INPUT" && activeEl?.type !== "checkbox"));
  if (!forceDetail && (activeInDetail || pendingServerDisabled.size > 0 || serverDisabledFlushTimer !== null)) return;

  const src = getSourceById(selectedSourceId);
  if (!src) {
    detailEl.dataset.renderSig = "empty";
    detailEl.innerHTML = `<div class="vpns-empty">
      <h2>Встроенный VPN-клиент</h2>
      <p>Добавьте HTTPS-подписку или отдельный ключ (VLESS, Reality, Hysteria2, VMess, Trojan, Shadowsocks). Внешние клиенты больше не нужны.</p>
      <button type="button" class="btn primary" id="btnEmptyVpnsTab">+ Добавить VPN / Подписку</button>
    </div>`;
    return;
  }

  const slotsForSource = getConfigSlots().filter((sl) => sl.sourceId === src.id);
  const isPinging = pingingSources.has(src.id);
  const isRefreshing = refreshingSources.has(src.id);
  const servers = src.servers || [];
  const disabledCount = servers.filter((srv) => isServerDisabledEffective(src.id, srv)).length;
  const enabledCount = servers.length - disabledCount;
  if (serverFilterMode === "disabled" && disabledCount === 0) serverFilterMode = "all";
  const q = serverSearchQuery.trim().toLowerCase();
  const usedIds = new Set(slotsForSource.map((sl) => sl.selectedServerId));
  let filteredServers = q
    ? servers.filter((srv) => `${srv.name} ${srv.protocol} ${srv.security} ${srv.transport} ${srv.server}`.toLowerCase().includes(q))
    : [...servers];

  if (serverFilterMode === "fast") {
    filteredServers = filteredServers.filter((srv) => !isServerDisabledEffective(src.id, srv) && srv.ping?.ok && srv.ping.ms < 250);
  } else if (serverFilterMode === "used") {
    filteredServers = filteredServers.filter((srv) => !isServerDisabledEffective(src.id, srv) && usedIds.has(srv.id));
  } else if (serverFilterMode === "disabled") {
    filteredServers = filteredServers.filter((srv) => isServerDisabledEffective(src.id, srv));
  }

  if (serverSortByPing) {
    filteredServers.sort((a, b) => {
      const pa = !isServerDisabledEffective(src.id, a) && a.ping?.ok ? a.ping.ms : 999999;
      const pb = !isServerDisabledEffective(src.id, b) && b.ping?.ok ? b.ping.ms : 999999;
      return pa - pb;
    });
  }

  const used = (src.meta?.upload || 0) + (src.meta?.download || 0);
  const total = src.meta?.total || 0;
  const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
  const expStr = src.meta?.expire ? formatDate(src.meta.expire) : "";
  const hwidOpen = hwidOpenSources.has(src.id);
  const fastCount = servers.filter((srv) => !isServerDisabledEffective(src.id, srv) && srv.ping?.ok && srv.ping.ms < 250).length;

  // Skip full innerHTML rebuild on background 4s polls when nothing visible changed (prevents swallowed clicks!)
  const nextRenderSig = [
    src.id,
    src.name,
    src.lastUpdatedAt || 0,
    src.meta?.warning || "",
    used,
    total,
    src.meta?.expire || 0,
    isPinging ? 1 : 0,
    isRefreshing ? 1 : 0,
    hwidOpen ? 1 : 0,
    serverViewMode,
    serverFilterMode,
    serverSortByPing ? 1 : 0,
    q,
    slotsForSource.map((sl) => `${sl.id}:${sl.name}:${sl.color}:${sl.selectedServerId}`).join(","),
    servers.map((srv) => `${srv.id}:${isServerDisabledEffective(src.id, srv) ? 1 : 0}:${srv.ping?.ok ? srv.ping.ms : (srv.ping ? "e" : "-")}`).join("|")
  ].join("##");

  if (!forceDetail && detailEl.dataset.renderSig === nextRenderSig) {
    return;
  }
  detailEl.dataset.renderSig = nextRenderSig;

  const renderServerItems = () => {
    if (!filteredServers.length) {
      return `<div class="empty" style="padding:26px">Серверы не найдены.</div>`;
    }
    if (serverViewMode === "grid") {
      return `<div class="srv-grid">${filteredServers.map((srv) => {
        const isDisabled = isServerDisabledEffective(src.id, srv);
        const ping = srv.ping;
        const pingHtml = isDisabled
          ? `<span class="srv-ping dim">выкл</span>`
          : ping?.ok
            ? `<span class="srv-ping ${latClass(ping.ms)}">${ping.ms} мс</span>`
            : ping ? `<span class="srv-ping s-bad" title="${esc(ping.error || "Ошибка")}">ошибка</span>`
            : `<span class="srv-ping dim">—</span>`;
        const protoParts = [srv.protocol, srv.security !== "none" ? srv.security : "", srv.transport !== "tcp" ? srv.transport : ""]
          .filter(Boolean).map((x) => x.toUpperCase()).join(" · ");
        const usedByAny = !isDisabled && usedIds.has(srv.id);
        const assignHtml = isDisabled
          ? `<span class="srv-off-pill">Отключён</span>`
          : slotsForSource.length
            ? slotsForSource.map((sl) => {
                const active = sl.selectedServerId === srv.id;
                return `<button type="button" class="assign-pill ${active ? "is-active" : ""}" style="--c:${sl.color}" data-assign-slot="${esc(sl.id)}" data-assign-server="${esc(srv.id)}">
                  <i></i>${esc(sl.name)}
                </button>`;
              }).join("")
            : `<button type="button" class="assign-pill" data-new-slot-for-source="${esc(src.id)}" data-init-server="${esc(srv.id)}">+ Слот</button>`;

        return `<article class="srv-card ${usedByAny ? "is-used" : ""} ${isDisabled ? "is-disabled" : ""}">
          <div class="srv-top">
            <div class="srv-name">${esc(srv.name)}</div>
            <div class="srv-top-right">
              ${pingHtml}
              <label class="switch" title="${isDisabled ? "Включить сервер" : "Отключить сервер"}">
                <input type="checkbox" ${isDisabled ? "" : "checked"} data-toggle-srv-enabled data-source-id="${esc(src.id)}" data-server-id="${esc(srv.id)}" aria-label="${esc(isDisabled ? `Включить ${srv.name}` : `Отключить ${srv.name}`)}" />
                <span></span>
              </label>
            </div>
          </div>
          <div class="srv-meta">
            <span class="k-tag">${esc(protoParts || "VPN")}</span>
            <span class="ell" title="${esc(srv.server)}:${srv.port}">${esc(srv.server)}:${srv.port}</span>
          </div>
          <div class="srv-assign">${assignHtml}</div>
        </article>`;
      }).join("")}</div>`;
    }

    // Default: Dense Rack Table
    return `<div class="srv-table">
      <div class="srv-trow is-head">
        <span style="text-align:center">Вкл</span>
        <span>Сервер / Хост</span>
        <span>Протокол</span>
        <span style="text-align:right">Пинг</span>
        <span style="text-align:right">Слоты карты</span>
      </div>
      ${filteredServers.map((srv) => {
        const isDisabled = isServerDisabledEffective(src.id, srv);
        const ping = srv.ping;
        const pingHtml = isDisabled
          ? `<span class="srv-tping dim">выкл</span>`
          : ping?.ok
            ? `<span class="srv-tping ${latClass(ping.ms)}">${ping.ms} мс</span>`
            : ping ? `<span class="srv-tping s-bad" title="${esc(ping.error || "Ошибка")}">err</span>`
            : `<span class="srv-tping dim">—</span>`;
        const protoParts = [srv.protocol, srv.security !== "none" ? srv.security : "", srv.transport !== "tcp" ? srv.transport : ""]
          .filter(Boolean).map((x) => x.toUpperCase()).join(" · ");
        const usedByAny = !isDisabled && usedIds.has(srv.id);
        const assignHtml = isDisabled
          ? `<span class="srv-off-pill">Отключён</span>`
          : slotsForSource.length
            ? slotsForSource.map((sl) => {
                const active = sl.selectedServerId === srv.id;
                return `<button type="button" class="assign-pill ${active ? "is-active" : ""}" style="--c:${sl.color}" data-assign-slot="${esc(sl.id)}" data-assign-server="${esc(srv.id)}" title="Назначить в слот «${esc(sl.name)}»">
                  <i></i>${esc(sl.name)}
                </button>`;
              }).join("")
            : `<button type="button" class="assign-pill" data-new-slot-for-source="${esc(src.id)}" data-init-server="${esc(srv.id)}">+ Создать слот</button>`;

        return `<div class="srv-trow ${usedByAny ? "is-used" : ""} ${isDisabled ? "is-disabled" : ""}">
          <div class="srv-tcell-toggle">
            <label class="switch" title="${isDisabled ? "Включить сервер" : "Отключить сервер"}">
              <input type="checkbox" ${isDisabled ? "" : "checked"} data-toggle-srv-enabled data-source-id="${esc(src.id)}" data-server-id="${esc(srv.id)}" aria-label="${esc(isDisabled ? `Включить ${srv.name}` : `Отключить ${srv.name}`)}" />
              <span></span>
            </label>
          </div>
          <div class="srv-tcell-name">
            <div class="srv-nm" title="${esc(srv.name)}">${esc(srv.name)}</div>
            <div class="srv-host" title="${esc(srv.server)}:${srv.port}">${esc(srv.server)}:${srv.port}</div>
          </div>
          <div><span class="k-tag">${esc(protoParts || "VPN")}</span></div>
          <div style="text-align:right">${pingHtml}</div>
          <div class="srv-tassign">${assignHtml}</div>
        </div>`;
      }).join("")}
    </div>`;
  };

  const countTagText = disabledCount > 0
    ? `${enabledCount}/${servers.length} активн.`
    : `${servers.length} ${plural(servers.length, "сервер", "сервера", "серверов")}`;

  const prevSourceId = detailEl.dataset.renderedSourceId || "";
  const prevListEl = detailEl.querySelector(".srv-table, .srv-grid");
  const prevScrollTop = prevSourceId === src.id && prevListEl ? prevListEl.scrollTop : 0;
  detailEl.dataset.renderedSourceId = src.id;

  detailEl.innerHTML = `
    <div class="src-hero">
      <div class="src-hero-top">
        <div style="min-width:0;flex:1">
          <div class="src-title-row">
            <h2 class="v-title">${esc(src.name)}</h2>
            <span class="k-tag cyan">${esc(countTagText)}</span>
            ${src.kind === "subscription" && src.lastUpdatedAt ? `<span class="k-tag">обн. ${esc(agoStr(src.lastUpdatedAt))}</span>` : `<span class="k-tag">${esc(sourceKindLabel(src.kind))}</span>`}
          </div>
          ${src.kind === "subscription" && src.url ? `<div class="src-url">${esc(src.url)}</div>` : ""}
        </div>
        <div class="src-acts">
          <button type="button" class="btn sm primary" data-ping-source="${esc(src.id)}" ${isPinging || enabledCount === 0 ? "disabled" : ""}>
            ${isPinging ? "Пингую…" : "Пинг всех"}
          </button>
          ${src.kind === "subscription"
            ? `<button type="button" class="btn sm" data-refresh-source="${esc(src.id)}" ${isRefreshing ? "disabled" : ""}>${isRefreshing ? "Обновляю…" : "Обновить"}</button>`
            : ""}
          <button type="button" class="btn sm" data-new-slot-for-source="${esc(src.id)}">+ Слот</button>
          ${src.kind === "subscription"
            ? `<button type="button" class="btn sm ${hwidOpen ? "is-accent" : "ghost"}" data-toggle-hwid="${esc(src.id)}" title="Настройки HWID и User-Agent">HWID ${hwidOpen ? "▴" : "▾"}</button>`
            : ""}
          <button type="button" class="btn sm danger" data-del-source="${esc(src.id)}">Удалить</button>
        </div>
      </div>

      ${(total > 0 || expStr) ? `
        <div class="src-quota-row">
          ${total > 0 ? `<span>${formatBytes(used)} / ${formatBytes(total)} (${pct}%)</span><div class="quota-bar"><i style="width:${pct}%;background:${pct > 85 ? "var(--warn)" : "var(--c-cyan)"}"></i></div>` : `<span class="dim">Трафик не ограничен</span>`}
          ${expStr ? `<span>до <b>${esc(expStr)}</b></span>` : ""}
        </div>` : ""}

      ${src.kind === "subscription" && hwidOpen ? `
        <form class="hwid-drawer" id="sourceHwidForm" data-source-id="${esc(src.id)}">
          <div class="hwid-field">
            <span>Глобальный HWID</span>
            <span class="hwid-global-val" title="Используется по умолчанию для всех подписок">${esc(state.config.hwid || "—")}</span>
          </div>
          <div class="hwid-field" style="flex:1;min-width:170px">
            <label for="srcCustomHwid">Custom HWID для этой подписки</label>
            <input class="input mono" id="srcCustomHwid" value="${esc(src.customHwid || "")}" placeholder="По умолчанию — глобальный" maxlength="64" spellcheck="false" />
          </div>
          <div class="hwid-field" style="width:155px">
            <label for="srcUaMode">User-Agent</label>
            <select class="sel plain" id="srcUaMode">
              <option value="auto" ${src.userAgentMode === "auto" ? "selected" : ""}>Auto</option>
              <option value="happ" ${src.userAgentMode === "happ" ? "selected" : ""}>Happ</option>
              <option value="v2rayn" ${src.userAgentMode === "v2rayn" ? "selected" : ""}>v2rayN</option>
              <option value="singbox" ${src.userAgentMode === "singbox" ? "selected" : ""}>sing-box</option>
            </select>
          </div>
          <button type="submit" class="btn sm primary" ${isRefreshing ? "disabled" : ""}>Сохранить</button>
        </form>` : ""}
    </div>

    ${src.meta?.warning ? `<div class="warn-alert">${esc(src.meta.warning)}</div>` : ""}

    <div class="srv-toolbar">
      <input class="input" id="srvSearchInput" type="search" value="${esc(serverSearchQuery)}" placeholder="Поиск по стране, хосту или протоколу…" aria-label="Поиск серверов" />
      <div class="fchips">
        <button type="button" class="fchip ${serverFilterMode === "all" ? "is-on" : ""}" data-srv-filter="all">Все (${servers.length})</button>
        <button type="button" class="fchip ${serverFilterMode === "fast" ? "is-on" : ""}" data-srv-filter="fast">Быстрые${fastCount ? ` (${fastCount})` : ""}</button>
        <button type="button" class="fchip ${serverFilterMode === "used" ? "is-on" : ""}" data-srv-filter="used">В слотах (${usedIds.size})</button>
        ${disabledCount > 0 ? `<button type="button" class="fchip ${serverFilterMode === "disabled" ? "is-on" : ""}" data-srv-filter="disabled">Отключены (${disabledCount})</button>` : ""}
      </div>
      <div class="grow"></div>
      <button type="button" class="fchip ${serverSortByPing ? "is-on" : ""}" data-srv-sort="ping" title="Сортировать по пингу">Пинг ↑</button>
      <div class="view-toggle" role="group" aria-label="Вид списка">
        <button type="button" class="${serverViewMode === "table" ? "is-on" : ""}" data-srv-view="table" title="Компактная стойка">Список</button>
        <button type="button" class="${serverViewMode === "grid" ? "is-on" : ""}" data-srv-view="grid" title="Сетка карточек">Сетка</button>
      </div>
    </div>

    ${renderServerItems()}
  `;
  if (prevScrollTop > 0) {
    const nextListEl = detailEl.querySelector(".srv-table, .srv-grid");
    if (nextListEl) nextListEl.scrollTop = prevScrollTop;
  }
}

// =============================================================================
// TAB 3: ПРАВИЛА (Dedicated Rules Tab — Slot Rules + Reusable Presets + Probe)
// =============================================================================
function ensureValidRulesSelection() {
  const slots = getConfigSlots();
  const presets = state.config?.presets || [];
  if (rulesSel?.kind === "slot" && slots.some((s) => s.id === rulesSel.id)) return;
  if (rulesSel?.kind === "preset" && presets.some((p) => p.id === rulesSel.id)) return;
  if (slots.length > 0) rulesSel = { kind: "slot", id: slots[0].id };
  else if (presets.length > 0) rulesSel = { kind: "preset", id: presets[0].id };
  else rulesSel = null;
}

function renderRulesSidebar() {
  ensureValidRulesSelection();
  const slots = getConfigSlots();
  const presets = state.config?.presets || [];

  $("#rulesSlotsCount").textContent = String(slots.length);

  const presetsById = new Map(presets.map((p) => [p.id, p]));
  const isGlobalMode = state.config?.routingMode === "global";

  $("#rulesSlotsList").innerHTML = slots.length
    ? slots.map((sl) => {
        const on = rulesSel?.kind === "slot" && rulesSel.id === sl.id;
        const cnt = countSlotRules(sl);
        const modeTag = sl.routing?.mode === "only" ? "только" : "обход";
        const isSlotGlobal = isGlobalMode && state.config?.globalSlotId === sl.id;
        const forceSummary = getSlotForceSummary(sl, presetsById);
        const globalBadges = renderRulesSidebarSlotBadgesHtml({ isSlotGlobal, forceSummary });
        return `<button type="button" class="side-item ${on ? "is-sel" : ""}" data-rules-slot="${esc(sl.id)}">
          <span class="s-dot" style="--c:${sl.color}"></span>
          <div class="s-info">
            <div class="s-name">${esc(sl.name)}</div>
            <div class="s-sub">режим: ${modeTag}</div>
          </div>
          <span class="s-badges">${globalBadges}<span class="s-badge">${cnt}</span></span>
        </button>`;
      }).join("")
    : `<div class="empty" style="padding:10px;font-size:11.5px">Нет VPN-слотов</div>`;

  $("#rulesPresetsList").innerHTML = presets.length
    ? presets.map((p) => {
        const on = rulesSel?.kind === "preset" && rulesSel.id === p.id;
        const cnt = countPresetEntries(p);
        return `<button type="button" class="side-item ${on ? "is-sel" : ""}" data-rules-preset="${esc(p.id)}">
          <span class="s-dot" style="--c:${p.globalDirect ? "var(--ok)" : "var(--muted)"}"></span>
          <div class="s-info">
            <div class="s-name">${esc(p.name)}</div>
            <div class="s-sub">${p.globalDirect ? "Глобально Напрямую" : "Пресет для слотов"}</div>
          </div>
          ${p.globalDirect ? `<span class="s-badge glob">ГЛОБ</span>` : `<span class="s-badge">${cnt}</span>`}
        </button>`;
      }).join("")
    : `<div class="empty" style="padding:10px;font-size:11.5px">Нет пресетов</div>`;
}

function runningProcPickerHtml(targetTextareaId) {
  const running = state.snapshot?.runningUserApps || [];
  if (!running.length) return "";
  return `<select class="proc-pick-sel" data-append-proc="${esc(targetTextareaId)}" aria-label="Добавить из запущенных процессов">
    <option value="">+ Из запущенных</option>
    ${running.map((exe) => `<option value="${esc(exe)}">${esc(exe)}</option>`).join("")}
  </select>`;
}

function renderRulesEditor() {
  ensureValidRulesSelection();
  const ed = $("#rulesEditor");
  rulesDirty = false;

  if (!rulesSel) {
    ed.innerHTML = `<div class="vpns-empty">
      <h2>Правила маршрутизации</h2>
      <p>Создайте пресет правил или добавьте VPN-слот, чтобы настроить списки обхода (Напрямую) и принудительной маршрутизации.</p>
      <button type="button" class="btn primary" id="btnEmptyCreatePreset">+ Новый пресет</button>
    </div>`;
    return;
  }

  const presets = state.config?.presets || [];

  // A. Slot Rules Editor
  if (rulesSel.kind === "slot") {
    const sl = getSlotById(rulesSel.id);
    if (!sl) { rulesSel = null; renderRulesEditor(); return; }
    const r = sl.routing || {
      mode: "exclude",
      bypassPresetIds: [],
      bypassList: { domains: [], ips: [], processes: [], ports: [] },
      onlyPresetIds: [],
      onlyList: { domains: [], ips: [], processes: [], ports: [] },
      forcePresetIds: [],
      forceList: { domains: [], ips: [], processes: [], ports: [] }
    };
    const isOnly = r.mode === "only";
    const primPresetIds = new Set(isOnly ? (r.onlyPresetIds || []) : (r.bypassPresetIds || []));
    const primList = isOnly ? (r.onlyList || {}) : (r.bypassList || {});
    const forcePresetIds = new Set(r.forcePresetIds || []);
    const forceList = r.forceList || {};
    const primTotal = primPresetIds.size + countRuleList(primList);
    const forceTotal = forcePresetIds.size + countRuleList(forceList);
    const curRuleTab = slotRuleTab === "force" ? "force" : "primary";

    ed.innerHTML = `
      <form id="slotRulesForm" class="rules-form" data-slot-id="${esc(sl.id)}">
        <div class="v-head">
          <div>
            <div style="display:flex;align-items:center;gap:9px">
              <span class="sl-dot" style="background:${sl.color};width:10px;height:10px"></span>
              <h2 class="v-title">${esc(sl.name)}</h2>
              <span class="k-tag">правила слота</span>
            </div>
            <p class="v-desc">Определите, какой трафик обходит этот VPN или направляется в него принудительно.</p>
          </div>
          <div class="head-right">
            <button type="button" class="btn sm" data-jump-map-slot="${esc(sl.id)}">← На Карту</button>
          </div>
        </div>

        <div class="mode-cards" style="--c:${sl.color}">
          <label class="mode-card ${!isOnly ? "is-on" : ""}">
            <input type="radio" name="slotRouteMode" value="exclude" ${!isOnly ? "checked" : ""} />
            <span class="radio-dot" aria-hidden="true"></span>
            <div>
              <strong>Всё, кроме исключений</strong>
              <span>Подключённые приложения идут в этот VPN, а указанные адреса обходят его Напрямую.</span>
            </div>
          </label>
          <label class="mode-card ${isOnly ? "is-on" : ""}">
            <input type="radio" name="slotRouteMode" value="only" ${isOnly ? "checked" : ""} />
            <span class="radio-dot" aria-hidden="true"></span>
            <div>
              <strong>Только по фильтру</strong>
              <span>В VPN уходит только совпавший трафик, остальное у приложения идёт Напрямую (например, отдельные порты или домены).</span>
            </div>
          </label>
        </div>

        <label class="torrent-opt-card ${r.bypassTorrents ? "is-on" : ""}" style="--c:${sl.color}">
          <div class="toc-info">
            <strong>Пропускать торрент-трафик мимо этого VPN (Напрямую)</strong>
            <span>Протокол BitTorrent (P2P/uTP) и торрент-клиенты (qBittorrent, uTorrent, Transmission, Deluge и др.) всегда пойдут напрямую — защита от бана провайдером.</span>
          </div>
          <span class="switch">
            <input type="checkbox" id="srBypassTorrents" name="slotBypassTorrents" ${r.bypassTorrents ? "checked" : ""} />
            <span></span>
          </span>
        </label>

        <div class="rule-tabs" style="--c:${sl.color}" role="tablist">
          <button type="button" class="rule-tab ${curRuleTab === "primary" ? "is-on" : ""}" data-rule-tab="primary">
            <span id="secATabLabel">${isOnly ? "Фильтр «Только» → в VPN" : "Обход → Напрямую"}</span>
            <span class="k-tag">${primTotal}</span>
          </button>
          <button type="button" class="rule-tab ${curRuleTab === "force" ? "is-on" : ""}" data-rule-tab="force">
            <span>Принудительно в VPN со всего ПК</span>
            <span class="k-tag">${forceTotal}</span>
          </button>
        </div>

        <section class="rule-pane" id="rulePanePrimary" style="--c:${sl.color}" ${curRuleTab !== "primary" ? "hidden" : ""}>
          <p class="rule-pane-desc" id="secADesc">${isOnly ? "Всё, что совпадёт с выбранными пресетами или списками ниже, пойдёт через этот VPN; остальной трафик приложения пойдёт Напрямую." : "Подключите пресеты или впишите адреса ниже — они пойдут Напрямую в обход этого VPN."}</p>

          <div class="preset-checks">
            ${presets.map((p) => {
              const checked = primPresetIds.has(p.id);
              return `<label class="p-check ${checked ? "is-on" : ""}">
                <input type="checkbox" name="primPreset" value="${esc(p.id)}" ${checked ? "checked" : ""} />
                <i class="p-dot"></i>
                <span>${esc(p.name)}</span>
                <small>${countPresetEntries(p)}</small>
              </label>`;
            }).join("") || `<span class="dim" style="font-size:12px">Нет пресетов — создайте их в боковой панели</span>`}
          </div>

          <div class="tri-editor">
            <div class="code-col">
              <div class="code-col-head"><span>ДОМЕНЫ / URL</span><span class="cc-n">${(primList.domains || []).length}</span></div>
              <textarea class="textarea" id="srPrimDomains" placeholder="example.com&#10;.local&#10;full:api.example.com&#10;keyword:corp" spellcheck="false">${esc((primList.domains || []).join("\n"))}</textarea>
            </div>
            <div class="code-col">
              <div class="code-col-head"><span>IP / CIDR / ПОРТЫ</span><span class="cc-n">${(primList.ips?.length || 0) + (primList.ports?.length || 0)}</span></div>
              <textarea class="textarea" id="srPrimIpPorts" placeholder="192.168.0.0/16&#10;10.0.0.0/8&#10;443&#10;8080" spellcheck="false">${esc(joinIpAndPorts(primList))}</textarea>
            </div>
            <div class="code-col">
              <div class="code-col-head">
                <span>ПРОЦЕССЫ (.EXE)</span>
                ${runningProcPickerHtml("srPrimProcs")}
              </div>
              <textarea class="textarea" id="srPrimProcs" placeholder="app.exe&#10;game.exe" spellcheck="false">${esc((primList.processes || []).join("\n"))}</textarea>
            </div>
          </div>
        </section>

        <section class="rule-pane" id="rulePaneForce" style="--c:${sl.color}" ${curRuleTab !== "force" ? "hidden" : ""}>
          <p class="rule-pane-desc">Даже если приложение подключено Напрямую, совпавший трафик (например, Twitch, YouTube или AI) пойдёт через «${esc(sl.name)}».</p>

          <div class="preset-checks">
            ${presets.map((p) => {
              const checked = forcePresetIds.has(p.id);
              return `<label class="p-check ${checked ? "is-on" : ""}">
                <input type="checkbox" name="forcePreset" value="${esc(p.id)}" ${checked ? "checked" : ""} />
                <i class="p-dot"></i>
                <span>${esc(p.name)}</span>
                <small>${countPresetEntries(p)}</small>
              </label>`;
            }).join("")}
          </div>

          <div class="tri-editor">
            <div class="code-col">
              <div class="code-col-head"><span>ДОМЕНЫ / URL</span><span class="cc-n">${(forceList.domains || []).length}</span></div>
              <textarea class="textarea" id="srForceDomains" placeholder="twitch.tv&#10;youtube.com&#10;claude.ai" spellcheck="false">${esc((forceList.domains || []).join("\n"))}</textarea>
            </div>
            <div class="code-col">
              <div class="code-col-head"><span>IP / CIDR / ПОРТЫ</span><span class="cc-n">${(forceList.ips?.length || 0) + (forceList.ports?.length || 0)}</span></div>
              <textarea class="textarea" id="srForceIpPorts" placeholder="149.154.160.0/20&#10;443" spellcheck="false">${esc(joinIpAndPorts(forceList))}</textarea>
            </div>
            <div class="code-col">
              <div class="code-col-head">
                <span>ПРОЦЕССЫ (.EXE)</span>
                ${runningProcPickerHtml("srForceProcs")}
              </div>
              <textarea class="textarea" id="srForceProcs" placeholder="Discord.exe" spellcheck="false">${esc((forceList.processes || []).join("\n"))}</textarea>
            </div>
          </div>
        </section>

        <div class="save-bar">
          <span class="dim" id="slotRulesStatus" style="font-size:11.5px">Применится к <b style="color:var(--bone);font-family:var(--f-mono)">sing-box</b> сразу после сохранения.</span>
          <button type="submit" class="btn sm primary">Сохранить правила слота</button>
        </div>
      </form>
    `;
    return;
  }

  // B. Preset Editor
  const preset = presets.find((p) => p.id === rulesSel.id);
  if (!preset) { rulesSel = null; renderRulesEditor(); return; }
  const activeProtos = new Set(preset.protocols || []);

  ed.innerHTML = `
    <form id="presetForm" class="rules-form" data-preset-id="${esc(preset.id)}">
      <div class="v-head">
        <div class="preset-head-main">
          <input class="input preset-title-inp" id="prNameInput" value="${esc(preset.name)}" required maxlength="80" aria-label="Название пресета" />
          <label class="chk-inline" title="Правила этого пресета будут направлять трафик Напрямую всегда и для всех слотов">
            <span class="switch"><input type="checkbox" id="prGlobalDirect" ${preset.globalDirect ? "checked" : ""} /><span></span></span>
            <span>Глобально Напрямую</span>
          </label>
        </div>
        <div class="head-right">
          <button type="button" class="btn sm danger" data-del-preset="${esc(preset.id)}">Удалить пресет</button>
        </div>
      </div>

      <div class="filter-strip">
        <div class="hwid-field" style="width:200px">
          <label for="prPortsInput">Порты (через запятую)</label>
          <input class="input mono" id="prPortsInput" value="${esc((preset.ports || []).join(", "))}" placeholder="443, 8080, 27015" spellcheck="false" />
        </div>
        <div class="hwid-field" style="width:140px">
          <label for="prNetworkInput">Сеть</label>
          <select class="sel plain" id="prNetworkInput">
            <option value="" ${!preset.network ? "selected" : ""}>TCP + UDP</option>
            <option value="tcp" ${preset.network === "tcp" ? "selected" : ""}>TCP</option>
            <option value="udp" ${preset.network === "udp" ? "selected" : ""}>UDP</option>
          </select>
        </div>
        <div class="hwid-field">
          <span>Протоколы</span>
          <div class="proto-pills" id="prProtoPills">
            ${PROTO_OPTIONS.map((pr) => `<button type="button" class="proto-pill ${activeProtos.has(pr) ? "is-on" : ""}" data-proto-toggle="${pr}">${pr}</button>`).join("")}
          </div>
        </div>
      </div>

      <div class="tri-editor preset-tri">
        <div class="code-col">
          <div class="code-col-head"><span>ДОМЕНЫ / URL</span><span class="cc-n">${preset.domains?.length || 0}</span></div>
          <textarea class="textarea" id="prDomains" placeholder=".example.org&#10;domain:youtube.com&#10;full:api.site.com&#10;keyword:corp&#10;regexp:^.*\\.local$&#10;# комментарий" spellcheck="false">${esc((preset.domains || []).join("\n"))}</textarea>
        </div>
        <div class="code-col">
          <div class="code-col-head"><span>IP / CIDR</span><span class="cc-n">${preset.ips?.length || 0}</span></div>
          <textarea class="textarea" id="prIps" placeholder="149.154.160.0/20&#10;192.168.0.0/16&#10;1.1.1.1" spellcheck="false">${esc((preset.ips || []).join("\n"))}</textarea>
        </div>
        <div class="code-col">
          <div class="code-col-head">
            <span>ПРОЦЕССЫ (.EXE)</span>
            ${runningProcPickerHtml("prProcs")}
          </div>
          <textarea class="textarea" id="prProcs" placeholder="chrome.exe&#10;game.exe" spellcheck="false">${esc((preset.processes || []).join("\n"))}</textarea>
        </div>
      </div>

      <div class="save-bar">
        <label class="chk-inline">
          <span class="switch"><input type="checkbox" id="prAutoSort" checked /><span></span></span>
          <span>Автосортировка и удаление дублей при сохранении</span>
        </label>
        <button type="submit" class="btn sm primary">Сохранить пресет</button>
      </div>
    </form>
  `;
}

let lastRouteProbeTarget = null;

async function runLiveProbe() {
  const address = ($("#probeAddrInput")?.value || "").trim();
  const processName = ($("#probeProcInput")?.value || "").trim();
  const out = $("#probeVerdict");
  if (!out) return;

  if (!address && !processName) {
    lastRouteProbeTarget = null;
    out.innerHTML = `<span class="dim">Введите URL, домен, IP или host:port</span>`;
    return;
  }

  try {
    const res = await api.probeRoute({ address, processName });
    if (!res) return;
    lastRouteProbeTarget = typeof res.target === "string" ? res.target : null;
    const model = resolveTargetModel(res.target);
    const label = res.targetLabel || model.name;
    out.innerHTML = `
      <div>${esc(res.reason || "Совпадение найдено")}</div>
      ${res.matchedRule ? `<div class="dim mono" style="font-size:10.5px;margin-top:2px">${esc(res.matchedRule)}</div>` : ""}
      <div class="to" style="--c:${model.hex}"><i></i>${esc(label)}</div>
    `;
    if (resourceProbe.items.length > 0 && activeView === "vpns" && vpnsSubpage === "probe") {
      renderResourceProbeBody();
    }
  } catch (err) {
    out.innerHTML = `<span class="s-bad">${esc(err instanceof Error ? err.message : String(err))}</span>`;
  }
}

function scheduleProbe() {
  clearTimeout(probeTimer);
  probeTimer = setTimeout(() => void runLiveProbe(), 180);
}

function compareProbeItems(a, b) {
  const ta = Number.isFinite(a?.tier) ? a.tier : 5;
  const tb = Number.isFinite(b?.tier) ? b.tier : 5;
  if (ta !== tb) return ta - tb;
  const la = Number.isFinite(a?.ttfbMs) ? a.ttfbMs : (Number.isFinite(a?.totalMs) ? a.totalMs : 1e9);
  const lb = Number.isFinite(b?.ttfbMs) ? b.ttfbMs : (Number.isFinite(b?.totalMs) ? b.totalMs : 1e9);
  if (la !== lb) return la - lb;
  return String(a?.name || "").localeCompare(String(b?.name || ""), "ru");
}

function countProbeConfigsByScope() {
  const sources = state.config?.sources || getSources();
  const slots = getConfigSlots();
  let serverCount = 0;
  for (const src of sources) {
    for (const srv of src.servers || []) {
      if (srv.disabled) continue;
      if (Array.isArray(srv.outbounds) ? srv.outbounds.length > 0 : true) serverCount += 1;
    }
  }
  const sourcesById = new Map(sources.map((s) => [s.id, s]));
  let slotCount = 0;
  for (const sl of slots) {
    const src = sourcesById.get(sl.sourceId);
    if ((src?.servers || []).some((srv) => !srv.disabled)) slotCount += 1;
  }
  return { allCount: 1 + serverCount, slotsCount: 1 + slotCount, serverCount, slotCount };
}

function findDefaultBypassSlot() {
  const slots = getConfigSlots();
  if (!slots.length) return null;
  const cfg = state.config || {};

  // In Global mode, ONLY the active global slot determines routing — never mutate an unrelated slot.
  if (cfg.routingMode === "global") {
    const gSlot = slots.find((s) => s.id === cfg.globalSlotId);
    return gSlot && gSlot.routing?.mode !== "only" ? gSlot : null;
  }

  // In Split mode, target the slot that actually matched the current route probe (or defaultTarget slot).
  const matchedSlotId = String(lastRouteProbeTarget || "").startsWith("slot:")
    ? String(lastRouteProbeTarget).slice(5)
    : "";
  if (matchedSlotId) {
    const mSlot = slots.find((s) => s.id === matchedSlotId);
    return mSlot && mSlot.routing?.mode !== "only" ? mSlot : null;
  }

  const defSlotId = String(cfg.defaultTarget || "").startsWith("slot:")
    ? String(cfg.defaultTarget).slice(5)
    : "";
  if (defSlotId) {
    const dSlot = slots.find((s) => s.id === defSlotId);
    return dSlot && dSlot.routing?.mode !== "only" ? dSlot : null;
  }

  return null;
}

function isRuleHostInSlotList(slot, listName, ruleHost, ruleKind) {
  if (!slot || !ruleHost) return false;
  const list = slot.routing?.[listName];
  if (!list) return false;
  const arr = ruleKind === "ip" ? (list.ips || []) : (list.domains || []);
  const norm = ruleHost.toLowerCase();
  return arr.some((entry) => {
    const s = String(entry || "").trim().toLowerCase().replace(/^(domain|full):/, "").replace(/^\./, "");
    return s === norm;
  });
}

function rememberProbeHistory(addr) {
  const clean = String(addr || "").trim();
  if (!clean) return;
  probeHistory = [clean, ...probeHistory.filter((x) => x.toLowerCase() !== clean.toLowerCase())].slice(0, 6);
  try {
    localStorage.setItem("kord_probe_history", JSON.stringify(probeHistory));
  } catch { /* ignore */ }
}

function renderProbeTabChrome() {
  const runBtn = $("#btnProbeRun");
  if (runBtn) {
    runBtn.textContent = resourceProbe.running ? "Стоп" : "Прогнать";
    runBtn.classList.toggle("primary", !resourceProbe.running);
    runBtn.classList.toggle("danger", resourceProbe.running);
  }

  const scopeGroup = $("#probeScopeGroup");
  if (scopeGroup) {
    const counts = countProbeConfigsByScope();
    const allBtn = scopeGroup.querySelector('[data-probe-scope="all"]');
    const slotsBtn = scopeGroup.querySelector('[data-probe-scope="slots"]');
    if (allBtn) {
      allBtn.textContent = `Все конфиги (${counts.allCount})`;
      allBtn.classList.toggle("is-on", resourceProbe.scope === "all");
    }
    if (slotsBtn) {
      slotsBtn.textContent = `Только слоты (${counts.slotsCount})`;
      slotsBtn.classList.toggle("is-on", resourceProbe.scope === "slots");
    }
  }

  const sideBadge = $("#probeSideBadge");
  if (sideBadge) {
    if (resourceProbe.running) {
      sideBadge.hidden = false;
      sideBadge.textContent = `${resourceProbe.done}/${resourceProbe.total || "…"}`;
    } else if (resourceProbe.items.length > 0) {
      const okN = resourceProbe.items.filter((x) => x.status === "ok" || x.status === "redirect").length;
      sideBadge.hidden = false;
      sideBadge.textContent = `${okN}/${resourceProbe.items.length}`;
    } else {
      sideBadge.hidden = true;
    }
  }
}

function probeActionButtonsHtml(item, target) {
  const parts = [];
  const ruleHost = target?.ruleHost || "";
  const ruleKind = target?.ruleKind || "domain";

  if (item.kind === "server") {
    const sl = item.slotId ? getSlotById(item.slotId) : getConfigSlots().find((s) => s.sourceId === item.sourceId) || null;
    if (!sl && item.sourceId) {
      parts.push(`<button type="button" class="btn sm primary" data-probe-create-slot="${esc(item.sourceId)}" data-probe-create-srv="${esc(item.serverId)}" title="Создать VPN-слот на Карте с этим сервером">+ Слот</button>`);
    } else if (sl) {
      const isActive = sl.selectedServerId === item.serverId;
      if (isActive) {
        parts.push(`<span class="probe-pill active-tag" title="Активный сервер в слоте «${esc(sl.name)}»">Активен</span>`);
      } else {
        parts.push(`<button type="button" class="btn sm primary" data-probe-activate-slot="${esc(sl.id)}" data-probe-activate-srv="${esc(item.serverId)}" title="Переключить слот «${esc(sl.name)}» на этот сервер">Включить</button>`);
      }
      if (ruleHost) {
        const already = isRuleHostInSlotList(sl, "forceList", ruleHost, ruleKind);
        parts.push(
          already
            ? `<span class="probe-pill" title="Уже в принудительных правилах слота «${esc(sl.name)}»">В правилах</span>`
            : `<button type="button" class="btn sm" data-probe-add-rule="force" data-probe-slot="${esc(sl.id)}" title="Добавить ${esc(ruleHost)} в принудительные правила слота «${esc(sl.name)}»">+ В слот</button>`
        );
      }
    }
  } else if (item.kind === "slot" && item.slotId) {
    const sl = getSlotById(item.slotId);
    if (sl && ruleHost) {
      const already = isRuleHostInSlotList(sl, "forceList", ruleHost, ruleKind);
      parts.push(
        already
          ? `<span class="probe-pill" title="Уже в принудительных правилах слота «${esc(sl.name)}»">В правилах</span>`
          : `<button type="button" class="btn sm" data-probe-add-rule="force" data-probe-slot="${esc(sl.id)}" title="Добавить ${esc(ruleHost)} в принудительные правила слота «${esc(sl.name)}»">+ В слот</button>`
      );
    }
  } else if (item.kind === "direct" && ruleHost) {
    const bypassSlot = findDefaultBypassSlot();
    if (bypassSlot) {
      const already = isRuleHostInSlotList(bypassSlot, "bypassList", ruleHost, ruleKind);
      parts.push(
        already
          ? `<span class="probe-pill" title="Уже в исключениях слота «${esc(bypassSlot.name)}» (Напрямую)">В обходе</span>`
          : `<button type="button" class="btn sm" data-probe-add-rule="bypass" data-probe-slot="${esc(bypassSlot.id)}" title="Добавить ${esc(ruleHost)} в исключения слота «${esc(bypassSlot.name)}» (Напрямую)">В обход</button>`
      );
    }
  }

  return parts.join("");
}

function renderResourceProbeBody() {
  const body = $("#probeDynamicBody");
  if (!body) return;

  const prevTblWrap = body.querySelector(".probe-tbl-wrap");
  const prevProbeScrollTop = prevTblWrap ? prevTblWrap.scrollTop : 0;

  renderProbeTabChrome();

  const items = [...resourceProbe.items].sort(compareProbeItems);
  const completedItems = items.filter((x) => x.status !== "pending");
  const okItems = completedItems.filter((x) => x.status === "ok" || x.status === "redirect");
  const blockedItems = completedItems.filter((x) => x.status === "blocked");
  const failItems = completedItems.filter((x) => x.status === "fail" || x.status === "http_error");
  const best = okItems[0] || null;

  let html = "";

  if (resourceProbe.error) {
    html += `<div class="modal-err" style="margin-top:0">${esc(resourceProbe.error)}</div>`;
  }

  if (resourceProbe.running) {
    const pct = resourceProbe.total > 0 ? Math.round((resourceProbe.done / resourceProbe.total) * 100) : 0;
    const modeLabel = resourceProbe.target?.mode === "tcp" ? "TCP" : "HTTP/HTTPS";
    html += `
      <div class="probe-progress">
        <div class="probe-progress-row">
          <span>Проверка <b>${esc(resourceProbe.target?.displayTarget || resourceProbe.address)}</b> <span class="dim">(${modeLabel})</span></span>
          <span class="mono">${resourceProbe.done} / ${resourceProbe.total}</span>
        </div>
        <div class="probe-progress-track"><div class="probe-progress-fill" style="width:${pct}%"></div></div>
      </div>
    `;
  }

  if (!items.length && !resourceProbe.running) {
    const counts = countProbeConfigsByScope();
    const quickItems = probeHistory.length
      ? probeHistory
      : ["https://chatgpt.com", "https://www.youtube.com", "https://discord.com", "https://1.1.1.1"];
    html += `
      <div class="probe-empty-card">
        <h3>Подбор лучшего конфига под сайт или IP</h3>
        <p>Введите URL, домен или IP:port и нажмите «Прогнать». KORD проверит доступность ресурса через <b>Напрямую</b> и ${counts.serverCount > 0 ? `все ваши <b>${counts.serverCount}</b> VPN-конфигов` : "добавленные VPN-конфиги"}, отделит рабочие 200 OK от 403/геоблоков и отсортирует по скорости ответа.</p>
        <div class="probe-examples">
          ${quickItems.map((u) => `<button type="button" class="fchip" data-probe-example="${esc(u)}">${esc(u.replace(/^https?:\/\//, ""))}</button>`).join("")}
        </div>
      </div>
    `;
    body.innerHTML = html;
    return;
  }

  if (completedItems.length > 0) {
    if (best) {
      const msTxt = best.ttfbMs != null ? `${best.ttfbMs} мс` : "—";
      html += `
        <div class="probe-best">
          <div class="probe-best-info">
            <span class="probe-best-k">★ Лучший рабочий конфиг${resourceProbe.aborted ? " (остановлено)" : ""}</span>
            <div class="probe-best-v">
              <span>${esc(best.name)}</span>
              <span class="probe-pill ${esc(best.status)}">${esc(best.statusLabel)}</span>
              <span class="mono ${latClass(best.ttfbMs)}">${esc(msTxt)}</span>
              <span class="dim" style="font-size:11.5px;font-weight:400">работают ${okItems.length} из ${completedItems.length}</span>
            </div>
          </div>
          <div class="probe-best-acts">${probeActionButtonsHtml(best, resourceProbe.target)}</div>
        </div>
      `;
    } else if (!resourceProbe.running) {
      const blockedNote = blockedItems.length > 0
        ? `На ${blockedItems.length} конфигах ресурс ответил ограничением (403/451/429).`
        : "Ни один конфиг не смог открыть ресурс в отведённое время.";
      html += `
        <div class="probe-best is-none">
          <div class="probe-best-info">
            <span class="probe-best-k">Рабочий 2xx/3xx маршрут не найден</span>
            <div class="probe-best-v" style="font-size:12px;font-weight:500">${esc(blockedNote)}</div>
          </div>
        </div>
      `;
    }
  }

  const filterMode = resourceProbe.filter;
  const visible = items.filter((item) => {
    if (filterMode === "ok") return item.status === "ok" || item.status === "redirect";
    if (filterMode === "blocked") return item.status === "blocked";
    if (filterMode === "fail") return item.status === "fail" || item.status === "http_error";
    return true;
  });

  html += `
    <div class="probe-toolbar">
      <div class="fchips">
        <button type="button" class="fchip ${filterMode === "all" ? "is-on" : ""}" data-probe-filter="all">Все (${items.length})</button>
        <button type="button" class="fchip ${filterMode === "ok" ? "is-on" : ""}" data-probe-filter="ok">Работают (${okItems.length})</button>
        ${blockedItems.length > 0 ? `<button type="button" class="fchip ${filterMode === "blocked" ? "is-on" : ""}" data-probe-filter="blocked">Блок/403 (${blockedItems.length})</button>` : ""}
        ${failItems.length > 0 ? `<button type="button" class="fchip ${filterMode === "fail" ? "is-on" : ""}" data-probe-filter="fail">Ошибки (${failItems.length})</button>` : ""}
      </div>
      <div class="grow"></div>
      ${resourceProbe.target ? `<span class="dim mono" style="font-size:11px">${esc(resourceProbe.target.displayTarget)}</span>` : ""}
    </div>
  `;

  if (visible.length === 0) {
    html += `<div class="empty" style="padding:20px">Нет конфигов в выбранном фильтре.</div>`;
  } else {
    html += `
      <div class="probe-tbl-wrap">
        <table class="probe-tbl">
          <thead>
            <tr>
              <th style="text-align:center">#</th>
              <th>Конфиг</th>
              <th>Статус</th>
              <th>Задержка</th>
              <th style="text-align:right">Действие</th>
            </tr>
          </thead>
          <tbody>
            ${visible.map((item, idx) => {
              const isBestRow = best && item.id === best.id;
              const isPending = item.status === "pending";
              const latMain = item.ttfbMs != null ? `${item.ttfbMs} мс` : "—";
              const latDetails = [];
              if (item.tlsMs != null) latDetails.push(`TLS ${item.tlsMs}`);
              if (item.totalMs != null && item.totalMs !== item.ttfbMs) latDetails.push(`всего ${item.totalMs}`);
              const statusTitle = item.error
                ? item.error
                : (item.effectiveUrl && item.effectiveUrl !== resourceProbe.target?.url ? `→ ${item.effectiveUrl}` : "");
              const redirectHint = item.status === "redirect" && item.finalHost && item.finalHost !== resourceProbe.target?.host
                ? ` → ${item.finalHost}`
                : "";
              const sl = item.slotId ? getSlotById(item.slotId) : null;
              const slotBadge = item.kind === "server" && sl && sl.selectedServerId === item.serverId
                ? `<span class="probe-pill active-tag">${esc(sl.name)}</span>`
                : "";
              return `<tr class="${isBestRow ? "is-best" : ""} ${isPending ? "is-pending" : ""}" data-probe-row="${esc(item.id)}">
                <td class="probe-rank">${isBestRow ? "★" : String(idx + 1)}</td>
                <td>
                  <div class="probe-cfg-cell">
                    <span class="probe-cfg-dot" style="--c:${esc(item.color || "#f08a4b")}"></span>
                    <div style="min-width:0">
                      <div class="probe-cfg-name"><span>${esc(item.name)}</span>${slotBadge}</div>
                      <div class="probe-cfg-sub" title="${esc(item.subtitle || "")}">${esc(item.subtitle || "")}</div>
                    </div>
                  </div>
                </td>
                <td>
                  <span class="probe-pill ${esc(item.status)}" ${statusTitle ? `title="${esc(statusTitle)}"` : ""}>${esc(item.statusLabel || "—")}${esc(redirectHint)}</span>
                </td>
                <td>
                  <div class="probe-lat ${item.ttfbMs != null ? latClass(item.ttfbMs) : "dim"}">${esc(latMain)}</div>
                  ${latDetails.length ? `<div class="probe-lat-sub">${esc(latDetails.join(" · "))}</div>` : ""}
                </td>
                <td>
                  <div class="probe-acts">${probeActionButtonsHtml(item, resourceProbe.target)}</div>
                </td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  body.innerHTML = html;
  if (prevProbeScrollTop > 0) {
    const nextTblWrap = body.querySelector(".probe-tbl-wrap");
    if (nextTblWrap) nextTblWrap.scrollTop = prevProbeScrollTop;
  }
}

function renderProbeTab() {
  renderProbeTabChrome();
  renderResourceProbeBody();
}

async function cancelResourceProbe() {
  if (!resourceProbe.running) return;
  try {
    await api.cancelProbeConfigs();
  } catch { /* ignore */ }
}

async function startResourceProbe(explicitAddress = null) {
  const addrInput = explicitAddress !== null
    ? String(explicitAddress).trim()
    : ($("#probeAddrInput")?.value || "").trim();

  if (!addrInput) {
    resourceProbe.error = "Введите URL, домен или IP для проверки.";
    renderProbeTab();
    $("#probeAddrInput")?.focus();
    return;
  }

  resourceProbe.address = addrInput;
  rememberProbeHistory(addrInput);
  if ($("#probeAddrInput") && $("#probeAddrInput").value !== addrInput) {
    $("#probeAddrInput").value = addrInput;
  }
  void runLiveProbe();

  resourceProbe.running = true;
  resourceProbe.error = "";
  resourceProbe.aborted = false;
  resourceProbe.filter = "all";
  resourceProbe.done = 0;
  resourceProbe.total = 0;
  resourceProbe.items = [];
  renderProbeTab();

  try {
    const res = await api.probeConfigs({
      address: addrInput,
      scope: resourceProbe.scope
    });
    if (res?.runId && resourceProbe.runId && res.runId !== resourceProbe.runId) return;
    if (!res?.ok && !res?.aborted) {
      resourceProbe.running = false;
      resourceProbe.error = res?.error || "Не удалось выполнить проверку";
      if (Array.isArray(res?.results)) resourceProbe.items = res.results;
      renderProbeTab();
      return;
    }
    resourceProbe.running = false;
    resourceProbe.target = res.target || resourceProbe.target;
    resourceProbe.total = res.total ?? resourceProbe.total;
    resourceProbe.done = res.done ?? resourceProbe.done;
    resourceProbe.aborted = Boolean(res.aborted);
    if (Array.isArray(res.results)) resourceProbe.items = res.results;
    renderProbeTab();
  } catch (err) {
    resourceProbe.running = false;
    resourceProbe.error = err instanceof Error ? err.message : String(err);
    renderProbeTab();
  }
}

async function applyProbeActivateServer(slotId, serverId) {
  const sl = getSlotById(slotId);
  if (!sl) return;
  try {
    const res = await enqueueClientConfigOp(async () => {
      const r = await api.switchSlotServer(slotId, serverId);
      applyServerMutationResult(r);
      return r;
    });
    if (res?.ok === false) {
      toast(res.error || "Не удалось переключить сервер", "var(--bad)");
      return;
    }
    await refreshAll({ forceVpns: true });
    renderProbeTab();
    const src = getSourceById(sl.sourceId);
    const srv = (src?.servers || []).find((s) => s.id === serverId);
    toast(`Слот «${sl.name}» → ${srv?.name || "выбранный сервер"}`, sl.color || "var(--ok)");
  } catch (err) {
    toast(`Ошибка переключения: ${err instanceof Error ? err.message : String(err)}`, "var(--bad)");
  }
}

async function applyProbeAddRule(mode, slotId, ruleHost, ruleKind) {
  const sl = getSlotById(slotId);
  if (!sl || !ruleHost) return;
  const listKey = mode === "bypass" ? "bypassList" : "forceList";
  const fieldKey = ruleKind === "ip" ? "ips" : "domains";

  if (isRuleHostInSlotList(sl, listKey, ruleHost, ruleKind)) {
    toast(`${ruleHost} уже есть в правилах слота «${sl.name}»`, "var(--muted)");
    return;
  }

  await persistConfig((cfg) => {
    const targetSlot = cfg.slots.find((s) => s.id === slotId);
    if (!targetSlot) return;
    if (!targetSlot.routing) {
      targetSlot.routing = {
        mode: "exclude",
        bypassTorrents: false,
        bypassPresetIds: [],
        bypassList: { domains: [], ips: [], processes: [], ports: [], protocols: [], network: "" },
        onlyPresetIds: [],
        onlyList: { domains: [], ips: [], processes: [], ports: [], protocols: [], network: "" },
        forcePresetIds: [],
        forceList: { domains: [], ips: [], processes: [], ports: [], protocols: [], network: "" }
      };
    }
    if (!targetSlot.routing[listKey]) {
      targetSlot.routing[listKey] = { domains: [], ips: [], processes: [], ports: [], protocols: [], network: "" };
    }
    const existing = targetSlot.routing[listKey][fieldKey] || [];
    if (!existing.some((x) => String(x).trim().toLowerCase() === ruleHost.toLowerCase())) {
      targetSlot.routing[listKey][fieldKey] = [...existing, ruleHost];
    }
  });

  renderRulesSidebar();
  renderResourceProbeBody();
  void runLiveProbe();
  const globalHint = mode === "force" && state.config?.routingMode === "global" ? " (действует в режиме «По правилам»)" : "";
  toast(
    mode === "bypass"
      ? `${ruleHost} добавлен в обход слота «${sl.name}» (Напрямую)`
      : `${ruleHost} добавлен в принудительные правила слота «${sl.name}»${globalHint}`,
    mode === "bypass" ? "var(--ok)" : (sl.color || "var(--ok)")
  );
}

async function applyProbeCreateSlot(sourceId, serverId) {
  const src = getSourceById(sourceId);
  if (!src) return;
  const existingForSource = getConfigSlots().filter((sl) => sl.sourceId === sourceId);
  const nextIdx = getConfigSlots().length;
  const color = SLOT_COLORS[nextIdx % SLOT_COLORS.length];
  const newId = `slot-${Date.now().toString(36)}`;
  const newName = existingForSource.length ? `${src.name} #${existingForSource.length + 1}` : src.name;
  await persistConfig((cfg) => {
    cfg.slots.push({
      id: newId,
      sourceId,
      name: newName,
      color,
      isCopy: existingForSource.length > 0,
      selectedServerId: serverId || "__auto__",
      routing: {
        mode: "exclude",
        bypassTorrents: false,
        bypassPresetIds: [],
        bypassList: { domains: [], ips: [], processes: [], ports: [], protocols: [], network: "" },
        onlyPresetIds: [],
        onlyList: { domains: [], ips: [], processes: [], ports: [], protocols: [], network: "" },
        forcePresetIds: [],
        forceList: { domains: [], ips: [], processes: [], ports: [], protocols: [], network: "" }
      }
    });
  }, { refreshVpns: false, refreshRules: true });
  for (const item of resourceProbe.items) {
    if (item.kind === "server" && item.sourceId === sourceId && !item.slotId) {
      item.slotId = newId;
    }
  }
  renderProbeTab();
  toast(`Слот «${newName}» создан на Карте`, color);
}

// =============================================================================
// TAB 4: СОЕДИНЕНИЯ (Live Connections + sing-box Log)
// =============================================================================
function renderConnectionsTab({ force = false } = {}) {
  const logSide = $("#logSide");
  if (logSide) logSide.classList.toggle("is-collapsed", logCollapsed);
  const logBtn = $("#btnToggleLog");
  if (logBtn) logBtn.classList.toggle("is-open", !logCollapsed);
  const pauseBtn = $("#btnPauseConns");
  if (pauseBtn) {
    pauseBtn.classList.toggle("is-accent", connsPaused);
    pauseBtn.textContent = connsPaused ? "Продолжить" : "Пауза";
  }

  if (connsPaused && !force) return;

  const conns = state.liveConnections || [];
  const slotMap = getSlotMap();
  const mode = state.router.mode || "monitor";

  const logsEl = $("#engineLogs");
  logsEl.innerHTML = formatLogHtml(state.router.logs || []);
  logsEl.scrollTop = logsEl.scrollHeight;

  const liveBadge = $("#logLiveBadge");
  liveBadge.classList.toggle("off", mode === "monitor");
  liveBadge.innerHTML = `<i></i>${mode === "monitor" ? "остановлен" : "в эфире"}`;

  let totalDown = 0;
  let totalUp = 0;
  for (const c of conns) {
    totalDown += Number(c.download) || 0;
    totalUp += Number(c.upload) || 0;
  }
  const badge = $("#connsTrafficBadge");
  if (badge) badge.textContent = `↓ ${formatBytes(totalDown)} · ↑ ${formatBytes(totalUp)}`;

  const procNames = [...new Set(conns.map((c) => c.process).filter(Boolean))].sort();
  if (connAppFilter !== "all" && !procNames.includes(connAppFilter)) connAppFilter = "all";
  $("#connChips").innerHTML = [
    `<button type="button" class="fchip ${connAppFilter === "all" ? "is-on" : ""}" data-cproc="all">Все (${conns.length})</button>`,
    ...procNames.slice(0, 8).map((pn) => `<button type="button" class="fchip ${connAppFilter === pn ? "is-on" : ""}" data-cproc="${esc(pn)}">${esc(pn.replace(/\.exe$/i, ""))}</button>`)
  ].join("");

  const q = connQuery.toLowerCase();
  const rows = conns.filter((c) => {
    if (connAppFilter !== "all" && c.process !== connAppFilter) return false;
    const dest = resolveTargetModel(c.outbound, slotMap);
    if (q && !`${c.process} ${c.host} ${c.port} ${c.outbound} ${dest.name} ${c.rule}`.toLowerCase().includes(q)) return false;
    return true;
  });

  if (rows.length === 0) {
    $("#connsBody").innerHTML = `<tr><td colspan="5" class="empty">${
      mode === "monitor"
        ? "Включите Proxy или TUN вверху, чтобы видеть живые соединения через sing-box."
        : "Нет активных соединений по текущему фильтру."
    }</td></tr>`;
    return;
  }

  $("#connsBody").innerHTML = rows.slice(0, 140).map((c) => {
    const dest = resolveTargetModel(c.outbound, slotMap);
    const procStr = c.process || "—";
    return `<tr>
      <td><div class="proc" style="--c:${dest.hex}"><span class="bar"></span><b title="${esc(procStr)}">${esc(procStr.replace(/\.exe$/i, ""))}</b></div></td>
      <td><div class="addr-cell"><span class="proto">${esc((c.network || "tcp").toUpperCase())}</span><span class="mono ell" title="${esc(c.host)}:${esc(c.port)}">${esc(c.host)}:${esc(c.port)}</span></div></td>
      <td><span class="rt" style="--c:${dest.hex}" title="${esc(c.outbound)}"><i></i>${esc(dest.name)}</span></td>
      <td class="mono dim ell" title="${esc(c.rule || "default")}">${esc(c.rule || "по умолчанию")}</td>
      <td class="mono" style="text-align:right">↓${formatBytes(c.download)} <span class="dim">/ ↑${formatBytes(c.upload)}</span></td>
    </tr>`;
  }).join("");
}

// =============================================================================
// Navigation & Modals
// =============================================================================
function setVpnsSubpage(subpage, { focusInput = false } = {}) {
  vpnsSubpage = subpage === "probe" ? "probe" : "sources";
  const shell = $("#vpnsShell");
  const probeView = $("#probeView");
  if (shell) shell.hidden = vpnsSubpage === "probe";
  if (probeView) probeView.hidden = vpnsSubpage !== "probe";

  if (vpnsSubpage === "probe") {
    renderProbeTab();
    void runLiveProbe();
    if (focusInput && !($("#probeAddrInput")?.value || "").trim()) {
      setTimeout(() => $("#probeAddrInput")?.focus(), 20);
    }
  } else {
    renderVpnsTab({ forceDetail: true });
    renderProbeTabChrome();
  }
}

function goView(next) {
  if (activeView === "vpns" && next !== "vpns" && pendingServerDisabled.size > 0) {
    void flushPendingServerDisabled();
  }
  const alreadyOnVpns = activeView === "vpns" && next === "vpns";
  activeView = next;
  $$(".tab").forEach((t) => {
    const on = t.dataset.view === next;
    t.classList.toggle("is-active", on);
    t.setAttribute("aria-selected", String(on));
  });
  $$(".view").forEach((v) => v.classList.toggle("is-active", v.id === `view-${next}`));

  if (next === "map") {
    renderMap();
  } else if (next === "vpns") {
    if (alreadyOnVpns && vpnsSubpage === "probe") {
      setVpnsSubpage("sources");
    } else {
      setVpnsSubpage(vpnsSubpage);
    }
  } else if (next === "rules") {
    renderRulesSidebar();
    renderRulesEditor();
  } else if (next === "conns") {
    renderConnectionsTab();
  }
  scheduleNextPoll();
}

function openOverlay(idOrEl) {
  const el = typeof idOrEl === "string" ? $(`#${idOrEl}`) : idOrEl;
  el?.classList.add("open");
}

function closeOverlay(el) {
  el?.classList.remove("open");
}

function openVpnModal() {
  $("#vpnImportForm").reset();
  $("#vpnModalErr").hidden = true;
  $("#vpnHwidInput").placeholder = state.config?.hwid
    ? `По умолчанию: ${state.config.hwid}`
    : "По умолчанию используется HWID приложения";
  openOverlay("vpnOv");
  setTimeout(() => $("#vpnInput").focus(), 20);
}

function normalizeAppPathFilter(value) {
  return String(value || "")
    .trim()
    .replace(/\//g, "\\")
    .replace(/\\+/g, "\\")
    .replace(/^\\+|\\+$/g, "")
    .toLowerCase();
}

function normalizeAppProcessKey(value) {
  const s = String(value || "").trim().toLowerCase();
  if (!s) return "";
  return s.includes(".") ? s : `${s}.exe`;
}

function dedupeAppProcesses(raw) {
  const seen = new Set();
  const out = [];
  for (const item of raw || []) {
    const proc = String(item || "").trim();
    const key = normalizeAppProcessKey(proc);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(proc);
  }
  return out;
}

function findAppProcessConflicts(apps, processes, pathIncludes = "", excludeAppId = "") {
  const targetPath = normalizeAppPathFilter(pathIncludes);
  const existingByKey = new Map();
  for (const app of apps || []) {
    if (!app || (excludeAppId && app.id === excludeAppId)) continue;
    const appPath = normalizeAppPathFilter(app.pathIncludes);
    for (const proc of app.processes || []) {
      const procKey = normalizeAppProcessKey(proc);
      if (!procKey) continue;
      const compositeKey = `${procKey}\0${appPath}`;
      if (!existingByKey.has(compositeKey)) {
        existingByKey.set(compositeKey, { app, process: proc });
      }
    }
  }

  const conflicts = [];
  for (const proc of processes || []) {
    const procKey = normalizeAppProcessKey(proc);
    if (!procKey) continue;
    const match = existingByKey.get(`${procKey}\0${targetPath}`);
    if (match) {
      conflicts.push({
        process: proc,
        existingProcess: match.process,
        existingAppId: match.app.id,
        existingAppName: match.app.name || match.app.id,
        pathIncludes: String(pathIncludes || "").trim()
      });
    }
  }
  return conflicts;
}

function formatAppProcessConflictsError(conflicts) {
  if (!conflicts?.length) return "";
  if (conflicts.length === 1) {
    const c = conflicts[0];
    if (c.pathIncludes) {
      return `Процесс «${c.process}» с фильтром папки «${c.pathIncludes}» уже добавлен на карту в карточке «${c.existingAppName}».`;
    }
    return `Процесс «${c.process}» уже добавлен на карту в карточке «${c.existingAppName}». Отредактируйте её или укажите фильтр по папке.`;
  }
  const list = conflicts.map((c) => `${c.process} («${c.existingAppName}»)`).join(", ");
  return `Эти процессы уже добавлены на карту: ${list}.`;
}

function setAppModalError(msg = "") {
  const el = $("#appModalErr");
  if (!el) return;
  el.textContent = msg;
  el.hidden = !msg;
}

function openAppModal(editApp = null) {
  $("#appTargetInput").innerHTML = routeOptionsHtml(editApp?.target || state.config?.defaultTarget || "direct", true);
  updateRunningExesDatalist();
  setAppModalError("");
  const submitBtn = $("#appSubmitBtn");
  if (submitBtn) submitBtn.disabled = false;

  if (editApp) {
    $("#appEditId").value = editApp.id;
    $("#appTitle").textContent = "Редактировать приложение";
    $("#appSubtitle").textContent = "Измените процессы .exe, фильтр папки или маршрут по умолчанию.";
    $("#appSubmitBtn").textContent = "Сохранить";
    $("#appNameInput").value = editApp.name || "";
    $("#appProcsInput").value = (editApp.processes || []).join(", ");
    $("#appPathInput").value = editApp.pathIncludes || "";
    $("#appKindInput").value = editApp.kind || "app";
  } else {
    $("#appEditId").value = "";
    $("#appTitle").textContent = "Новое приложение";
    $("#appSubtitle").textContent = "Карточка появится слева на Карте, её штекер можно перетащить в любой VPN-слот.";
    $("#appSubmitBtn").textContent = "Добавить";
    $("#appForm").reset();
    $("#appTargetInput").value = state.config?.defaultTarget || "direct";
  }

  openOverlay("appOv");
  setTimeout(() => $("#appNameInput").focus(), 20);
}

// --- Standalone Autostart Modal ---
function renderAutostartStatus(st) {
  const box = $("#autoSchedBox");
  const chip = $("#autoSchedChip");
  const btnInst = $("#btnInstallAutostart");
  const btnRem = $("#btnRemoveAutostart");

  if (st?.installed && st?.pathMismatch) {
    box.classList.remove("ok");
    chip.className = "chip warn";
    chip.innerHTML = "<i></i>Путь устарел";
    $("#autoSchedTitle").textContent = "Задача указывает на старый или отсутствующий .exe";
    $("#autoSchedSub").textContent = `${st.exePath || st.command || "неизвестный путь"} — нажмите «Обновить» для Kord.exe`;
    btnInst.textContent = "Обновить";
    btnInst.className = "btn primary";
    btnRem.hidden = false;
  } else if (st?.installed) {
    box.classList.add("ok");
    chip.className = "chip";
    chip.innerHTML = "<i></i>Включён";
    $("#autoSchedTitle").textContent = "Задача в Планировщике Windows активна";
    $("#autoSchedSub").textContent = `${st.taskName || "ProxyRouterStudio_AutoStart"} · ${st.elevated ? "права Админа, без UAC" : "обычные права"}${st.minimized ? " · в трей" : ""}`;
    btnInst.textContent = "Обновить";
    btnInst.className = "btn";
    btnRem.hidden = false;
  } else {
    box.classList.remove("ok");
    chip.className = "chip off";
    chip.innerHTML = "<i></i>Выключен";
    $("#autoSchedTitle").textContent = "Автозапуск Windows не настроен";
    $("#autoSchedSub").textContent = "Создаст задачу в Планировщике Windows (права Админа для TUN, без UAC)";
    btnInst.textContent = "Включить";
    btnInst.className = "btn primary";
    btnRem.hidden = true;
  }
}

async function openAutostartModal() {
  const auto = state.config?.autostart || {};
  $("#autoMinimizedInput").checked = auto.startMinimized !== false;
  const sm = auto.startupMode || "proxy";
  $("#autoStartupModeInput").value = sm;
  $("#seqModeLabel").textContent = { tun: "TUN", proxy: "Proxy", monitor: "Мониторинг" }[sm] || sm;
  $("#autoMsg").textContent = "Настройки применяются при следующем запуске.";
  openOverlay("autoOv");
  try {
    const st = await api.autostartStatus();
    renderAutostartStatus(st);
  } catch (err) {
    $("#autoMsg").textContent = `Ошибка проверки: ${err instanceof Error ? err.message : String(err)}`;
  }
}

// =============================================================================
// Event Wiring
// =============================================================================
$("#winMin").addEventListener("click", () => void api.winMinimize());
$("#winMax").addEventListener("click", () => void api.winToggleMaximize());
$("#winClose").addEventListener("click", () => void api.winClose());
$("#errorBannerClose").addEventListener("click", () => {
  showError("");
  if (state.router) state.router.lastError = null;
  void api.clearRouterError?.();
});

$$(".tab").forEach((t) => t.addEventListener("click", () => goView(t.dataset.view)));

// Routing mode (Split / Global)
$$(".rmode button").forEach((btn) => {
  btn.addEventListener("click", () => void setRoutingMode(btn.dataset.rmode));
});
$("#btnBackToSplit").addEventListener("click", () => void setRoutingMode("split"));

// Engine mode (Выкл / Proxy / TUN)
$$(".mode button").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const mode = btn.dataset.mode;
    showError("");
    btn.disabled = true;
    try {
      const res = await api.setRouterMode(mode);
      if (!res?.ok) {
        if (res?.needsAdmin) {
          if (confirm("Для режима TUN (полный перехват приложений, игр и разделение трафика по портам) нужны права администратора. Перезапустить от имени администратора?")) {
            await api.relaunchAdmin();
            return;
          }
        } else {
          showError(res?.error || "Не удалось переключить режим движка");
        }
      } else {
        toast({
          tun: "TUN включён — игры и приложения идут по карте",
          proxy: `Proxy включён на 127.0.0.1:${state.config.routerPort}`,
          monitor: "Роутер остановлен — режим мониторинга"
        }[mode], mode === "monitor" ? "var(--muted)" : "var(--ok)");
      }
      await refreshAll();
    } finally {
      btn.disabled = false;
    }
  });
});

$("#btnRefresh").addEventListener("click", async () => {
  await refreshAll({ forceRules: activeView === "rules", forceVpns: activeView === "vpns" });
  toast("Состояние обновлено");
});

function setHideInactiveApps(nextValue) {
  hideInactiveApps = Boolean(nextValue);
  localStorage.setItem("prs_hide_inactive", hideInactiveApps ? "1" : "0");
  renderMap();
  if (sel?.kind === "app" && sel.id !== "__default__") {
    void loadProcessInspection(sel.id, false);
  }
  const hiddenCount = (state.snapshot?.apps || []).filter((a) => !a.running).length;
  toast(
    hideInactiveApps
      ? (hiddenCount > 0 ? `Скрыто неактивных приложений: ${hiddenCount}` : "Показаны только активные приложения")
      : "Показаны все приложения"
  );
}

function setHideInactiveSlots(nextValue) {
  hideInactiveSlots = Boolean(nextValue);
  localStorage.setItem("prs_hide_inactive_slots", hideInactiveSlots ? "1" : "0");
  renderMap();
  const slots = buildSlotModels();
  const slotMap = new Map(slots.map((s) => [s.id, s]));
  const apps = getVisibleApps(slots);
  const allLinks = getAllLinks(slotMap, apps);
  const ctx = getSlotActivityContext(slots, slotMap, allLinks, state.config?.routingMode === "global");
  const hiddenCount = slots.filter((s) => !s.isDirect && !isSlotActiveOnMap(s, ctx)).length;
  toast(
    hideInactiveSlots
      ? (hiddenCount > 0 ? `Скрыто неактивных VPN-профилей: ${hiddenCount}` : "Показаны только активные VPN-профили")
      : "Показаны все VPN-профили"
  );
}

function revealSlotIfHidden(slotId) {
  if (!hideInactiveSlots || !slotId) return;
  const slots = buildSlotModels();
  const slotMap = new Map(slots.map((s) => [s.id, s]));
  const apps = getVisibleApps(slots);
  const allLinks = getAllLinks(slotMap, apps);
  const ctx = getSlotActivityContext(slots, slotMap, allLinks, state.config?.routingMode === "global");
  const target = slotMap.get(`slot:${slotId}`);
  if (target && !isSlotActiveOnMap(target, ctx)) {
    hideInactiveSlots = false;
    localStorage.setItem("prs_hide_inactive_slots", "0");
  }
}

$("#btnHideInactive").addEventListener("click", () => setHideInactiveApps(!hideInactiveApps));
$("#btnHideInactiveSlots").addEventListener("click", () => setHideInactiveSlots(!hideInactiveSlots));
$("#btnAddApp").addEventListener("click", () => openAppModal(null));
$("#btnAddVpnMap").addEventListener("click", () => openVpnModal());
$("#btnOpenVpnModal").addEventListener("click", () => openVpnModal());

$("#btnTestAll").addEventListener("click", async () => {
  const slots = buildSlotModels().filter((s) => s.online);
  slots.forEach((s) => testingTargets.add(`ping:${s.target}`));
  renderMap();
  try {
    await api.testAll();
    await refreshAll();
    toast("Проверка всех выходов завершена", "var(--ok)");
  } catch (err) {
    toast(`Ошибка теста: ${err instanceof Error ? err.message : String(err)}`, "var(--bad)");
  } finally {
    slots.forEach((s) => testingTargets.delete(`ping:${s.target}`));
    if (activeView === "map") renderMap();
  }
});

// --- Board Drag-and-Drop of SVG Patch Plugs + Marquee Multi-Selection ---
const board = $("#board");

function cleanupDragVisuals() {
  board.classList.remove("dragging");
  $$(".slot-card.drop-over", board).forEach((el) => el.classList.remove("drop-over"));
  $$("#cables .cable.is-unplugged").forEach((el) => el.classList.remove("is-unplugged"));
  const tmp = $("#tempCable");
  if (tmp) tmp.innerHTML = "";
}

function armSuppressNextBoardClick() {
  suppressNextBoardClick = true;
  setTimeout(() => { suppressNextBoardClick = false; }, 0);
}

board.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;

  const jack = e.target.closest(".jack[data-key]");
  const plug = !jack ? e.target.closest(".plug-handle[data-key]") : null;
  if (jack || plug) {
    const key = (jack || plug).dataset.key;
    if (!key) return;
    const anchorJack = jack || $(`.jack[data-key="${CSS.escape(key)}"]`, board);
    if (!anchorJack) return;
    e.preventDefault();

    const B = board.getBoundingClientRect();
    const ctrOf = (el) => {
      const r = el.getBoundingClientRect();
      return { x: (r.left + r.right) / 2 - B.left, y: (r.top + r.bottom) / 2 - B.top };
    };
    const a = ctrOf(anchorJack);
    const appId = key === "__default__" ? "__default__" : key.split(":")[0];

    let batchAppIds = null;
    let batchAnchors = [a];
    let dragKeys = [key];

    if (selectedAppIds.size > 1 && appId !== "__default__" && selectedAppIds.has(appId)) {
      batchAppIds = [...selectedAppIds];
      batchAnchors = [];
      dragKeys = [];
      for (const id of batchAppIds) {
        const jEl = $(`.jack[data-key="${CSS.escape(id)}"]`, board)
          || $(`.jack[data-key="${CSS.escape(id)}:rest"]`, board)
          || $(`.card[data-app="${CSS.escape(id)}"] .jack[data-key]`, board);
        if (jEl) {
          batchAnchors.push(ctrOf(jEl));
          dragKeys.push(jEl.dataset.key);
        }
      }
      if (!batchAnchors.length) {
        batchAnchors = [a];
        dragKeys = [key];
      } else if (!dragKeys.includes(key)) {
        dragKeys.push(key);
      }
    }

    drag = {
      source: plug ? "plug" : "jack",
      key,
      originSlot: plug?.dataset.slot || null,
      a,
      batchAppIds,
      batchAnchors,
      dragKeys,
      sx: e.clientX,
      sy: e.clientY,
      moved: false,
      over: null
    };
    return;
  }

  // Marquee selection on empty canvas space
  if (e.target.closest(".card, button, input, select, textarea, a, .global-banner, .force-global-strip, .multi-select-bar, .col-head")) {
    return;
  }
  const bg = $("#boardGrid");
  if (bg && e.target === bg) {
    const bgr = bg.getBoundingClientRect();
    if (e.clientX > bgr.left + bg.clientWidth || e.clientY > bgr.top + bg.clientHeight) return;
  }

  const B = board.getBoundingClientRect();
  const sx = Math.max(0, Math.min(B.width, e.clientX - B.left));
  const sy = Math.max(0, Math.min(B.height, e.clientY - B.top));
  const additive = e.ctrlKey || e.metaKey || e.shiftKey;
  const prevSelection = new Set(selectedAppIds);
  const baseSelection = new Set();
  if (additive) {
    for (const id of selectedAppIds) baseSelection.add(id);
    if (sel?.kind === "app" && sel.id !== "__default__") baseSelection.add(sel.id);
  }

  marquee = {
    sx,
    sy,
    x: sx,
    y: sy,
    clientSx: e.clientX,
    clientSy: e.clientY,
    moved: false,
    additive,
    baseSelection,
    prevSelection
  };
});

window.addEventListener("pointermove", (e) => {
  if (marquee) {
    if (!marquee.moved && Math.hypot(e.clientX - marquee.clientSx, e.clientY - marquee.clientSy) < 5) {
      return;
    }
    const B = board.getBoundingClientRect();
    const x = Math.max(0, Math.min(B.width, e.clientX - B.left));
    const y = Math.max(0, Math.min(B.height, e.clientY - B.top));
    marquee.x = x;
    marquee.y = y;

    if (!marquee.moved) {
      marquee.moved = true;
      lastAppsHtml = "";
      lastSlotsHtml = "";
      board.classList.add("is-marqueeing");
      if (!marquee.additive) {
        $$(".card.is-sel", board).forEach((el) => el.classList.remove("is-sel"));
      }
    }

    const left = Math.min(marquee.sx, x);
    const top = Math.min(marquee.sy, y);
    const width = Math.abs(x - marquee.sx);
    const height = Math.abs(y - marquee.sy);
    const right = left + width;
    const bottom = top + height;

    const box = $("#marqueeBox");
    if (box) {
      box.hidden = false;
      box.style.left = `${left}px`;
      box.style.top = `${top}px`;
      box.style.width = `${width}px`;
      box.style.height = `${height}px`;
    }

    const nextIds = new Set(marquee.additive ? marquee.baseSelection : []);
    const cards = $$('#appsList .card.app[data-app]:not([data-app="__default__"])', board);
    for (const card of cards) {
      const r = card.getBoundingClientRect();
      const cl = r.left - B.left;
      const ct = r.top - B.top;
      const cr = r.right - B.left;
      const cb = r.bottom - B.top;
      if (!(cr < left || cl > right || cb < top || ct > bottom)) {
        nextIds.add(card.dataset.app);
      }
    }

    selectedAppIds = nextIds;
    for (const card of cards) {
      card.classList.toggle("is-sel", selectedAppIds.has(card.dataset.app));
    }
    return;
  }

  if (!drag) return;
  if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 4) return;
  if (!drag.moved) {
    drag.moved = true;
    board.classList.add("dragging");
    for (const k of drag.dragKeys) {
      const cableEl = $(`#cables .cable[data-key="${CSS.escape(k)}"]`);
      if (cableEl) cableEl.classList.add("is-unplugged");
    }
  }
  const B = board.getBoundingClientRect();
  const p = { x: e.clientX - B.left, y: e.clientY - B.top };
  const overEl = document.elementFromPoint(e.clientX, e.clientY)?.closest(".slot-card");
  $$(".slot-card", board).forEach((el) => el.classList.toggle("drop-over", el === overEl));
  drag.over = overEl ? overEl.dataset.slot : null;

  const color = drag.over ? (getSlotMap().get(drag.over)?.hex || "#ebe6db") : "#ebe6db";
  const plugAnchor = { x: p.x + 12, y: p.y };
  const cableEnd = { x: plugAnchor.x - 26, y: plugAnchor.y };
  const tmp = $("#tempCable");
  if (tmp) {
    const pathsHtml = drag.batchAnchors.map((anchor) => {
      const { d } = cablePath(anchor, cableEnd);
      return `<path class="c-shadow" d="${d}"/>
        <path class="c-core" d="${d}"/>
        <path class="c-sheen" d="${d}"/>`;
    }).join("");

    let badgeHtml = "";
    if (drag.batchAppIds?.length > 1) {
      const label = `${drag.batchAppIds.length} прил.`;
      const bw = Math.max(58, label.length * 7.2 + 16);
      const bx = p.x + 18;
      const by = p.y - 28;
      badgeHtml = `<g class="drag-batch-pill" transform="translate(${bx},${by})">
        <rect x="0" y="0" width="${bw}" height="22" rx="11" fill="#161b1d" stroke="${color}" stroke-width="1.25"/>
        <text x="${bw / 2}" y="14.5" text-anchor="middle" fill="#ebe6db" font-size="11" font-weight="600" font-family="var(--f-mono)">${esc(label)}</text>
      </g>`;
    }

    tmp.innerHTML = `<g style="--c:${color}">
      ${pathsHtml}
      ${plugSvg(plugAnchor)}
    </g>${badgeHtml}`;
  }
});

window.addEventListener("pointerup", async () => {
  if (marquee) {
    const m = marquee;
    marquee = null;
    board.classList.remove("is-marqueeing");
    const box = $("#marqueeBox");
    if (box) box.hidden = true;

    if (m.moved) {
      armSuppressNextBoardClick();
      if (selectedAppIds.size === 1) {
        const onlyId = [...selectedAppIds][0];
        selectedAppIds.clear();
        sel = { kind: "app", id: onlyId };
        lastSelectedAppId = onlyId;
        lastInspectorTrigger = { ...sel };
        renderMap();
        void loadProcessInspection(onlyId, true);
      } else if (selectedAppIds.size > 1) {
        sel = null;
        inspectedProc = null;
        lastSelectedAppId = [...selectedAppIds].at(-1) || null;
        renderMap();
      } else {
        sel = null;
        inspectedProc = null;
        renderMap();
      }
    }
    return;
  }

  if (!drag) return;
  const d = drag;
  drag = null;
  cleanupDragVisuals();

  if (!d.moved) {
    const appId = d.key === "__default__" ? "__default__" : d.key.split(":")[0];
    selectedAppIds.clear();
    sel = { kind: "app", id: appId };
    if (appId !== "__default__") lastSelectedAppId = appId;
    lastInspectorTrigger = { ...sel };
    renderMap();
    if (appId !== "__default__") void loadProcessInspection(appId, true);
    return;
  }

  armSuppressNextBoardClick();
  if (d.over) {
    if (d.batchAppIds?.length > 1) {
      await updateMultipleAppsRoute(d.batchAppIds, d.over);
    } else {
      await updateLinkRoute(d.key, d.over);
    }
  }
});

window.addEventListener("pointercancel", () => {
  if (drag) {
    drag = null;
    cleanupDragVisuals();
  }
  if (marquee) {
    const m = marquee;
    marquee = null;
    board.classList.remove("is-marqueeing");
    const box = $("#marqueeBox");
    if (box) box.hidden = true;
    if (m.moved) {
      selectedAppIds = new Set(m.prevSelection);
      lastAppsHtml = "";
      lastSlotsHtml = "";
      renderMap();
    }
  }
});

// Multi-select bulk toolbar actions
$("#multiSelectBar").addEventListener("click", async (e) => {
  e.stopPropagation();
  const routeChip = e.target.closest("[data-multi-route]");
  if (routeChip) {
    await updateMultipleAppsRoute([...selectedAppIds], routeChip.dataset.multiRoute);
    return;
  }
  if (e.target.closest("#btnMultiResetConns")) {
    const selectedApps = (state.snapshot?.apps || state.config?.apps || []).filter((a) => selectedAppIds.has(a.id));
    const procs = [...new Set(selectedApps.flatMap((a) => a.processes || []).filter(Boolean))];
    if (!procs.length) {
      toast("Нет процессов для сброса", "var(--muted)");
      return;
    }
    await api.resetAppConnections(procs);
    await refreshAll();
    toast(`Соединения сброшены (${selectedApps.length} ${plural(selectedApps.length, "приложение", "приложения", "приложений")})`, "var(--ok)");
    return;
  }
  if (e.target.closest("#btnMultiDelete")) {
    const ids = [...selectedAppIds];
    if (!ids.length) return;
    if (!confirm(`Удалить выбранные приложения (${ids.length} шт.) с карты?`)) return;
    const idSet = new Set(ids);
    selectedAppIds.clear();
    sel = null;
    inspectedProc = null;
    await persistConfig((cfg) => {
      cfg.apps = cfg.apps.filter((a) => !idSet.has(a.id));
    });
    toast(`Удалено приложений: ${ids.length}`);
    return;
  }
  if (e.target.closest("#btnMultiClear")) {
    clearAllSelections();
  }
});

$("#multiSelectBar").addEventListener("change", async (e) => {
  e.stopPropagation();
  const routeSel = e.target.closest("#multiRouteSelect");
  if (!routeSel || !routeSel.value) return;
  const nextTarget = routeSel.value;
  routeSel.value = "";
  await updateMultipleAppsRoute([...selectedAppIds], nextTarget);
});

// Board inline server select change
board.addEventListener("change", async (e) => {
  const srvSel = e.target.closest("[data-slot-server]");
  if (!srvSel) return;
  const slotId = srvSel.dataset.slotServer;
  const serverId = srvSel.value;
  srvSel.disabled = true;
  try {
    const res = await api.switchSlotServer(slotId, serverId);
    applyServerMutationResult(res);
    if (res?.ok === false) {
      showError(res.error || "Не удалось переключить сервер");
      lastSlotsHtml = "";
      lastInspectorHtml = "";
      renderVisible();
    } else {
      await refreshAll();
      const s = getSlotMap().get(`slot:${slotId}`);
      toast(`${s?.name || "Слот"} → ${serverId === "__auto__" ? "Авто (быстрейший)" : (s?.activeServerName || "сервер переключён")}`, s?.hex);
    }
  } finally {
    srvSel.disabled = false;
  }
});

// Board clicks (buttons inside slot cards + card selection)
board.addEventListener("click", async (e) => {
  if (suppressNextBoardClick) {
    suppressNextBoardClick = false;
    return;
  }
  if (e.target.closest(".jack, .plug-handle, select, .multi-select-bar")) return;

  if (e.target.closest("#btnEmptyAddVpn")) {
    openVpnModal();
    return;
  }
  if (e.target.closest("#btnShowHiddenApps")) {
    setHideInactiveApps(false);
    return;
  }
  if (e.target.closest("#btnShowHiddenSlots")) {
    setHideInactiveSlots(false);
    return;
  }

  const tBtn = e.target.closest("[data-test]");
  if (tBtn) {
    void runTargetTest(tBtn.dataset.target, tBtn.dataset.test);
    return;
  }

  const dupBtn = e.target.closest("[data-dup-slot]");
  if (dupBtn) {
    const slotId = dupBtn.dataset.dupSlot;
    const res = await api.duplicateSlot(slotId);
    applyServerMutationResult(res);
    if (res?.ok === false) {
      showError(res.error || "Не удалось дублировать слот");
    } else {
      await refreshAll({ forceRules: true });
      const newSlotId = res?.slotId || res?.slot?.id;
      if (newSlotId) {
        revealSlotIfHidden(newSlotId);
        selectedAppIds.clear();
        sel = { kind: "slot", id: `slot:${newSlotId}` };
      }
      renderMap();
      toast(`Слот дублирован: ${res?.slot?.name || "копия"}`, res?.slot?.color || "var(--ok)");
    }
    return;
  }

  const globBtn = e.target.closest("[data-global-slot]");
  if (globBtn) {
    const slotId = globBtn.dataset.globalSlot;
    const alreadyGlobal = state.config.routingMode === "global" && state.config.globalSlotId === slotId;
    await setRoutingMode(alreadyGlobal ? "split" : "global", slotId);
    return;
  }

  const openForceBtn = e.target.closest("[data-open-force-slot]");
  if (openForceBtn) {
    rulesSel = { kind: "slot", id: openForceBtn.dataset.openForceSlot };
    slotRuleTab = "force";
    goView("rules");
    return;
  }

  const rulesBtn = e.target.closest("[data-slot-rules]");
  if (rulesBtn) {
    rulesSel = { kind: "slot", id: rulesBtn.dataset.slotRules };
    slotRuleTab = "primary";
    goView("rules");
    return;
  }

  if (e.target.closest(".act")) return;

  const card = e.target.closest("[data-app],[data-slot]");
  if (!card) {
    if (!e.target.closest("button, input, select, a, .card, .global-banner, .force-global-strip, .multi-select-bar")) {
      clearAllSelections();
    }
    return;
  }
  if (card.dataset.app) {
    const appId = card.dataset.app;
    if (appId === "__default__") {
      selectedAppIds.clear();
      sel = { kind: "app", id: "__default__" };
      lastInspectorTrigger = { ...sel };
      inspectedProc = null;
      renderMap();
      return;
    }

    if (e.shiftKey) {
      const visibleIds = $$('#appsList .card.app[data-app]:not([data-app="__default__"])', board).map((el) => el.dataset.app);
      const anchorId = (lastSelectedAppId && visibleIds.includes(lastSelectedAppId))
        ? lastSelectedAppId
        : (sel?.kind === "app" && visibleIds.includes(sel.id) ? sel.id : null);
      if (anchorId) {
        const i1 = visibleIds.indexOf(anchorId);
        const i2 = visibleIds.indexOf(appId);
        const [lo, hi] = i1 <= i2 ? [i1, i2] : [i2, i1];
        const range = visibleIds.slice(lo, hi + 1);
        const nextSet = (e.ctrlKey || e.metaKey) ? new Set(selectedAppIds) : new Set();
        if ((e.ctrlKey || e.metaKey) && sel?.kind === "app" && sel.id !== "__default__") {
          nextSet.add(sel.id);
        }
        for (const id of range) nextSet.add(id);
        if (nextSet.size === 1) {
          const onlyId = [...nextSet][0];
          selectedAppIds.clear();
          sel = { kind: "app", id: onlyId };
          lastInspectorTrigger = { ...sel };
          renderMap();
          void loadProcessInspection(onlyId, true);
        } else {
          selectedAppIds = nextSet;
          sel = null;
          inspectedProc = null;
          renderMap();
        }
        return;
      }
    }

    if (e.ctrlKey || e.metaKey) {
      if (sel?.kind === "app" && sel.id !== "__default__") {
        selectedAppIds.add(sel.id);
      }
      if (selectedAppIds.has(appId)) {
        selectedAppIds.delete(appId);
      } else {
        selectedAppIds.add(appId);
        lastSelectedAppId = appId;
      }
      if (selectedAppIds.size === 0) {
        sel = null;
        inspectedProc = null;
        renderMap();
      } else if (selectedAppIds.size === 1) {
        const onlyId = [...selectedAppIds][0];
        selectedAppIds.clear();
        sel = { kind: "app", id: onlyId };
        lastSelectedAppId = onlyId;
        lastInspectorTrigger = { ...sel };
        renderMap();
        void loadProcessInspection(onlyId, true);
      } else {
        sel = null;
        inspectedProc = null;
        renderMap();
      }
      return;
    }

    selectedAppIds.clear();
    sel = { kind: "app", id: appId };
    lastSelectedAppId = appId;
    lastInspectorTrigger = { ...sel };
    renderMap();
    void loadProcessInspection(appId, true);
  } else if (card.dataset.slot) {
    selectedAppIds.clear();
    sel = { kind: "slot", id: card.dataset.slot };
    lastInspectorTrigger = { ...sel };
    inspectedProc = null;
    renderMap();
  }
});

// Keyboard accessibility for patch plugs & cards
board.addEventListener("keydown", async (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  const j = e.target.closest(".jack[data-key]");
  if (j) {
    e.preventDefault();
    const slots = buildSlotModels();
    const ids = slots.map((s) => s.id);
    const links = getAllLinks(new Map(slots.map((s) => [s.id, s])));
    const cur = links.find((l) => l.key === j.dataset.key)?.slotTarget || ids[0];
    const next = ids[(ids.indexOf(cur) + 1) % ids.length];
    await updateLinkRoute(j.dataset.key, next);
    $(`.jack[data-key="${CSS.escape(j.dataset.key)}"]`)?.focus();
    return;
  }

  const card = e.target.closest("[data-app],[data-slot]");
  if (!card || e.target !== card) return;
  e.preventDefault();
  if (card.dataset.app) {
    selectedAppIds.clear();
    sel = { kind: "app", id: card.dataset.app };
    if (card.dataset.app !== "__default__") lastSelectedAppId = card.dataset.app;
    lastInspectorTrigger = { ...sel };
    renderMap();
    if (card.dataset.app !== "__default__") void loadProcessInspection(card.dataset.app, true);
  } else if (card.dataset.slot) {
    selectedAppIds.clear();
    sel = { kind: "slot", id: card.dataset.slot };
    lastInspectorTrigger = { ...sel };
    inspectedProc = null;
    renderMap();
  }
  requestAnimationFrame(() => {
    $("#inspector [data-close-inspector]")?.focus();
  });
});

$("#boardGrid").addEventListener("scroll", () => drawCables());

// --- Inspector Events ---
async function commitInspectorSlotName(input) {
  const slotId = input.dataset.slotId;
  const nextName = input.value.trim();
  const sl = getSlotById(slotId);
  if (!sl || !nextName || nextName === sl.name) {
    if (sl) input.value = sl.name;
    return;
  }
  await persistConfig((cfg) => {
    const target = cfg.slots.find((x) => x.id === slotId);
    if (target) target.name = nextName;
  }, { refreshRules: true });
  toast(`Слот переименован: ${nextName}`, sl.color);
}

async function commitInspectorSlotPort(input) {
  const slotId = input.dataset.slotId;
  const sl = getSlotById(slotId);
  if (!sl) return;
  const raw = input.value.trim();
  const nextPort = raw === "" ? null : Number(raw);
  if (nextPort !== null && (!Number.isInteger(nextPort) || nextPort < 1024 || nextPort > 65535)) {
    input.value = sl.localPort ?? "";
    toast("Порт должен быть от 1024 до 65535", "var(--bad)");
    return;
  }
  if (nextPort === (sl.localPort ?? null)) return;
  await persistConfig((cfg) => {
    const target = cfg.slots.find((x) => x.id === slotId);
    if (target) target.localPort = nextPort;
  });
  const updated = getSlotById(slotId);
  toast(
    updated?.localPort ? `${sl.name}: порт :${updated.localPort}` : `${sl.name}: локальный порт выключен`,
    sl.color
  );
}

async function saveSlotFallback(slotId, updater, { toastMsg = "", toastColor = "" } = {}) {
  return enqueueClientConfigOp(async () => {
    const sl = getSlotById(slotId);
    if (!sl) return false;
    const nextFb = structuredClone(sl.fallback || getDefaultSlotFallback());
    updater(nextFb);
    const res = await api.updateSlotFallback(slotId, nextFb);
    applyServerMutationResult(res);
    if (res?.ok === false) {
      lastInspectorHtml = "";
      lastSlotsHtml = "";
    }
    renderVisible();
    if (res?.ok === false) {
      showError(res.error || "Ошибка сохранения настроек авто-резерва");
      return false;
    }
    if (toastMsg) toast(toastMsg, toastColor || sl.color);
    return true;
  });
}

async function commitFallbackParamInput(input) {
  const slotId = input.dataset.slotId;
  const param = input.dataset.fbParam;
  if (!slotId || !param) return;
  const sl = getSlotById(slotId);
  if (!sl) return;
  const fb = sl.fallback || getDefaultSlotFallback();
  const limits = {
    failThreshold: [1, 10, 3],
    recoverThreshold: [1, 10, 2],
    intervalSec: [5, 300, 20]
  };
  const [min, max, def] = limits[param] || [1, 100, 3];
  const raw = Math.round(Number(input.value));
  const clamped = Number.isFinite(raw) ? Math.max(min, Math.min(max, raw)) : def;
  input.value = String(clamped);
  if (clamped === fb[param]) return;
  await saveSlotFallback(slotId, (f) => { f[param] = clamped; });
}

document.addEventListener("click", (e) => {
  const portBtn = e.target.closest("[data-copy-port]");
  if (!portBtn) return;
  e.stopPropagation();
  const port = portBtn.dataset.copyPort;
  if (!port) return;
  const addr = `http://127.0.0.1:${port}`;
  navigator.clipboard?.writeText(addr).catch(() => {});
  toast(`Скопировано: ${addr}`, "var(--ok)");
});

$("#inspector").addEventListener("change", async (e) => {
  const routeSel = e.target.closest("[data-route-key]");
  if (routeSel) {
    lastInspectorHtml = "";
    await updateLinkRoute(routeSel.dataset.routeKey, routeSel.value);
    renderInspector();
    return;
  }
  const srvSel = e.target.closest("[data-slot-server]");
  if (srvSel) {
    const slotId = srvSel.dataset.slotServer;
    const serverId = srvSel.value;
    srvSel.disabled = true;
    try {
      const res = await api.switchSlotServer(slotId, serverId);
      applyServerMutationResult(res);
      if (res?.ok === false) {
        showError(res.error || "Ошибка смены сервера");
        lastSlotsHtml = "";
        lastInspectorHtml = "";
        renderVisible();
      } else {
        await refreshAll();
        const s = getSlotMap().get(`slot:${slotId}`);
        toast(`${s?.name || "Слот"} → ${serverId === "__auto__" ? "Авто" : (s?.activeServerName || "обновлён")}`, s?.hex);
      }
    } finally {
      srvSel.disabled = false;
    }
    return;
  }

  const fbAddSel = e.target.closest("#fbAddSelect");
  if (fbAddSel) {
    const slotId = fbAddSel.dataset.fbSlot;
    if (slotId) {
      if (fbAddSel.value) fbPendingAddBySlot.set(slotId, fbAddSel.value);
      else fbPendingAddBySlot.delete(slotId);
    }
    return;
  }

  const bypassTorrentsToggle = e.target.closest("[data-slot-bypass-torrents]");
  if (bypassTorrentsToggle) {
    const slotId = bypassTorrentsToggle.dataset.slotBypassTorrents;
    const enabled = bypassTorrentsToggle.checked;
    const sl = getSlotById(slotId);
    bypassTorrentsToggle.disabled = true;
    try {
      await persistConfig((cfg) => {
        const target = cfg.slots.find((x) => x.id === slotId);
        if (target?.routing) target.routing.bypassTorrents = enabled;
      }, { refreshRules: true });
      toast(
        enabled
          ? `${sl?.name || "Слот"}: торренты идут Напрямую (обход P2P)`
          : `${sl?.name || "Слот"}: обход торрентов выключен`,
        enabled ? "var(--ok)" : ""
      );
    } finally {
      bypassTorrentsToggle.disabled = false;
    }
    return;
  }

  const fbToggle = e.target.closest("[data-fb-toggle]");
  if (fbToggle) {
    const slotId = fbToggle.dataset.fbToggle;
    const enabled = fbToggle.checked;
    await saveSlotFallback(slotId, (f) => { f.enabled = enabled; }, {
      toastMsg: enabled ? "Авто-резерв включён" : "Авто-резерв выключен",
      toastColor: enabled ? "var(--ok)" : ""
    });
    return;
  }

  const fbAutoRec = e.target.closest("[data-fb-autorecover]");
  if (fbAutoRec) {
    const slotId = fbAutoRec.dataset.fbAutorecover;
    const autoRecover = fbAutoRec.checked;
    await saveSlotFallback(slotId, (f) => { f.autoRecover = autoRecover; });
    return;
  }
});

$("#inspector").addEventListener("focusout", (e) => {
  if (e.target.id === "inspSlotNameInput") {
    void commitInspectorSlotName(e.target);
  } else if (e.target.id === "inspSlotPortInput") {
    void commitInspectorSlotPort(e.target);
  } else if (e.target.classList?.contains("fb-input")) {
    void commitFallbackParamInput(e.target);
  }
});

$("#inspector").addEventListener("keydown", (e) => {
  if (
    (e.target.id === "inspSlotNameInput" ||
      e.target.id === "inspSlotPortInput" ||
      e.target.classList?.contains("fb-input")) &&
    e.key === "Enter"
  ) {
    e.preventDefault();
    e.target.blur();
  }
});

$("#inspector").addEventListener("click", async (e) => {
  if (e.target.closest("[data-close-inspector]")) {
    closeInspector({ restoreFocus: true });
    return;
  }
  const inspTabBtn = e.target.closest("[data-insp-tab]");
  if (inspTabBtn) {
    inspTab = inspTabBtn.dataset.inspTab || "overview";
    renderInspector();
    return;
  }

  const tBtn = e.target.closest("[data-test]");
  if (tBtn) {
    void runTargetTest(tBtn.dataset.target, tBtn.dataset.test);
    return;
  }

  const fbOpenPickerBtn = e.target.closest("[data-fb-open-picker]");
  if (fbOpenPickerBtn) {
    openFallbackPicker(fbOpenPickerBtn.dataset.fbOpenPicker);
    return;
  }

  const fbAddBtn = e.target.closest("[data-fb-add]");
  if (fbAddBtn) {
    const slotId = fbAddBtn.dataset.fbAdd;
    const selEl = $("#fbAddSelect");
    const val = selEl?.value || fbPendingAddBySlot.get(slotId) || "";
    if (!val) {
      toast("Сначала выберите сервер или слот в списке", "var(--warn)");
      return;
    }
    let step = null;
    if (val === "direct") step = { kind: "direct" };
    else if (val.startsWith("server:")) step = { kind: "server", serverId: val.slice(7) };
    else if (val.startsWith("slot:")) step = { kind: "slot", slotId: val.slice(5) };
    if (!step) return;
    fbPendingAddBySlot.delete(slotId);
    await saveSlotFallback(slotId, (f) => {
      f.chain = [...(f.chain || []), step];
      if (!f.enabled) f.enabled = true;
    }, { toastMsg: "Шаг резерва добавлен", toastColor: "var(--ok)" });
    return;
  }

  const fbMoveBtn = e.target.closest("[data-fb-move]");
  if (fbMoveBtn) {
    const slotId = fbMoveBtn.dataset.slotId;
    const idx = Number(fbMoveBtn.dataset.index);
    const dir = Number(fbMoveBtn.dataset.dir);
    if (!slotId || !Number.isInteger(idx) || !Number.isInteger(dir)) return;
    await saveSlotFallback(slotId, (f) => {
      const arr = [...(f.chain || [])];
      const nextIdx = idx + dir;
      if (nextIdx < 0 || nextIdx >= arr.length) return;
      [arr[idx], arr[nextIdx]] = [arr[nextIdx], arr[idx]];
      f.chain = arr;
    });
    return;
  }

  const fbDelBtn = e.target.closest("[data-fb-del]");
  if (fbDelBtn) {
    const slotId = fbDelBtn.dataset.slotId;
    const idx = Number(fbDelBtn.dataset.index);
    if (!slotId || !Number.isInteger(idx)) return;
    await saveSlotFallback(slotId, (f) => {
      f.chain = (f.chain || []).filter((_, i) => i !== idx);
    }, { toastMsg: "Шаг резерва удалён" });
    return;
  }

  const fbSuggestBtn = e.target.closest("[data-fb-suggest]");
  if (fbSuggestBtn) {
    const slotId = fbSuggestBtn.dataset.fbSuggest;
    if (suggestingFallbackSlots.has(slotId)) return;
    suggestingFallbackSlots.add(slotId);
    renderInspector();
    try {
      const res = await api.suggestSlotFallback(slotId);
      if (!res?.ok) {
        toast(res?.error || "Не удалось подобрать цепочку", "var(--bad)");
      } else {
        fallbackAnalysisBySlot.set(slotId, res.summary || "");
        await saveSlotFallback(slotId, (f) => {
          f.chain = res.chain;
          f.enabled = true;
        }, {
          toastMsg: `Авто-подбор (${res.chain.length}): ${res.summary}`,
          toastColor: "var(--ok)"
        });
        await refreshAll();
      }
    } finally {
      suggestingFallbackSlots.delete(slotId);
      renderInspector();
    }
    return;
  }

  const fbCheckBtn = e.target.closest("[data-fb-check]");
  if (fbCheckBtn) {
    const slotId = fbCheckBtn.dataset.fbCheck;
    if (checkingFallbackSlots.has(slotId)) return;
    checkingFallbackSlots.add(slotId);
    renderInspector();
    try {
      const res = await api.checkSlotFallbackNow(slotId);
      if (res?.router) {
        state.router = res.router;
        handleRouterFallbackEvents(state.router);
      }
      if (res?.ok === false) toast(res.error || "Ошибка проверки", "var(--bad)");
      else {
        const st = state.router?.fallbackStates?.[slotId];
        if (st?.inFallback) toast(`Работает резерв: ${st.activeLabel}`, "var(--warn)");
        else if (st?.primaryHealthy) toast(`Основной доступен (${st.lastPrimaryMs} мс)`, "var(--ok)");
        else toast(`Основной не отвечает (${st?.failCount || 1})`, "var(--warn)");
      }
    } finally {
      checkingFallbackSlots.delete(slotId);
      renderVisible();
    }
    return;
  }

  const fbRestoreBtn = e.target.closest("[data-fb-restore]");
  if (fbRestoreBtn) {
    const slotId = fbRestoreBtn.dataset.fbRestore;
    const res = await api.restoreSlotFallback(slotId);
    if (res?.router) {
      state.router = res.router;
      handleRouterFallbackEvents(state.router);
    }
    if (res?.ok === false) {
      showError(res.error || "Не удалось вернуть основной сервер");
      toast(res.error || "Ошибка возврата основного", "var(--bad)");
    }
    renderVisible();
    return;
  }

  const swBtn = e.target.closest("[data-slot-color]");
  if (swBtn) {
    const slotId = swBtn.dataset.slotId;
    const color = swBtn.dataset.slotColor;
    await persistConfig((cfg) => {
      const sl = cfg.slots.find((x) => x.id === slotId);
      if (sl) sl.color = color;
    }, { refreshRules: true });
    toast("Цвет слота обновлён", color);
    return;
  }

  const openForceBtn = e.target.closest("[data-open-force-slot]");
  if (openForceBtn) {
    rulesSel = { kind: "slot", id: openForceBtn.dataset.openForceSlot };
    slotRuleTab = "force";
    goView("rules");
    return;
  }

  const backToSplitBtn = e.target.closest("[data-back-to-split]");
  if (backToSplitBtn) {
    await setRoutingMode("split");
    return;
  }

  const rulesBtn = e.target.closest("[data-slot-rules]");
  if (rulesBtn) {
    rulesSel = { kind: "slot", id: rulesBtn.dataset.slotRules };
    slotRuleTab = "primary";
    goView("rules");
    return;
  }

  const dupBtn = e.target.closest("[data-dup-slot]");
  if (dupBtn) {
    const res = await api.duplicateSlot(dupBtn.dataset.dupSlot);
    applyServerMutationResult(res);
    if (res?.ok !== false) {
      await refreshAll({ forceRules: true });
      const newSlotId = res?.slotId || res?.slot?.id;
      if (newSlotId) {
        revealSlotIfHidden(newSlotId);
        selectedAppIds.clear();
        sel = { kind: "slot", id: `slot:${newSlotId}` };
      }
      renderMap();
      toast(`Создана копия: ${res?.slot?.name || "слот"}`, res?.slot?.color);
    } else {
      showError(res.error || "Не удалось дублировать слот");
    }
    return;
  }

  const globBtn = e.target.closest("[data-global-slot]");
  if (globBtn) {
    const slotId = globBtn.dataset.globalSlot;
    const alreadyGlobal = state.config.routingMode === "global" && state.config.globalSlotId === slotId;
    await setRoutingMode(alreadyGlobal ? "split" : "global", slotId);
    return;
  }

  const delSlot = e.target.closest("[data-del-slot]");
  if (delSlot) {
    const slotId = delSlot.dataset.delSlot;
    const sl = getSlotById(slotId);
    if (!confirm(`Удалить VPN-слот «${sl?.name || slotId}» с Карты? (Сама подписка сохранится во вкладке Подписки)`)) return;
    sel = null;
    const res = await api.deleteSlot(slotId);
    applyServerMutationResult(res);
    await refreshAll({ forceRules: true });
    toast(`Слот «${sl?.name || slotId}» удалён`);
    return;
  }

  if (e.target.id === "btnEditApp" && sel?.kind === "app") {
    const app = (state.config?.apps || []).find((a) => a.id === sel.id);
    if (app) openAppModal(app);
    return;
  }

  if (e.target.id === "btnRefreshProcConns" && sel?.kind === "app") {
    void loadProcessInspection(sel.id, true, { forceFresh: true });
    return;
  }
  if (e.target.id === "btnClearProcConns" && sel?.kind === "app") {
    await api.clearProcHistory(sel.id);
    void loadProcessInspection(sel.id, true, { forceFresh: true });
    return;
  }

  const addSplit = e.target.closest("[data-add-split]");
  if (addSplit && sel?.kind === "app") {
    const portNum = Number(addSplit.dataset.addSplit);
    const label = addSplit.dataset.splitLabel || `Порт ${portNum}`;
    const appId = sel.id;
    const firstSlot = getConfigSlots()[0];
    const fallbackVpnTarget = firstSlot ? `slot:${firstSlot.id}` : "direct";
    await persistConfig((cfg) => {
      const a = cfg.apps.find((x) => x.id === appId);
      if (!a) return;
      if (!Array.isArray(a.portRoutes)) a.portRoutes = [];
      if (!a.portRoutes.some((r) => r.port === portNum)) {
        a.portRoutes.push({ port: portNum, label, target: a.target === "direct" ? fallbackVpnTarget : a.target });
      }
    });
    toast(`Порт :${portNum} вынесен на карту — тяните его штекер`, firstSlot?.color || "var(--c-copper)");
    return;
  }

  const remSplit = e.target.closest("[data-remove-split]");
  if (remSplit && sel?.kind === "app") {
    const portNum = Number(remSplit.dataset.removeSplit);
    const appId = sel.id;
    await persistConfig((cfg) => {
      const a = cfg.apps.find((x) => x.id === appId);
      if (a && Array.isArray(a.portRoutes)) {
        a.portRoutes = a.portRoutes.filter((r) => r.port !== portNum);
      }
    });
    toast(`Порт :${portNum} объединён обратно с приложением`);
    return;
  }

  if (e.target.id === "btnResetAppConns" && sel?.kind === "app") {
    const a = (state.snapshot?.apps || state.config?.apps || []).find((x) => x.id === sel.id);
    if (a) {
      await api.resetAppConnections(a.processes);
      await refreshAll();
      toast(`Соединения ${a.name} сброшены`);
    }
    return;
  }

  if (e.target.id === "btnDeleteApp" && sel?.kind === "app") {
    const appId = sel.id;
    sel = null;
    inspectedProc = null;
    await persistConfig((cfg) => { cfg.apps = cfg.apps.filter((a) => a.id !== appId); });
    toast("Приложение удалено");
  }
});

// --- TAB 2 (Подписки) Events ---
$("#sourcesList").addEventListener("click", (e) => {
  const item = e.target.closest("[data-select-source]");
  if (!item) return;
  selectedSourceId = item.dataset.selectSource;
  serverSearchQuery = "";
  renderVpnsTab({ forceDetail: true });
});

$("#sourceDetail").addEventListener("input", (e) => {
  if (e.target.id === "srvSearchInput") {
    serverSearchQuery = e.target.value;
    const cursor = e.target.selectionStart;
    renderVpnsTab({ forceDetail: true });
    const nextInp = $("#srvSearchInput");
    if (nextInp) {
      nextInp.focus();
      nextInp.setSelectionRange(cursor, cursor);
    }
  }
});

$("#sourceDetail").addEventListener("submit", async (e) => {
  if (e.target.id !== "sourceHwidForm") return;
  e.preventDefault();
  const sourceId = e.target.dataset.sourceId;
  const customHwid = $("#srcCustomHwid").value.trim();
  const userAgentMode = $("#srcUaMode").value;

  refreshingSources.add(sourceId);
  renderVpnsTab({ forceDetail: true });
  try {
    await persistConfig((cfg) => {
      const s = cfg.sources.find((x) => x.id === sourceId);
      if (s) {
        s.customHwid = customHwid;
        s.userAgentMode = userAgentMode;
      }
    }, { refreshVpns: true });
    const res = await api.refreshSource(sourceId);
    applyServerMutationResult(res);
    if (res?.ok === false) {
      showError(res.error || "Ошибка обновления подписки");
    } else {
      toast("HWID/User-Agent сохранены, подписка обновлена", "var(--ok)");
    }
    await refreshAll({ forceVpns: true });
  } finally {
    refreshingSources.delete(sourceId);
    if (activeView === "vpns") renderVpnsTab({ forceDetail: true });
  }
});

$("#sourceDetail").addEventListener("click", async (e) => {
  if (e.target.closest("#btnEmptyVpnsTab")) {
    openVpnModal();
    return;
  }

  const hwidToggle = e.target.closest("[data-toggle-hwid]");
  if (hwidToggle) {
    const sid = hwidToggle.dataset.toggleHwid;
    if (hwidOpenSources.has(sid)) hwidOpenSources.delete(sid);
    else hwidOpenSources.add(sid);
    renderVpnsTab({ forceDetail: true });
    return;
  }

  const srvFilterBtn = e.target.closest("[data-srv-filter]");
  if (srvFilterBtn) {
    serverFilterMode = srvFilterBtn.dataset.srvFilter || "all";
    renderVpnsTab({ forceDetail: true });
    return;
  }

  const srvSortBtn = e.target.closest("[data-srv-sort]");
  if (srvSortBtn) {
    serverSortByPing = !serverSortByPing;
    renderVpnsTab({ forceDetail: true });
    return;
  }

  const srvViewBtn = e.target.closest("[data-srv-view]");
  if (srvViewBtn) {
    serverViewMode = srvViewBtn.dataset.srvView === "grid" ? "grid" : "table";
    localStorage.setItem("kord_srv_view", serverViewMode);
    renderVpnsTab({ forceDetail: true });
    return;
  }

  const pingBtn = e.target.closest("[data-ping-source]");
  if (pingBtn) {
    const sourceId = pingBtn.dataset.pingSource;
    await flushPendingServerDisabled();
    pingingSources.add(sourceId);
    renderVpnsTab({ forceDetail: true });
    try {
      const res = await api.pingSource(sourceId);
      await refreshAll({ forceVpns: true });
      if (res?.ok === false) {
        toast(res.error || "Ошибка пинга серверов", "var(--bad)");
      } else {
        const vals = Object.values(res?.pings || {}).filter((p) => p?.ok);
        toast(vals.length ? `Пинг готов: ответили ${vals.length} серв.` : "Пинг серверов завершён", "var(--ok)");
      }
    } finally {
      pingingSources.delete(sourceId);
      if (activeView === "vpns") renderVpnsTab({ forceDetail: true });
    }
    return;
  }

  const refBtn = e.target.closest("[data-refresh-source]");
  if (refBtn) {
    const sourceId = refBtn.dataset.refreshSource;
    await flushPendingServerDisabled();
    refreshingSources.add(sourceId);
    renderVpnsTab({ forceDetail: true });
    try {
      const res = await api.refreshSource(sourceId);
      applyServerMutationResult(res);
      await refreshAll({ forceVpns: true });
      if (res?.ok === false) showError(res.error || "Не удалось обновить подписку");
      else toast("Подписка обновлена", "var(--ok)");
    } finally {
      refreshingSources.delete(sourceId);
      if (activeView === "vpns") renderVpnsTab({ forceDetail: true });
    }
    return;
  }

  const newSlotBtn = e.target.closest("[data-new-slot-for-source]");
  if (newSlotBtn) {
    await flushPendingServerDisabled();
    const sourceId = newSlotBtn.dataset.newSlotForSource;
    const initServerId = newSlotBtn.dataset.initServer || null;
    const src = getSourceById(sourceId);
    if (!src) return;
    const existingForSource = getConfigSlots().filter((sl) => sl.sourceId === sourceId);
    const nextIdx = getConfigSlots().length;
    const color = SLOT_COLORS[nextIdx % SLOT_COLORS.length];
    const newId = `slot-${Date.now().toString(36)}`;
    const newName = existingForSource.length ? `${src.name} #${existingForSource.length + 1}` : src.name;
    const firstEnabledId = (src.servers || []).find((s) => !isServerDisabledEffective(sourceId, s))?.id;
    await persistConfig((cfg) => {
      cfg.slots.push({
        id: newId,
        sourceId,
        name: newName,
        color,
        isCopy: existingForSource.length > 0,
        selectedServerId: initServerId || firstEnabledId || "__auto__",
        routing: {
          mode: "exclude",
          bypassTorrents: false,
          bypassPresetIds: [],
          bypassList: { domains: [], ips: [], processes: [], ports: [], protocols: [], network: "" },
          onlyPresetIds: [],
          onlyList: { domains: [], ips: [], processes: [], ports: [], protocols: [], network: "" },
          forcePresetIds: [],
          forceList: { domains: [], ips: [], processes: [], ports: [], protocols: [], network: "" }
        }
      });
    }, { refreshVpns: true, refreshRules: true });
    toast(`Слот «${newName}» добавлен на Карту`, color);
    return;
  }

  const delSrcBtn = e.target.closest("[data-del-source]");
  if (delSrcBtn) {
    const sourceId = delSrcBtn.dataset.delSource;
    const src = getSourceById(sourceId);
    if (!confirm(`Удалить источник «${src?.name || sourceId}» и все связанные с ним слоты на Карте?`)) return;
    for (const key of Array.from(pendingServerDisabled.keys())) {
      if (key.startsWith(`${sourceId}\0`)) pendingServerDisabled.delete(key);
    }
    await enqueueClientConfigOp(async () => {
      const res = await api.deleteSource(sourceId);
      applyServerMutationResult(res);
    });
    if (selectedSourceId === sourceId) selectedSourceId = null;
    await refreshAll({ forceVpns: true, forceRules: true });
    toast(`Источник «${src?.name || sourceId}» удалён`);
    return;
  }

  const assignBtn = e.target.closest("[data-assign-slot]");
  if (assignBtn) {
    await flushPendingServerDisabled();
    const slotId = assignBtn.dataset.assignSlot;
    const serverId = assignBtn.dataset.assignServer;
    const res = await api.switchSlotServer(slotId, serverId);
    applyServerMutationResult(res);
    if (res?.ok === false) {
      showError(res.error || "Ошибка назначения сервера");
    } else {
      await refreshAll({ forceVpns: true });
      const sl = getSlotById(slotId);
      toast(`Сервер назначен в слот «${sl?.name || slotId}»`, sl?.color);
    }
  }
});

function applyServerToggleDomInPlace(toggleEl, sourceId, serverId, nextDisabled) {
  const row = toggleEl.closest(".srv-trow, .srv-card");
  if (row) {
    row.classList.toggle("is-disabled", nextDisabled);
    if (nextDisabled) row.classList.remove("is-used");

    const pingEl = row.querySelector(".srv-tping, .srv-ping");
    const src = getSourceById(sourceId);
    const srv = (src?.servers || []).find((x) => x.id === serverId);
    if (pingEl) {
      if (nextDisabled) {
        pingEl.className = pingEl.classList.contains("srv-tping") ? "srv-tping dim" : "srv-ping dim";
        pingEl.textContent = "выкл";
      } else {
        const p = srv?.ping;
        const base = pingEl.classList.contains("srv-tping") ? "srv-tping" : "srv-ping";
        if (p?.ok) {
          pingEl.className = `${base} ${latClass(p.ms)}`;
          pingEl.textContent = `${p.ms} мс`;
        } else if (p) {
          pingEl.className = `${base} s-bad`;
          pingEl.textContent = base === "srv-tping" ? "err" : "ошибка";
        } else {
          pingEl.className = `${base} dim`;
          pingEl.textContent = "—";
        }
      }
    }

    const assignWrap = row.querySelector(".srv-tassign, .srv-assign");
    if (assignWrap) {
      if (nextDisabled) {
        assignWrap.innerHTML = `<span class="srv-off-pill">Отключён</span>`;
      } else {
        const slotsForSource = getConfigSlots().filter((sl) => sl.sourceId === sourceId);
        assignWrap.innerHTML = slotsForSource.length
          ? slotsForSource.map((sl) => {
              const active = sl.selectedServerId === serverId;
              return `<button type="button" class="assign-pill ${active ? "is-active" : ""}" style="--c:${sl.color}" data-assign-slot="${esc(sl.id)}" data-assign-server="${esc(serverId)}" title="Назначить в слот «${esc(sl.name)}»"><i></i>${esc(sl.name)}</button>`;
            }).join("")
          : `<button type="button" class="assign-pill" data-new-slot-for-source="${esc(sourceId)}" data-init-server="${esc(serverId)}">+ Слот</button>`;
      }
    }

    const lbl = toggleEl.closest("label.switch");
    if (lbl) lbl.title = nextDisabled ? "Включить сервер" : "Отключить сервер";
  }

  const src = getSourceById(sourceId);
  if (!src) return;
  const servers = src.servers || [];
  const disabledCount = servers.filter((srv) => isServerDisabledEffective(sourceId, srv)).length;
  const enabledCount = servers.length - disabledCount;

  const sideItem = $(`#sourcesList [data-select-source="${CSS.escape(sourceId)}"]`);
  if (sideItem) {
    const countStr = enabledCount < servers.length ? `${enabledCount}/${servers.length}` : String(servers.length);
    const sub = sideItem.querySelector(".s-sub");
    if (sub) sub.textContent = `${sourceKindLabel(src.kind)} · ${countStr} ${plural(servers.length, "сервер", "сервера", "серверов")}`;
    const badge = sideItem.querySelector(".s-badge:not(.warn)");
    if (badge) badge.textContent = countStr;
  }

  const countTag = $("#sourceDetail .src-title-row .k-tag.cyan");
  if (countTag) {
    countTag.textContent = disabledCount > 0
      ? `${enabledCount}/${servers.length} активн.`
      : `${servers.length} ${plural(servers.length, "сервер", "сервера", "серверов")}`;
  }
  const pingBtn = $(`#sourceDetail [data-ping-source="${CSS.escape(sourceId)}"]`);
  if (pingBtn && !pingingSources.has(sourceId)) {
    pingBtn.disabled = enabledCount === 0;
  }
}

function scheduleServerDisabledFlush(delayMs = 550) {
  if (serverDisabledFlushTimer) clearTimeout(serverDisabledFlushTimer);
  serverDisabledFlushTimer = setTimeout(() => {
    serverDisabledFlushTimer = null;
    void flushPendingServerDisabled();
  }, delayMs);
}

async function flushPendingServerDisabled() {
  if (serverDisabledFlushTimer) {
    clearTimeout(serverDisabledFlushTimer);
    serverDisabledFlushTimer = null;
  }
  while (serverDisabledFlushPromise) {
    await serverDisabledFlushPromise;
    if (pendingServerDisabled.size === 0) return;
  }
  if (pendingServerDisabled.size === 0) return;

  const batch = new Map(pendingServerDisabled);
  const changes = [];
  for (const [key, nextDisabled] of batch.entries()) {
    const sep = key.indexOf("\0");
    changes.push({
      sourceId: key.slice(0, sep),
      serverId: key.slice(sep + 1),
      disabled: Boolean(nextDisabled)
    });
  }

  let flushFailed = false;
  const run = (async () => {
    try {
      const saveRes = await enqueueClientConfigOp(async () => {
        const res = await api.setServersDisabled(changes);
        configEpoch += 1;
        if (res?.config) state.config = res.config;
        if (res?.router) {
          state.router = res.router;
          handleRouterFallbackEvents(state.router);
        }
        showError(res?.error || "");
        await refreshAll({ forceRules: activeView === "rules", forceVpns: false });
        return res;
      });

      for (const [key, val] of batch.entries()) {
        if (pendingServerDisabled.get(key) === val) {
          pendingServerDisabled.delete(key);
        }
      }

      if (saveRes?.ok === false || saveRes?.error) {
        flushFailed = true;
        toast(`Ошибка сохранения серверов: ${saveRes?.error || "неизвестная ошибка"}`, "var(--bad)");
        return;
      }

      const changedCount = Number(saveRes?.changedCount) || 0;
      const disabledDelta = Number(saveRes?.disabledDelta) || 0;
      const enabledDelta = Number(saveRes?.enabledDelta) || 0;
      const lastSrvName = saveRes?.lastSrvName || "";
      const lastNextDisabled = Boolean(saveRes?.lastNextDisabled);
      const switchedNotes = Array.isArray(saveRes?.switchedNotes) ? saveRes.switchedNotes : [];
      const noActiveLeft = Boolean(saveRes?.noActiveLeft);

      if (changedCount === 1) {
        if (lastNextDisabled) {
          const suffix = switchedNotes.length
            ? ` · ${switchedNotes.join(", ")}`
            : (noActiveLeft ? " · активных серверов не осталось" : "");
          toast(`Сервер «${lastSrvName}» отключён${suffix}`, noActiveLeft ? "var(--warn)" : "var(--muted)");
        } else {
          toast(`Сервер «${lastSrvName}» включён`, "var(--ok)");
        }
      } else if (changedCount > 1) {
        const parts = [];
        if (disabledDelta > 0) parts.push(`отключено: ${disabledDelta}`);
        if (enabledDelta > 0) parts.push(`включено: ${enabledDelta}`);
        if (switchedNotes.length) parts.push(switchedNotes.join(", "));
        toast(`Серверы обновлены (${parts.join(" · ")})`, noActiveLeft ? "var(--warn)" : "var(--ok)");
      }
    } catch (err) {
      flushFailed = true;
      for (const [key, val] of batch.entries()) {
        if (pendingServerDisabled.get(key) === val) {
          pendingServerDisabled.delete(key);
        }
      }
      toast(`Не удалось сохранить состояние серверов: ${err instanceof Error ? err.message : String(err)}`, "var(--bad)");
    }
  })();

  serverDisabledFlushPromise = run;
  try {
    await run;
  } finally {
    if (serverDisabledFlushPromise === run) serverDisabledFlushPromise = null;
    if (pendingServerDisabled.size > 0 && !flushFailed) {
      scheduleServerDisabledFlush(350);
    } else if (activeView === "vpns" && vpnsSubpage === "sources") {
      renderVpnsTab({ forceDetail: true });
    }
  }
}

$("#sourceDetail").addEventListener("change", (e) => {
  const toggle = e.target.closest("[data-toggle-srv-enabled]");
  if (!toggle) return;
  const sourceId = toggle.dataset.sourceId;
  const serverId = toggle.dataset.serverId;
  const nextDisabled = !toggle.checked;

  pendingServerDisabled.set(serverToggleKey(sourceId, serverId), nextDisabled);
  applyServerToggleDomInPlace(toggle, sourceId, serverId, nextDisabled);
  scheduleServerDisabledFlush();
});

// --- TAB 3 (Правила) Events ---
$("#rulesSlotsList").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-rules-slot]");
  if (!btn) return;
  rulesSel = { kind: "slot", id: btn.dataset.rulesSlot };
  renderRulesSidebar();
  renderRulesEditor();
});

$("#rulesPresetsList").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-rules-preset]");
  if (!btn) return;
  rulesSel = { kind: "preset", id: btn.dataset.rulesPreset };
  renderRulesSidebar();
  renderRulesEditor();
});

async function createNewPreset() {
  const id = `preset-${Date.now().toString(36)}`;
  const name = `Новый пресет ${(state.config?.presets?.length || 0) + 1}`;
  await persistConfig((cfg) => {
    cfg.presets.push({
      id,
      name,
      globalDirect: false,
      domains: [],
      ips: [],
      processes: [],
      ports: [],
      protocols: [],
      network: ""
    });
  }, { refreshRules: true });
  rulesSel = { kind: "preset", id };
  renderRulesSidebar();
  renderRulesEditor();
  $("#prNameInput")?.select();
  toast("Создан новый пресет правил");
}

$("#btnNewPreset").addEventListener("click", () => void createNewPreset());

$("#btnImportV2rayN").addEventListener("click", async () => {
  const btn = $("#btnImportV2rayN");
  btn.disabled = true;
  try {
    const res = await api.importV2rayNRules();
    applyServerMutationResult(res);
    if (res?.canceled) return;
    if (res?.ok === false) {
      toast(res.error || "Не удалось импортировать правила из v2rayN", "var(--warn)");
    } else {
      await refreshAll({ forceRules: true });
      const count = res?.importedCount ?? 0;
      toast(count > 0 ? `Импортировано пресетов из v2rayN: ${count}` : "Новых правил в v2rayN не найдено", count > 0 ? "var(--ok)" : "var(--muted)");
    }
  } catch (err) {
    toast(`Ошибка импорта: ${err instanceof Error ? err.message : String(err)}`, "var(--bad)");
  } finally {
    btn.disabled = false;
  }
});

// --- Subpage inside Подписки: Проверка ресурса ---
$("#btnOpenProbeSubpage").addEventListener("click", async () => {
  await flushPendingServerDisabled();
  setVpnsSubpage("probe", { focusInput: true });
});
$("#btnProbeBack").addEventListener("click", () => setVpnsSubpage("sources"));

$("#probeAddrInput").addEventListener("input", () => {
  resourceProbe.address = $("#probeAddrInput").value.trim();
  scheduleProbe();
});
$("#probeProcInput").addEventListener("input", scheduleProbe);
$("#probeProcInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void runLiveProbe();
  }
});

$("#probeMainForm").addEventListener("submit", (e) => {
  e.preventDefault();
  if (resourceProbe.running) void cancelResourceProbe();
  else void startResourceProbe($("#probeAddrInput").value);
});

$("#probeView").addEventListener("click", async (e) => {
  const scopeBtn = e.target.closest("[data-probe-scope]");
  if (scopeBtn) {
    const nextScope = scopeBtn.dataset.probeScope === "slots" ? "slots" : "all";
    if (resourceProbe.scope !== nextScope) {
      resourceProbe.scope = nextScope;
      renderProbeTabChrome();
      const addr = ($("#probeAddrInput")?.value || resourceProbe.address || "").trim();
      if (addr && !resourceProbe.running && resourceProbe.items.length > 0) {
        void startResourceProbe(addr);
      }
    }
    return;
  }

  const filterBtn = e.target.closest("[data-probe-filter]");
  if (filterBtn) {
    resourceProbe.filter = filterBtn.dataset.probeFilter || "all";
    renderResourceProbeBody();
    return;
  }

  const exBtn = e.target.closest("[data-probe-example]");
  if (exBtn) {
    const val = exBtn.dataset.probeExample || "";
    if (val) void startResourceProbe(val);
    return;
  }

  const createSlotBtn = e.target.closest("[data-probe-create-slot]");
  if (createSlotBtn) {
    createSlotBtn.disabled = true;
    try {
      await applyProbeCreateSlot(createSlotBtn.dataset.probeCreateSlot, createSlotBtn.dataset.probeCreateSrv);
    } finally {
      createSlotBtn.disabled = false;
    }
    return;
  }

  const actBtn = e.target.closest("[data-probe-activate-slot]");
  if (actBtn) {
    actBtn.disabled = true;
    try {
      await applyProbeActivateServer(actBtn.dataset.probeActivateSlot, actBtn.dataset.probeActivateSrv);
    } finally {
      actBtn.disabled = false;
    }
    return;
  }

  const addRuleBtn = e.target.closest("[data-probe-add-rule]");
  if (addRuleBtn && resourceProbe.target?.ruleHost) {
    addRuleBtn.disabled = true;
    try {
      await applyProbeAddRule(
        addRuleBtn.dataset.probeAddRule,
        addRuleBtn.dataset.probeSlot,
        resourceProbe.target.ruleHost,
        resourceProbe.target.ruleKind
      );
    } finally {
      addRuleBtn.disabled = false;
    }
    return;
  }
});

// Rules Editor interactions
$("#rulesEditor").addEventListener("click", async (e) => {
  if (e.target.closest("#btnEmptyCreatePreset")) {
    await createNewPreset();
    return;
  }

  const ruleTabBtn = e.target.closest("[data-rule-tab]");
  if (ruleTabBtn) {
    slotRuleTab = ruleTabBtn.dataset.ruleTab === "force" ? "force" : "primary";
    const form = $("#slotRulesForm");
    if (form) {
      $$("[data-rule-tab]", form).forEach((b) => b.classList.toggle("is-on", b.dataset.ruleTab === slotRuleTab));
      const p1 = $("#rulePanePrimary", form);
      const p2 = $("#rulePaneForce", form);
      if (p1) p1.hidden = slotRuleTab !== "primary";
      if (p2) p2.hidden = slotRuleTab !== "force";
    }
    return;
  }

  const jumpBtn = e.target.closest("[data-jump-map-slot]");
  if (jumpBtn) {
    revealSlotIfHidden(jumpBtn.dataset.jumpMapSlot);
    sel = { kind: "slot", id: `slot:${jumpBtn.dataset.jumpMapSlot}` };
    goView("map");
    return;
  }

  const protoPill = e.target.closest("[data-proto-toggle]");
  if (protoPill) {
    protoPill.classList.toggle("is-on");
    rulesDirty = true;
    return;
  }

  const delPreset = e.target.closest("[data-del-preset]");
  if (delPreset) {
    const id = delPreset.dataset.delPreset;
    const p = (state.config?.presets || []).find((x) => x.id === id);
    if (!confirm(`Удалить пресет «${p?.name || id}»?`)) return;
    rulesSel = null;
    await persistConfig((cfg) => {
      cfg.presets = cfg.presets.filter((x) => x.id !== id);
    }, { refreshRules: true });
    renderRulesSidebar();
    renderRulesEditor();
    void runLiveProbe();
    toast("Пресет удалён");
  }
});

$("#rulesEditor").addEventListener("change", (e) => {
  // Append process from running picker into corresponding textarea
  const picker = e.target.closest("[data-append-proc]");
  if (picker && picker.value) {
    const ta = $(`#${picker.dataset.appendProc}`);
    if (ta) {
      const existing = parseLines(ta.value);
      if (!existing.some((x) => x.toLowerCase() === picker.value.toLowerCase())) {
        ta.value = existing.length ? `${ta.value.trimEnd()}\n${picker.value}` : picker.value;
      }
      rulesDirty = true;
    }
    picker.value = "";
    return;
  }

  // Toggle visual styling on preset checkboxes
  if (e.target.matches(".p-check input[type=checkbox]")) {
    e.target.closest(".p-check")?.classList.toggle("is-on", e.target.checked);
    rulesDirty = true;
    return;
  }

  if (e.target.name === "slotBypassTorrents") {
    e.target.closest(".torrent-opt-card")?.classList.toggle("is-on", e.target.checked);
    rulesDirty = true;
    return;
  }

  // Switch slot routing mode radio ("exclude" vs "only") — swap Section A bindings cleanly!
  if (e.target.name === "slotRouteMode") {
    const form = $("#slotRulesForm");
    if (!form) return;
    const slotId = form.dataset.slotId;
    const sl = getSlotById(slotId);
    const nextMode = e.target.value;
    $$(".mode-card", form).forEach((mc) => mc.classList.toggle("is-on", mc.querySelector("input")?.value === nextMode));
    const isOnly = nextMode === "only";
    const tabLbl = $("#secATabLabel");
    if (tabLbl) tabLbl.textContent = isOnly ? "Фильтр «Только» → в VPN" : "Обход → Напрямую";
    const descEl = $("#secADesc");
    if (descEl) {
      descEl.textContent = isOnly
        ? "Всё, что совпадёт с выбранными пресетами или списками ниже, пойдёт через этот VPN; остальной трафик приложения пойдёт Напрямую."
        : "Подключите пресеты или впишите адреса ниже — они пойдут Напрямую в обход этого VPN.";
    }

    // Load saved lists for the newly chosen mode so user sees existing bypass/only rules
    if (sl?.routing) {
      const presetSet = new Set(isOnly ? (sl.routing.onlyPresetIds || []) : (sl.routing.bypassPresetIds || []));
      const list = isOnly ? (sl.routing.onlyList || {}) : (sl.routing.bypassList || {});
      $$('input[name="primPreset"]', form).forEach((cb) => {
        cb.checked = presetSet.has(cb.value);
        cb.closest(".p-check")?.classList.toggle("is-on", cb.checked);
      });
      $("#srPrimDomains").value = (list.domains || []).join("\n");
      $("#srPrimIpPorts").value = joinIpAndPorts(list);
      $("#srPrimProcs").value = (list.processes || []).join("\n");
    }
    rulesDirty = true;
  }
});

$("#rulesEditor").addEventListener("submit", async (e) => {
  if (e.target.id === "slotRulesForm") {
    e.preventDefault();
    const form = e.target;
    const slotId = form.dataset.slotId;
    const mode = form.querySelector('input[name="slotRouteMode"]:checked')?.value === "only" ? "only" : "exclude";
    const bypassTorrents = Boolean($("#srBypassTorrents", form)?.checked);
    const primPresetIds = $$('input[name="primPreset"]:checked', form).map((cb) => cb.value);
    const forcePresetIds = $$('input[name="forcePreset"]:checked', form).map((cb) => cb.value);

    const primIpPorts = splitIpAndPorts($("#srPrimIpPorts").value);
    const primList = {
      domains: parseLines($("#srPrimDomains").value),
      ips: primIpPorts.ips,
      ports: primIpPorts.ports,
      processes: parseLines($("#srPrimProcs").value),
      protocols: [],
      network: ""
    };

    const forceIpPorts = splitIpAndPorts($("#srForceIpPorts").value);
    const forceList = {
      domains: parseLines($("#srForceDomains").value),
      ips: forceIpPorts.ips,
      ports: forceIpPorts.ports,
      processes: parseLines($("#srForceProcs").value),
      protocols: [],
      network: ""
    };

    await persistConfig((cfg) => {
      const sl = cfg.slots.find((x) => x.id === slotId);
      if (!sl) return;
      sl.routing.mode = mode;
      sl.routing.bypassTorrents = bypassTorrents;
      if (mode === "only") {
        sl.routing.onlyPresetIds = primPresetIds;
        sl.routing.onlyList = primList;
      } else {
        sl.routing.bypassPresetIds = primPresetIds;
        sl.routing.bypassList = primList;
      }
      sl.routing.forcePresetIds = forcePresetIds;
      sl.routing.forceList = forceList;
    }, { refreshRules: true });

    rulesDirty = false;
    renderRulesSidebar();
    renderRulesEditor();
    void runLiveProbe();
    const sl = getSlotById(slotId);
    toast(`Правила слота «${sl?.name || ""}» сохранены`, sl?.color || "var(--ok)");
    return;
  }

  if (e.target.id === "presetForm") {
    e.preventDefault();
    const form = e.target;
    const presetId = form.dataset.presetId;
    const name = $("#prNameInput").value.trim() || "Пресет";
    const globalDirect = $("#prGlobalDirect").checked;
    const sort = $("#prAutoSort").checked;
    const ports = parseLines($("#prPortsInput").value, { sort });
    const network = $("#prNetworkInput").value;
    const protocols = $$("#prProtoPills .proto-pill.is-on").map((b) => b.dataset.protoToggle);
    const domains = parseLines($("#prDomains").value, { sort });
    const ips = parseLines($("#prIps").value, { sort });
    const processes = parseLines($("#prProcs").value, { sort });

    await persistConfig((cfg) => {
      const p = cfg.presets.find((x) => x.id === presetId);
      if (!p) return;
      p.name = name;
      p.globalDirect = globalDirect;
      p.domains = domains;
      p.ips = ips;
      p.processes = processes;
      p.ports = ports;
      p.protocols = protocols;
      p.network = network;
    }, { refreshRules: true });

    rulesDirty = false;
    renderRulesSidebar();
    renderRulesEditor();
    void runLiveProbe();
    toast(`Пресет «${name}» сохранён`, "var(--ok)");
  }
});

$("#rulesEditor").addEventListener("input", (e) => {
  if (e.target.matches("textarea, input")) {
    rulesDirty = true;
    const col = e.target.closest(".code-col");
    const cntEl = col?.querySelector(".cc-n");
    if (cntEl && e.target.tagName === "TEXTAREA") {
      cntEl.textContent = String(parseLines(e.target.value).length);
    }
  }
});

// --- TAB 4 (Соединения) Events ---
$("#connFilter").addEventListener("input", (e) => {
  connQuery = e.target.value;
  renderConnectionsTab({ force: true });
});
$("#connChips").addEventListener("click", (e) => {
  const b = e.target.closest("[data-cproc]");
  if (!b) return;
  connAppFilter = b.dataset.cproc;
  renderConnectionsTab({ force: true });
});
$("#btnPauseConns").addEventListener("click", () => {
  connsPaused = !connsPaused;
  renderConnectionsTab({ force: !connsPaused });
});
$("#btnToggleLog").addEventListener("click", () => {
  logCollapsed = !logCollapsed;
  localStorage.setItem("kord_log_collapsed", logCollapsed ? "1" : "0");
  renderConnectionsTab({ force: true });
});
$("#btnCopyLogs").addEventListener("click", async () => {
  const txt = (state.router.logs || []).join("\n");
  if (!txt) {
    toast("Журнал пуст", "var(--muted)");
    return;
  }
  try {
    await navigator.clipboard.writeText(txt);
    toast("Журнал скопирован в буфер", "var(--ok)");
  } catch {
    toast("Не удалось скопировать журнал", "var(--warn)");
  }
});
$("#btnResetAllConns").addEventListener("click", async () => {
  await api.resetAppConnections([]);
  await refreshAll();
  toast("Активные соединения сброшены");
});

// --- Overlays & Modals ---
$$(".overlay").forEach((ov) => {
  ov.addEventListener("click", (e) => {
    if (e.target === ov || e.target.closest("[data-close]")) closeOverlay(ov);
  });
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  const openOverlays = $$(".overlay.open");
  if (openOverlays.length > 0) {
    openOverlays.forEach(closeOverlay);
    return;
  }
  if (activeView === "map" && (sel || selectedAppIds.size > 0)) {
    clearAllSelections({ restoreFocus: Boolean(sel) });
  }
});

// Modal 1: Import VPN / Subscription
$("#btnPasteVpn").addEventListener("click", async () => {
  try {
    const txt = await api.readClipboardText();
    if (txt) {
      $("#vpnInput").value = txt.trim();
      $("#vpnInput").focus();
    } else {
      toast("Буфер обмена пуст", "var(--muted)");
    }
  } catch {
    toast("Не удалось прочитать буфер обмена", "var(--warn)");
  }
});

$("#vpnImportForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#vpnInput").value.trim();
  if (!input) return;
  const name = $("#vpnNameInput").value.trim();
  const customHwid = $("#vpnHwidInput").value.trim();
  const userAgentMode = $("#vpnUaInput").value;
  const errBox = $("#vpnModalErr");
  const submitBtn = $("#btnVpnSubmit");

  errBox.hidden = true;
  submitBtn.disabled = true;
  submitBtn.textContent = "Импортирую…";

  try {
    const res = await api.importVpn({ input, name, customHwid, userAgentMode });
    applyServerMutationResult(res);
    if (!res?.ok) {
      errBox.textContent = res?.error || "Не удалось импортировать VPN / подписку.";
      errBox.hidden = false;
      return;
    }

    closeOverlay($("#vpnOv"));
    if (res.source?.id) selectedSourceId = res.source.id;
    await refreshAll({ forceVpns: true, forceRules: true });

    if (activeView === "map" && res.slot?.id) {
      revealSlotIfHidden(res.slot.id);
      selectedAppIds.clear();
      sel = { kind: "slot", id: `slot:${res.slot.id}` };
      renderMap();
    } else if (activeView === "vpns") {
      renderVpnsTab({ forceDetail: true });
    }

    const srvCount = res.source?.servers?.length ?? 1;
    const warnSuffix = res.warning ? ` (⚠ ${res.warning})` : "";
    toast(`Добавлено: ${res.source?.name || name || "VPN"} (${srvCount} ${plural(srvCount, "сервер", "сервера", "серверов")})${warnSuffix}`, res.slot?.color || "var(--ok)");
  } catch (err) {
    errBox.textContent = err instanceof Error ? err.message : String(err);
    errBox.hidden = false;
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = "Импортировать";
  }
});

// Modal 2: Add / Edit App
let appFormSaving = false;
$("#appProcsInput").addEventListener("input", () => setAppModalError(""));
$("#appPathInput").addEventListener("input", () => setAppModalError(""));

$("#appForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (appFormSaving) return;

  const editId = $("#appEditId").value.trim();
  const name = $("#appNameInput").value.trim();
  const processes = dedupeAppProcesses($("#appProcsInput").value.split(","));
  const pathIncludes = $("#appPathInput").value.trim();
  if (!name) return;
  if (!processes.length) {
    setAppModalError("Укажите хотя бы один процесс .exe.");
    $("#appProcsInput").focus();
    return;
  }

  const conflicts = findAppProcessConflicts(state.config?.apps, processes, pathIncludes, editId);
  if (conflicts.length > 0) {
    setAppModalError(formatAppProcessConflictsError(conflicts));
    $("#appProcsInput").focus();
    return;
  }

  setAppModalError("");
  const kind = $("#appKindInput").value;
  const target = $("#appTargetInput").value;
  const id = editId || `app-${Date.now()}`;
  const submitBtn = $("#appSubmitBtn");

  appFormSaving = true;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = editId ? "Сохраняю…" : "Добавляю…";
  }

  try {
    let blockedConflicts = null;
    await persistConfig((cfg) => {
      const liveConflicts = findAppProcessConflicts(cfg.apps, processes, pathIncludes, editId);
      if (liveConflicts.length > 0) {
        blockedConflicts = liveConflicts;
        return false;
      }
      if (editId) {
        const a = cfg.apps.find((x) => x.id === editId);
        if (a) {
          a.name = name;
          a.kind = kind;
          a.processes = processes;
          a.target = target;
          if (pathIncludes) a.pathIncludes = pathIncludes;
          else delete a.pathIncludes;
        }
      } else {
        cfg.apps.push({
          id,
          name,
          kind,
          processes,
          ...(pathIncludes ? { pathIncludes } : {}),
          target
        });
      }
    });

    if (blockedConflicts) {
      setAppModalError(formatAppProcessConflictsError(blockedConflicts));
      $("#appProcsInput").focus();
      return;
    }

    e.target.reset();
    closeOverlay($("#appOv"));
    const appObj = (state.snapshot?.apps || []).find((a) => a.id === id);
    if (hideInactiveApps && appObj && !appObj.running) {
      hideInactiveApps = false;
      localStorage.setItem("prs_hide_inactive", "0");
    }
    selectedAppIds.clear();
    sel = { kind: "app", id };
    lastSelectedAppId = id;
    renderMap();
    void loadProcessInspection(id, true);
    toast(editId ? `${name} обновлено` : `${name} добавлено на карту`, resolveTargetModel(target).hex);
  } finally {
    appFormSaving = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = $("#appEditId").value.trim() ? "Сохранить" : "Добавить";
    }
  }
});

// Modal 3: Autostart (standalone)
$("#openAuto").addEventListener("click", () => void openAutostartModal());
$("#autoStartupModeInput").addEventListener("change", (e) => {
  $("#seqModeLabel").textContent = { tun: "TUN", proxy: "Proxy", monitor: "Мониторинг" }[e.target.value] || e.target.value;
});

function collectAutostartForm() {
  return {
    startMinimized: $("#autoMinimizedInput").checked,
    startupMode: $("#autoStartupModeInput").value
  };
}

$("#autostartForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const nextAuto = collectAutostartForm();
  await persistConfig((cfg) => { cfg.autostart = nextAuto; });
  $("#autoMsg").textContent = "Настройки автозапуска сохранены.";
  toast("Настройки автозапуска сохранены", "var(--ok)");
});

$("#btnInstallAutostart").addEventListener("click", async () => {
  const btn = $("#btnInstallAutostart");
  btn.disabled = true;
  $("#autoMsg").textContent = "Регистрация задачи в Планировщике Windows…";
  try {
    const nextAuto = collectAutostartForm();
    await persistConfig((cfg) => { cfg.autostart = nextAuto; });
    const res = await api.autostartInstall({ startMinimized: nextAuto.startMinimized });
    if (res?.ok) {
      renderAutostartStatus(res.status);
      $("#autoMsg").textContent = "Готово! При следующем входе в Windows KORD запустится автоматически без UAC.";
      toast("Автозапуск включён", "var(--ok)");
    } else {
      $("#autoMsg").textContent = `Ошибка: ${res?.error || "не удалось создать задачу"}`;
    }
  } finally {
    btn.disabled = false;
  }
});

$("#btnRemoveAutostart").addEventListener("click", async () => {
  const res = await api.autostartRemove();
  if (res?.ok) {
    renderAutostartStatus(res.status);
    $("#autoMsg").textContent = "Задача удалена из Планировщика Windows.";
    toast("Автозапуск отключён");
  } else {
    $("#autoMsg").textContent = `Ошибка: ${res?.error || "не удалось удалить задачу"}`;
  }
});

// Modal 4: Multi-select Fallback Server & Slot Picker
function openFallbackPicker(slotId) {
  const slotMap = getSlotMap();
  const s = slotMap.get(`slot:${slotId}`);
  if (!s || s.isDirect) return;
  const allSlots = buildSlotModels().filter((x) => !x.isDirect && x.slotId !== slotId && x.online);
  const fb = s.fallback || getDefaultSlotFallback();
  const exclSet = new Set(fb.excludedServerIds || []);

  const checkedServers = new Set();
  for (const srv of s.servers || []) {
    if (srv.id === s.selectedServerId) continue;
    if (!exclSet.has(srv.id)) checkedServers.add(srv.id);
  }

  const checkedSlots = new Set(
    Array.isArray(fb.allowedSlotIds)
      ? fb.allowedSlotIds.filter((id) => allSlots.some((o) => o.slotId === id))
      : (fb.chain || []).filter((x) => x.kind === "slot").map((x) => x.slotId)
  );
  // For single-server slots with no saved slot preference and empty chain, pre-check available other slots for convenience
  if (!Array.isArray(fb.allowedSlotIds) && (s.servers || []).length <= 1 && checkedSlots.size === 0) {
    for (const o of allSlots) checkedSlots.add(o.slotId);
  }
  const includeDirect = (fb.chain || []).some((x) => x.kind === "direct");

  fbPickerState = {
    slotId,
    checkedServers,
    checkedSlots,
    includeDirect,
    query: ""
  };

  $("#fbPickerTitle").textContent = `Выбор серверов — ${s.name}`;
  $("#fbPickerSearch").value = "";
  const maxSel = $("#fbPickerMaxSteps");
  const curMax = String(fb.maxAutoSteps || 3);
  maxSel.value = ["3", "5", "8", "24"].includes(curMax) ? curMax : "3";
  renderFallbackPickerModal();
  openOverlay("fbPickerOv");
  setTimeout(() => $("#fbPickerSearch")?.focus(), 20);
}

function renderFallbackPickerModal() {
  if (!fbPickerState) return;
  const { slotId, checkedServers, checkedSlots, includeDirect, query } = fbPickerState;
  const slotMap = getSlotMap();
  const s = slotMap.get(`slot:${slotId}`);
  if (!s) return;
  const otherSlots = buildSlotModels().filter((x) => !x.isDirect && x.slotId !== slotId && x.online);
  const q = query.trim().toLowerCase();

  let html = "";

  // Group 1: Servers in this subscription
  if (s.servers.length > 0) {
    const filteredSrvs = s.servers.filter((srv) => !q || srv.name.toLowerCase().includes(q) || String(srv.protocol || "").toLowerCase().includes(q));
    const candCount = s.servers.filter((srv) => srv.id !== s.selectedServerId).length;
    html += `<div class="fbp-group">
      <div class="fbp-group-head">
        <span>Серверы подписки (${esc(s.sourceName)})</span>
        <span>выбрано ${checkedServers.size} из ${candCount}</span>
      </div>
      ${filteredSrvs.length
        ? filteredSrvs.map((srv) => {
            const isPrimary = srv.id === s.selectedServerId;
            const checked = !isPrimary && checkedServers.has(srv.id);
            const warn = classifyServerWarningTag(srv);
            const msTxt = srv.ping?.ok ? `${srv.ping.ms} мс` : (srv.ping ? "err" : "—");
            return `<label class="fbp-item ${checked ? "is-checked" : ""} ${isPrimary ? "is-primary" : ""}">
              <input type="checkbox" data-fbp-srv="${esc(srv.id)}" ${checked ? "checked" : ""} ${isPrimary ? "disabled" : ""} />
              <span class="fbp-name" title="${esc(srv.name)}">${esc(srv.name)}</span>
              ${isPrimary ? `<span class="fbp-tag primary">основной</span>` : ""}
              ${!isPrimary && warn.limited ? `<span class="fbp-tag warn">${esc(warn.label)}</span>` : ""}
              ${srv.protocol ? `<span class="fbp-tag">${esc(srv.protocol)}</span>` : ""}
              <span class="fbp-ms">${esc(msTxt)}</span>
            </label>`;
          }).join("")
        : `<div class="note" style="margin:4px 0;font-size:11.5px">Ничего не найдено по фильтру «${esc(query)}»</div>`}
    </div>`;
  }

  // Group 2: Other VPN slots
  const filteredSlots = otherSlots.filter((o) => !q || o.name.toLowerCase().includes(q));
  if (filteredSlots.length > 0) {
    html += `<div class="fbp-group">
      <div class="fbp-group-head">
        <span>Другие VPN-слоты</span>
        <span>выбрано ${checkedSlots.size} из ${otherSlots.length}</span>
      </div>
      ${filteredSlots.map((o) => {
        const checked = checkedSlots.has(o.slotId);
        return `<label class="fbp-item ${checked ? "is-checked" : ""}">
          <input type="checkbox" data-fbp-slot="${esc(o.slotId)}" ${checked ? "checked" : ""} />
          <span class="sl-dot" style="background:${o.hex};width:8px;height:8px"></span>
          <span class="fbp-name" title="${esc(o.name)}">${esc(o.name)}</span>
          <span class="fbp-tag">слот</span>
        </label>`;
      }).join("")}
    </div>`;
  }

  // Group 3: Direct fallback
  if (!q || "напрямую direct провайдер".includes(q)) {
    html += `<div class="fbp-group">
      <div class="fbp-group-head"><span>Крайний вариант</span><span></span></div>
      <label class="fbp-item ${includeDirect ? "is-checked" : ""}">
        <input type="checkbox" data-fbp-direct="1" ${includeDirect ? "checked" : ""} />
        <span class="fbp-name">→ Напрямую (провайдер)</span>
        <span class="fbp-tag">direct</span>
      </label>
    </div>`;
  }

  $("#fbPickerList").innerHTML = html;

  const totalSelected = checkedServers.size + checkedSlots.size + (includeDirect ? 1 : 0);
  const manualBtn = $("#btnFbpApplyManual");
  const autoBtn = $("#btnFbpAutoPick");
  const busy = suggestingFallbackSlots.has(slotId);
  manualBtn.textContent = `Применить вручную (${totalSelected})`;
  manualBtn.disabled = busy || totalSelected === 0;
  autoBtn.textContent = busy ? "Анализ выбранных…" : `Авто-подбор из выбранных (${totalSelected})`;
  autoBtn.disabled = busy || totalSelected === 0;
}

$("#fbPickerSearch").addEventListener("input", (e) => {
  if (!fbPickerState) return;
  fbPickerState.query = e.target.value;
  renderFallbackPickerModal();
});

$("#fbPickerList").addEventListener("change", (e) => {
  if (!fbPickerState) return;
  const inp = e.target;
  if (inp.dataset.fbpSrv) {
    if (inp.checked) fbPickerState.checkedServers.add(inp.dataset.fbpSrv);
    else fbPickerState.checkedServers.delete(inp.dataset.fbpSrv);
    renderFallbackPickerModal();
  } else if (inp.dataset.fbpSlot) {
    if (inp.checked) fbPickerState.checkedSlots.add(inp.dataset.fbpSlot);
    else fbPickerState.checkedSlots.delete(inp.dataset.fbpSlot);
    renderFallbackPickerModal();
  } else if (inp.dataset.fbpDirect) {
    fbPickerState.includeDirect = inp.checked;
    renderFallbackPickerModal();
  }
});

$("#btnFbpSelectAll").addEventListener("click", () => {
  if (!fbPickerState) return;
  const s = getSlotMap().get(`slot:${fbPickerState.slotId}`);
  if (!s) return;
  const q = fbPickerState.query.trim().toLowerCase();
  for (const srv of s.servers || []) {
    if (srv.id === s.selectedServerId) continue;
    if (q && !srv.name.toLowerCase().includes(q)) continue;
    fbPickerState.checkedServers.add(srv.id);
  }
  renderFallbackPickerModal();
});

$("#btnFbpNoLte").addEventListener("click", () => {
  if (!fbPickerState) return;
  const s = getSlotMap().get(`slot:${fbPickerState.slotId}`);
  if (!s) return;
  fbPickerState.checkedServers.clear();
  for (const srv of s.servers || []) {
    if (srv.id === s.selectedServerId) continue;
    if (!classifyServerWarningTag(srv).limited) {
      fbPickerState.checkedServers.add(srv.id);
    }
  }
  renderFallbackPickerModal();
});

$("#btnFbpSelectNone").addEventListener("click", () => {
  if (!fbPickerState) return;
  fbPickerState.checkedServers.clear();
  fbPickerState.checkedSlots.clear();
  fbPickerState.includeDirect = false;
  renderFallbackPickerModal();
});

$("#btnFbpApplyManual").addEventListener("click", async () => {
  if (!fbPickerState) return;
  const { slotId, checkedServers, checkedSlots, includeDirect } = fbPickerState;
  const s = getSlotMap().get(`slot:${slotId}`);
  if (!s) return;
  const maxSteps = Number($("#fbPickerMaxSteps").value) || 3;

  const enabledIdSet = new Set((s.servers || []).map((srv) => srv.id));
  const preservedDisabledExcl = (s.fallback?.excludedServerIds || []).filter((id) => !enabledIdSet.has(id));
  const excludedServerIds = [
    ...new Set([
      ...preservedDisabledExcl,
      ...(s.servers || [])
        .filter((srv) => srv.id !== s.selectedServerId && !checkedServers.has(srv.id))
        .map((srv) => srv.id)
    ])
  ];

  const chain = [];
  for (const srv of s.servers || []) {
    if (srv.id !== s.selectedServerId && checkedServers.has(srv.id)) {
      chain.push({ kind: "server", serverId: srv.id });
    }
  }
  for (const otherId of checkedSlots) {
    chain.push({ kind: "slot", slotId: otherId });
  }
  if (includeDirect) chain.push({ kind: "direct" });

  await saveSlotFallback(slotId, (f) => {
    f.excludedServerIds = excludedServerIds;
    f.allowedSlotIds = [...checkedSlots];
    f.maxAutoSteps = maxSteps;
    f.chain = chain.slice(0, 24);
    f.enabled = chain.length > 0;
  }, {
    toastMsg: `Применено шагов резерва: ${Math.min(chain.length, 24)}`,
    toastColor: "var(--ok)"
  });
  closeOverlay($("#fbPickerOv"));
  fbPickerState = null;
});

$("#btnFbpAutoPick").addEventListener("click", async () => {
  if (!fbPickerState) return;
  const pickerSession = fbPickerState;
  const { slotId, checkedServers, checkedSlots, includeDirect } = pickerSession;
  if (suggestingFallbackSlots.has(slotId)) return;
  const s = getSlotMap().get(`slot:${slotId}`);
  if (!s) return;
  const maxSteps = Number($("#fbPickerMaxSteps").value) || 3;
  const allowedSlotIds = [...checkedSlots];

  const enabledIdSet = new Set((s.servers || []).map((srv) => srv.id));
  const preservedDisabledExcl = (s.fallback?.excludedServerIds || []).filter((id) => !enabledIdSet.has(id));
  const excludedServerIds = [
    ...new Set([
      ...preservedDisabledExcl,
      ...(s.servers || [])
        .filter((srv) => srv.id !== s.selectedServerId && !checkedServers.has(srv.id))
        .map((srv) => srv.id)
    ])
  ];

  suggestingFallbackSlots.add(slotId);
  if (fbPickerState === pickerSession) renderFallbackPickerModal();
  renderInspector();
  try {
    // Save pool exclusions & allowed slots immediately so future Inspector Auto-Pick runs respect both!
    await saveSlotFallback(slotId, (f) => {
      f.excludedServerIds = excludedServerIds;
      f.allowedSlotIds = allowedSlotIds;
      f.maxAutoSteps = maxSteps;
    });

    const res = await api.suggestSlotFallback(slotId, {
      maxSteps,
      allowedServerIds: [...checkedServers],
      allowedSlotIds,
      includeOtherSlots: allowedSlotIds.length > 0,
      includeDirect
    });

    if (!res?.ok) {
      toast(res?.error || "Не удалось подобрать цепочку из выбранных", "var(--bad)");
    } else {
      fallbackAnalysisBySlot.set(slotId, res.summary || "");
      await saveSlotFallback(slotId, (f) => {
        f.excludedServerIds = excludedServerIds;
        f.allowedSlotIds = allowedSlotIds;
        f.maxAutoSteps = maxSteps;
        f.chain = res.chain;
        f.enabled = true;
      }, {
        toastMsg: `Авто-подбор (${res.chain.length}): ${res.summary}`,
        toastColor: "var(--ok)"
      });
      await refreshAll();
      if (fbPickerState === pickerSession) {
        closeOverlay($("#fbPickerOv"));
        fbPickerState = null;
      }
    }
  } finally {
    suggestingFallbackSlots.delete(slotId);
    if (fbPickerState === pickerSession) renderFallbackPickerModal();
    renderInspector();
  }
});

// --- Live Router Events + ResizeObserver ---
api.onRouterState((st) => {
  state.router = st;
  handleRouterFallbackEvents(st);
  renderVisible();
});

api.onProbeConfigsProgress?.((msg) => {
  if (!msg || !msg.runId) return;
  if (msg.phase === "start") {
    resourceProbe.runId = msg.runId;
    resourceProbe.running = true;
    resourceProbe.target = msg.target || null;
    resourceProbe.scope = msg.scope || resourceProbe.scope;
    resourceProbe.total = msg.total || 0;
    resourceProbe.done = 0;
    resourceProbe.aborted = false;
    resourceProbe.error = "";
    resourceProbe.items = Array.isArray(msg.candidates) ? msg.candidates : [];
    renderProbeTab();
    return;
  }

  if (resourceProbe.runId && msg.runId !== resourceProbe.runId) return;

  if (msg.phase === "item" && msg.item) {
    resourceProbe.done = msg.done ?? resourceProbe.done;
    resourceProbe.total = msg.total ?? resourceProbe.total;
    const idx = resourceProbe.items.findIndex((x) => x.id === msg.item.id);
    if (idx >= 0) resourceProbe.items[idx] = msg.item;
    else resourceProbe.items.push(msg.item);
    renderProbeTab();
    return;
  }

  if (msg.phase === "done") {
    resourceProbe.running = false;
    resourceProbe.done = msg.done ?? resourceProbe.done;
    resourceProbe.total = msg.total ?? resourceProbe.total;
    resourceProbe.aborted = Boolean(msg.aborted);
    if (msg.error) resourceProbe.error = msg.error;
    if (Array.isArray(msg.results)) resourceProbe.items = msg.results;
    renderProbeTab();
  }
});

window.addEventListener("resize", () => {
  if (activeView === "map") drawCables();
});

if (typeof ResizeObserver !== "undefined") {
  const ro = new ResizeObserver(() => {
    if (activeView === "map") drawCables();
  });
  ro.observe($("#board"));
  ro.observe($("#boardGrid"));
}

if (document.fonts?.ready) {
  document.fonts.ready.then(() => {
    if (activeView === "map") drawCables();
  });
}

$("#inspector")?.addEventListener("transitionend", (e) => {
  if (e.propertyName === "width" && activeView === "map") {
    drawCables();
  }
});

// --- Boot ---
// Register window-activity listeners BEFORE awaiting api.init() so focus/blur/show events
// arriving during startup are never dropped.
api.onWindowActivity?.((st) => applyWindowActivity(st, { fromEvent: true }));
window.addEventListener("focus", () => applyWindowActivity({ visible: !document.hidden, focused: true }, { fromEvent: true }));
window.addEventListener("blur", () => applyWindowActivity({ focused: false }, { fromEvent: true }));
document.addEventListener("visibilitychange", () => {
  applyWindowActivity({
    visible: !document.hidden,
    focused: document.hidden ? false : document.hasFocus()
  }, { fromEvent: true });
});

const initData = await api.init();
state = { ...state, ...initData, liveConnections: [], appIcons: state.appIcons || {} };
lastSnapshotCompletedAt = Date.now();
if (!liveWindowActivitySeen && initData?.windowActivity) {
  windowActivity = {
    visible: Boolean(initData.windowActivity.visible),
    focused: Boolean(initData.windowActivity.focused)
  };
}
updateRunningExesDatalist();

renderVisible({ forceRules: true, forceVpns: true });

void initAppIcons({
  api,
  state,
  getAppsById: () => state.snapshot?.apps || state.config?.apps || [],
  appMark
});

bootReady = true;
applyWindowActivity();
