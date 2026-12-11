import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateDefaultHwid } from "./subscriptions.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const DATA_DIR = process.env.KORD_DATA_DIR && process.env.KORD_DATA_DIR.trim()
  ? resolve(process.env.KORD_DATA_DIR.trim())
  : (process.env.APPDATA
      ? join(process.env.APPDATA, "ProxyRouterStudio")
      : join(ROOT, "data"));
export const CONFIG_FILE = join(DATA_DIR, "router-config.json");

export const SLOT_COLORS = ["#f08a4b", "#4fb3d9", "#c084fc", "#7bd389", "#e8c547", "#f472b6"];

export function resolveBundledSingBoxPath() {
  const candidates = [
    join(ROOT.replace("app.asar", "app.asar.unpacked"), "bin", "sing-box.exe"),
    join(ROOT, "bin", "sing-box.exe"),
    join(dirname(process.execPath || ""), "resources", "app.asar.unpacked", "bin", "sing-box.exe")
  ];
  return candidates.find((p) => p && existsSync(p)) || candidates[0];
}

export function resolveBundledWintunPath(singBoxPath = "") {
  const candidates = [
    join(ROOT.replace("app.asar", "app.asar.unpacked"), "bin", "wintun.dll"),
    join(ROOT, "bin", "wintun.dll"),
    join(dirname(process.execPath || ""), "resources", "app.asar.unpacked", "bin", "wintun.dll"),
    singBoxPath ? join(dirname(singBoxPath), "wintun.dll") : "",
    singBoxPath ? join(dirname(singBoxPath), "..", "xray", "wintun.dll") : ""
  ];
  return candidates.find((p) => p && existsSync(p)) || null;
}

export function createEmptyRuleList() {
  return {
    domains: [],
    ips: [],
    processes: [],
    ports: [],
    protocols: [],
    network: ""
  };
}

export function normalizeAppPathFilter(value) {
  return String(value || "")
    .trim()
    .replace(/\//g, "\\")
    .replace(/\\+/g, "\\")
    .replace(/^\\+|\\+$/g, "")
    .toLowerCase();
}

export function normalizeAppProcessKey(value) {
  const s = String(value || "").trim().toLowerCase();
  if (!s) return "";
  return s.includes(".") ? s : `${s}.exe`;
}

export function dedupeAppProcesses(raw) {
  const items = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const proc = String(item || "").trim();
    const key = normalizeAppProcessKey(proc);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(proc);
  }
  return out;
}

export function createDefaultSlotRouting() {
  return {
    mode: "exclude", // "exclude" (all except bypass -> direct) | "only" (only matching -> VPN, rest -> direct)
    bypassTorrents: false,
    bypassPresetIds: [],
    bypassList: createEmptyRuleList(),
    onlyPresetIds: [],
    onlyList: createEmptyRuleList(),
    forcePresetIds: [],
    forceList: createEmptyRuleList()
  };
}

export function normalizeStringList(raw, { sort = false } = {}) {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\r\n,]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const v = String(item || "").trim().replace(/,$/, "");
    if (!v || v.startsWith("#")) continue;
    const key = v.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  if (sort) out.sort((a, b) => a.localeCompare(b));
  return out;
}

export function normalizeRuleList(raw, { sort = false } = {}) {
  const r = raw && typeof raw === "object" ? raw : {};
  const allowedProtocols = new Set(["http", "tls", "quic", "bittorrent"]);
  const protocols = Array.isArray(r.protocols)
    ? [...new Set(r.protocols.map((p) => String(p).toLowerCase()).filter((p) => allowedProtocols.has(p)))]
    : [];
  const network = ["tcp", "udp"].includes(String(r.network || "").toLowerCase())
    ? String(r.network).toLowerCase()
    : "";
  return {
    domains: normalizeStringList(r.domains, { sort }),
    ips: normalizeStringList(r.ips, { sort }),
    processes: normalizeStringList(r.processes, { sort }),
    ports: normalizeStringList(r.ports, { sort }),
    protocols,
    network
  };
}

export const DEFAULT_PRESETS = [
  {
    id: "preset-ru-banks",
    name: "Банки и сайты РФ",
    globalDirect: false,
    domains: ["gosuslugi.ru", "sberbank.ru", "tbank.ru", "vk.com", "yandex.ru", "ozon.ru", "wildberries.ru"],
    ips: [],
    processes: [],
    ports: [],
    protocols: [],
    network: ""
  },
  {
    id: "preset-streaming",
    name: "Twitch & YouTube",
    globalDirect: false,
    domains: ["twitch.tv", "ttvnw.net", "jtvnw.net", "youtube.com", "googlevideo.com", "ytimg.com"],
    ips: [],
    processes: [],
    ports: [],
    protocols: [],
    network: ""
  },
  {
    id: "preset-ai-dev",
    name: "AI & Dev сервисы",
    globalDirect: false,
    domains: ["openai.com", "chatgpt.com", "anthropic.com", "claude.ai", "cursor.sh", "githubcopilot.com", "generativelanguage.googleapis.com"],
    ips: [],
    processes: [],
    ports: [],
    protocols: [],
    network: ""
  }
];

export const DEFAULT_CONFIG = {
  version: 2,
  singBoxPath: resolveBundledSingBoxPath(),
  routerPort: 10800,
  testProxyPort: 10801,
  clashApiPort: 9095,
  hwid: generateDefaultHwid(),
  routingMode: "split", // "split" | "global"
  defaultTarget: "direct",
  globalSlotId: "",
  sources: [],
  slots: [],
  presets: structuredClone(DEFAULT_PRESETS),
  apps: [
    {
      id: "chrome",
      name: "Chrome",
      kind: "browser",
      processes: ["chrome.exe"],
      target: "direct"
    },
    {
      id: "discord",
      name: "Discord",
      kind: "app",
      processes: ["Discord.exe"],
      target: "direct"
    },
    {
      id: "telegram",
      name: "Telegram",
      kind: "app",
      processes: ["Telegram.exe"],
      target: "direct"
    }
  ],
  autostart: {
    startMinimized: true,
    startupMode: "proxy" // "tun" | "proxy" | "monitor"
  }
};

export function normalizeTarget(value, validSlotIds = null, allowBlock = false) {
  if (value === "direct") return "direct";
  if (allowBlock && value === "block") return "block";
  if (typeof value === "string" && value.startsWith("slot:")) {
    const sid = value.slice(5);
    if (!validSlotIds || validSlotIds.has(sid)) return value;
  }
  return "direct";
}

function clampPort(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : fallback;
}

function normalizeServerEntry(s, idx) {
  if (!s || typeof s !== "object") return null;
  const outbounds = Array.isArray(s.outbounds)
    ? s.outbounds.filter((o) => o && typeof o === "object" && typeof o.type === "string")
    : [];
  if (outbounds.length === 0) return null;
  return {
    id: String(s.id || `srv-${idx}`).trim().slice(0, 64),
    name: String(s.name || `Сервер #${idx + 1}`).trim().slice(0, 120),
    protocol: String(s.protocol || outbounds[0].type || "proxy").trim().slice(0, 24),
    security: String(s.security || "none").trim().slice(0, 24),
    transport: String(s.transport || "tcp").trim().slice(0, 24),
    server: String(s.server || outbounds[0].server || "").trim().slice(0, 160),
    port: Number(s.port || outbounds[0].server_port) || 443,
    ...(s.disabled ? { disabled: true } : {}),
    ...(s.rawUri ? { rawUri: String(s.rawUri) } : {}),
    outbounds
  };
}

function normalizeSource(s, idx) {
  if (!s || typeof s !== "object") return null;
  const id = String(s.id || `src-${idx}`).trim().slice(0, 48);
  const kind = ["subscription", "single", "manual-group"].includes(s.kind) ? s.kind : "single";
  const servers = Array.isArray(s.servers)
    ? s.servers.map(normalizeServerEntry).filter(Boolean)
    : [];
  const rawMeta = s.meta && typeof s.meta === "object" ? s.meta : {};
  return {
    id,
    name: String(s.name || rawMeta.title || `VPN #${idx + 1}`).trim().slice(0, 80),
    kind,
    url: kind === "subscription" ? String(s.url || "").trim() : "",
    rawUri: kind === "single" ? String(s.rawUri || "").trim() : "",
    userAgentMode: ["auto", "happ", "v2rayn", "singbox"].includes(s.userAgentMode) ? s.userAgentMode : "auto",
    customHwid: typeof s.customHwid === "string" ? s.customHwid.trim().slice(0, 64) : "",
    updateIntervalHours: Math.max(1, Math.min(168, Number(s.updateIntervalHours) || 6)),
    lastUpdatedAt: Number(s.lastUpdatedAt) || 0,
    meta: {
      title: String(rawMeta.title || "").trim().slice(0, 80),
      upload: Number(rawMeta.upload) || 0,
      download: Number(rawMeta.download) || 0,
      total: Number(rawMeta.total) || 0,
      expire: Number(rawMeta.expire) || 0,
      warning: String(rawMeta.warning || "").trim().slice(0, 220)
    },
    servers
  };
}

export function createDefaultSlotFallback() {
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

function clampInt(val, min, max, def) {
  const n = Math.round(Number(val));
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def;
}

export function normalizeSlotFallback(raw, slot, sourcesById, validSlotIds) {
  const fb = raw && typeof raw === "object" ? raw : {};
  const src = sourcesById.get(slot.sourceId);
  const allServerIds = new Set((src?.servers || []).map((s) => s.id));
  const enabledServers = (src?.servers || []).filter((s) => !s.disabled);
  const validServerIds = new Set(enabledServers.map((s) => s.id));
  const multiServer = enabledServers.length > 1;
  const seen = new Set();
  const chain = [];

  for (const item of Array.isArray(fb.chain) ? fb.chain : []) {
    if (!item || typeof item !== "object") continue;
    if (item.kind === "server") {
      const serverId = String(item.serverId || "").trim();
      if (!serverId) continue;
      if (serverId === "__auto__") {
        if (!multiServer) continue;
      } else if (!validServerIds.has(serverId)) {
        continue;
      }
      const key = `server:${serverId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      chain.push({ kind: "server", serverId });
    } else if (item.kind === "slot") {
      const slotId = String(item.slotId || "").trim();
      if (!slotId || slotId === slot.id || !validSlotIds.has(slotId)) continue;
      const key = `slot:${slotId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      chain.push({ kind: "slot", slotId });
    } else if (item.kind === "direct") {
      if (seen.has("direct")) continue;
      seen.add("direct");
      chain.push({ kind: "direct" });
    }
    if (chain.length >= 24) break;
  }

  const excludedServerIds = Array.isArray(fb.excludedServerIds)
    ? [...new Set(fb.excludedServerIds.map((x) => String(x || "").trim()).filter((id) => allServerIds.has(id)))]
    : [];

  const allowedSlotIds = Array.isArray(fb.allowedSlotIds)
    ? [...new Set(fb.allowedSlotIds.map((x) => String(x || "").trim()).filter((id) => id && id !== slot.id && validSlotIds.has(id)))]
    : null;

  return {
    enabled: Boolean(fb.enabled),
    failThreshold: clampInt(fb.failThreshold, 1, 10, 3),
    recoverThreshold: clampInt(fb.recoverThreshold, 1, 10, 2),
    intervalSec: clampInt(fb.intervalSec, 5, 300, 20),
    timeoutMs: clampInt(fb.timeoutMs, 1500, 15000, 4500),
    autoRecover: fb.autoRecover !== false,
    maxAutoSteps: clampInt(fb.maxAutoSteps, 1, 24, 3),
    excludedServerIds,
    allowedSlotIds,
    chain
  };
}

function normalizeSlot(sl, idx, validSourceIds, validPresetIds, usedPorts, baseSlotPort = 10811) {
  if (!sl || typeof sl !== "object") return null;
  const sourceId = String(sl.sourceId || "").trim();
  if (!validSourceIds.has(sourceId)) return null;
  const id = String(sl.id || `slot-${idx}`).trim().slice(0, 48);
  const rawRouting = sl.routing && typeof sl.routing === "object" ? sl.routing : {};
  const filterPresets = (arr) =>
    Array.isArray(arr)
      ? [...new Set(arr.map((x) => String(x).trim()).filter((x) => validPresetIds.has(x)))]
      : [];

  let localPort = null;
  if (sl.localPort === null || sl.localPort === "" || sl.localPort === 0) {
    localPort = null;
  } else if (Number.isInteger(Number(sl.localPort)) && Number(sl.localPort) >= 1024 && Number(sl.localPort) <= 65535 && !usedPorts.has(Number(sl.localPort))) {
    localPort = Number(sl.localPort);
    usedPorts.add(localPort);
  } else {
    let candidate = baseSlotPort;
    while (usedPorts.has(candidate) || candidate === 10808 || candidate === 10818) candidate++;
    localPort = candidate;
    usedPorts.add(localPort);
  }

  return {
    id,
    sourceId,
    name: String(sl.name || `VPN слот #${idx + 1}`).trim().slice(0, 64),
    color: typeof sl.color === "string" && /^#[0-9a-f]{6}$/i.test(sl.color)
      ? sl.color
      : SLOT_COLORS[idx % SLOT_COLORS.length],
    isCopy: Boolean(sl.isCopy),
    localPort,
    selectedServerId: String(sl.selectedServerId || "__auto__").trim(),
    routing: {
      mode: rawRouting.mode === "only" ? "only" : "exclude",
      bypassTorrents: Boolean(rawRouting.bypassTorrents),
      bypassPresetIds: filterPresets(rawRouting.bypassPresetIds),
      bypassList: normalizeRuleList(rawRouting.bypassList),
      onlyPresetIds: filterPresets(rawRouting.onlyPresetIds),
      onlyList: normalizeRuleList(rawRouting.onlyList),
      forcePresetIds: filterPresets(rawRouting.forcePresetIds),
      forceList: normalizeRuleList(rawRouting.forceList)
    },
    _rawFallback: sl.fallback
  };
}

function normalizePreset(p, idx) {
  if (!p || typeof p !== "object") return null;
  const id = String(p.id || `preset-${idx}`).trim().slice(0, 48);
  const sort = Boolean(p.autoSort);
  const list = normalizeRuleList(p, { sort });
  return {
    id,
    name: String(p.name || `Набор #${idx + 1}`).trim().slice(0, 80),
    globalDirect: Boolean(p.globalDirect),
    ...list
  };
}

export function normalizeConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};

  // Migrate legacy v1 rules into presets if upgrading from v1
  let rawPresets = Array.isArray(src.presets) ? src.presets : null;
  if (!rawPresets) {
    rawPresets = structuredClone(DEFAULT_PRESETS);
    if (Array.isArray(src.rules)) {
      for (const r of src.rules) {
        if (!r?.entries?.length) continue;
        const domains = [];
        const ips = [];
        const processes = [];
        const ports = [];
        for (const e of r.entries) {
          const item = String(e || "").trim();
          if (!item) continue;
          if (/^port:/i.test(item)) ports.push(item.slice(5).trim());
          else if (/\.exe$/i.test(item) || /^path:/i.test(item)) processes.push(item);
          else if (/^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(item)) ips.push(item);
          else domains.push(item.replace(/^domain:/i, ""));
        }
        if (!rawPresets.some((x) => x.name.toLowerCase() === String(r.name || "").toLowerCase())) {
          rawPresets.push({
            id: `preset-mig-${String(r.id || rawPresets.length).slice(0, 24)}`,
            name: String(r.name || "Правило"),
            globalDirect: Boolean(r.enabled && r.target === "direct"),
            domains, ips, processes, ports, protocols: [], network: ""
          });
        }
      }
    }
  }

  const presets = rawPresets.map(normalizePreset).filter(Boolean);
  const validPresetIds = new Set(presets.map((p) => p.id));

  const sources = Array.isArray(src.sources)
    ? src.sources.map(normalizeSource).filter(Boolean)
    : [];
  const validSourceIds = new Set(sources.map((s) => s.id));

  const routerPort = clampPort(src.routerPort, DEFAULT_CONFIG.routerPort);
  const testProxyPort = clampPort(src.testProxyPort, DEFAULT_CONFIG.testProxyPort);
  const clashApiPort = clampPort(src.clashApiPort, DEFAULT_CONFIG.clashApiPort);
  const usedSlotPorts = new Set([routerPort, testProxyPort, clashApiPort]);
  const baseSlotPort = routerPort === DEFAULT_CONFIG.routerPort
    ? 10811
    : (routerPort + 10 <= 65000 ? routerPort + 10 : Math.max(20000, routerPort - 100));

  let slots = Array.isArray(src.slots)
    ? src.slots.map((sl, i) => normalizeSlot(sl, i, validSourceIds, validPresetIds, usedSlotPorts, baseSlotPort)).filter(Boolean)
    : [];

  // Ensure every source has at least one primary slot if slots array was empty
  if (slots.length === 0 && sources.length > 0) {
    slots = sources.map((source, idx) => normalizeSlot({
      id: `slot-${source.id.replace(/^src-/, "")}`,
      sourceId: source.id,
      name: source.name,
      color: SLOT_COLORS[idx % SLOT_COLORS.length],
      isCopy: false,
      selectedServerId: source.servers[0]?.id || "__auto__",
      routing: createDefaultSlotRouting()
    }, idx, validSourceIds, validPresetIds, usedSlotPorts, baseSlotPort)).filter(Boolean);
  }

  const validSlotIds = new Set(slots.map((s) => s.id));
  const sourcesById = new Map(sources.map((s) => [s.id, s]));
  slots = slots.map((sl) => {
    const { _rawFallback, ...rest } = sl;
    const srcForSlot = sourcesById.get(rest.sourceId);
    const enabledServers = (srcForSlot?.servers || []).filter((s) => !s.disabled);
    let selectedServerId = rest.selectedServerId;
    if (selectedServerId !== "__auto__" && enabledServers.length > 0 && !enabledServers.some((s) => s.id === selectedServerId)) {
      selectedServerId = enabledServers[0].id;
    }
    const fixedSlot = { ...rest, selectedServerId };
    return {
      ...fixedSlot,
      fallback: normalizeSlotFallback(_rawFallback, fixedSlot, sourcesById, validSlotIds)
    };
  });

  const seenAppProcKeys = new Set();
  const normalizedApps = Array.isArray(src.apps) && src.apps.length > 0
    ? src.apps
        .filter((a) => a && typeof a.id === "string" && typeof a.name === "string")
        .map((a) => {
          const id = a.id.trim().slice(0, 48);
          let processes = Array.isArray(a.processes)
            ? dedupeAppProcesses(a.processes)
            : [];
          let pathIncludes = typeof a.pathIncludes === "string" && a.pathIncludes.trim() ? a.pathIncludes.trim() : undefined;
          let pathExcludes = typeof a.pathExcludes === "string" && a.pathExcludes.trim() ? a.pathExcludes.trim() : undefined;

          // Legacy migration: keep folder disambiguation for pre-existing v1 configs with both entries
          if (id === "poe2" && !pathIncludes) {
            pathIncludes = "Path of Exile 2";
            processes = dedupeAppProcesses(["PathOfExileSteam.exe", "PathOfExile.exe", "PathOfExile_x64Steam.exe", "PathOfExile_x64.exe", ...processes]);
          }
          if (id === "poe1" && !pathExcludes) {
            pathExcludes = "Path of Exile 2";
          }

          const hadProcesses = processes.length > 0;
          const pathKey = normalizeAppPathFilter(pathIncludes);
          const uniqueProcesses = [];
          for (const proc of processes) {
            const compositeKey = `${normalizeAppProcessKey(proc)}\0${pathKey}`;
            if (seenAppProcKeys.has(compositeKey)) continue;
            seenAppProcKeys.add(compositeKey);
            uniqueProcesses.push(proc);
          }
          if (hadProcesses && uniqueProcesses.length === 0) return null;
          processes = uniqueProcesses;

          const portRoutes = Array.isArray(a.portRoutes)
            ? a.portRoutes
                .filter((pr) => Number.isInteger(Number(pr?.port)) && Number(pr.port) >= 1 && Number(pr.port) <= 65535)
                .map((pr) => ({
                  port: Number(pr.port),
                  label: String(pr.label || `Порт ${pr.port}`).trim().slice(0, 40),
                  target: normalizeTarget(pr.target, validSlotIds)
                }))
            : [];

          return {
            id,
            name: a.name.trim().slice(0, 60),
            kind: ["browser", "dev", "game", "app"].includes(a.kind) ? a.kind : "app",
            processes,
            ...(pathIncludes ? { pathIncludes } : {}),
            ...(pathExcludes ? { pathExcludes } : {}),
            ...(portRoutes.length ? { portRoutes } : {}),
            target: normalizeTarget(a.target, validSlotIds, true)
          };
        })
        .filter(Boolean)
    : [];

  const apps = normalizedApps.length > 0
    ? normalizedApps
    : structuredClone(DEFAULT_CONFIG.apps);

  const rawAuto = src.autostart && typeof src.autostart === "object" ? src.autostart : {};
  const autostart = {
    startMinimized: rawAuto.startMinimized !== false,
    startupMode: ["monitor", "proxy", "tun"].includes(rawAuto.startupMode)
      ? rawAuto.startupMode
      : "proxy"
  };

  let singBoxPath = typeof src.singBoxPath === "string" && src.singBoxPath.trim()
    ? src.singBoxPath.trim()
    : resolveBundledSingBoxPath();
  // Prefer bundled bin/sing-box.exe if configured path points to legacy v2rayN or doesn't exist
  const bundled = resolveBundledSingBoxPath();
  if ((!existsSync(singBoxPath) || /\\v2rayN\\/i.test(singBoxPath)) && existsSync(bundled)) {
    singBoxPath = bundled;
  }

  const globalSlotId = validSlotIds.has(src.globalSlotId)
    ? src.globalSlotId
    : (slots[0]?.id || "");

  return {
    version: 2,
    singBoxPath,
    routerPort: clampPort(src.routerPort, DEFAULT_CONFIG.routerPort),
    testProxyPort: clampPort(src.testProxyPort, DEFAULT_CONFIG.testProxyPort),
    clashApiPort: clampPort(src.clashApiPort, DEFAULT_CONFIG.clashApiPort),
    hwid: typeof src.hwid === "string" && src.hwid.trim() ? src.hwid.trim().slice(0, 64) : generateDefaultHwid(),
    routingMode: src.routingMode === "global" ? "global" : "split",
    defaultTarget: normalizeTarget(src.defaultTarget, validSlotIds),
    globalSlotId,
    sources,
    slots,
    presets,
    apps,
    autostart
  };
}

export async function loadConfig() {
  try {
    if (!existsSync(CONFIG_FILE)) {
      const cfg = normalizeConfig(DEFAULT_CONFIG);
      await saveConfig(cfg);
      return cfg;
    }
    const raw = JSON.parse(await readFile(CONFIG_FILE, "utf8"));
    const normalized = normalizeConfig(raw);
    if (raw.version !== 2) {
      await saveConfig(normalized);
    }
    return normalized;
  } catch {
    return normalizeConfig(DEFAULT_CONFIG);
  }
}

export async function saveConfig(config) {
  const normalized = normalizeConfig(config);
  await mkdir(dirname(CONFIG_FILE), { recursive: true });
  await writeFile(CONFIG_FILE, JSON.stringify(normalized, null, 2) + "\n", "utf8");
  return normalized;
}
