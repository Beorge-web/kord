import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, mkdir, copyFile, unlink } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import net from "node:net";
import os from "node:os";
import { DATA_DIR, resolveBundledWintunPath } from "./store.mjs";

function getNetworkInterfacesSignature() {
  try {
    const ifaces = os.networkInterfaces();
    const parts = [];
    for (const [name, list] of Object.entries(ifaces || {})) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (item.internal) continue;
        parts.push(`${name}|${item.family}|${item.address}|${item.netmask || ""}`);
      }
    }
    parts.sort();
    return parts.join(";");
  } catch {
    return "";
  }
}

function getFreeTcpPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

const execFileAsync = promisify(execFile);
const GENERATED_CONFIG_FILE = join(DATA_DIR, "singbox-active.json");
const SYSTEM_HOSTS_FILE = join(
  process.env.SystemRoot || "C:\\Windows",
  "System32",
  "drivers",
  "etc",
  "hosts"
);

const BASE_TUN_EXCLUDES = [
  "127.0.0.0/8",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "169.254.0.0/16"
];

const LOOP_GUARD_PROCESSES = [
  "sing-box.exe",
  "xray.exe",
  "ExitLag.exe",
  "ExitLagPmService.exe",
  "wireguard.exe",
  "dnscrypt-proxy.exe",
  "curl.exe",
  "electron.exe",
  "Kord.exe",
  "Proxy Router Studio.exe"
];

export const TORRENT_CLIENT_PROCESSES = [
  "qbittorrent.exe",
  "uTorrent.exe",
  "uTorrentWeb.exe",
  "BitTorrent.exe",
  "BitTorrentWeb.exe",
  "transmission-qt.exe",
  "transmission-daemon.exe",
  "deluge.exe",
  "deluged.exe",
  "Tixati.exe",
  "BiglyBT.exe",
  "Zona.exe",
  "MediaGet.exe",
  "WebTorrent.exe",
  "PicoTorrent.exe",
  "BitComet.exe",
  "BitComet_x64.exe",
  "fdm.exe",
  "aria2c.exe",
  "Tribler.exe",
  "Vuze.exe"
];

const TORRENT_CLIENT_PROCESSES_LOWER = new Set(TORRENT_CLIENT_PROCESSES.map((p) => p.toLowerCase()));

export const TUN_START_TIMEOUT_MS = 30000;
export const PROXY_START_TIMEOUT_MS = 8000;

export function stripAnsi(text) {
  return String(text || "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function cleanSingBoxLogLine(raw) {
  let line = stripAnsi(raw).replace(/\r/g, "").trim();
  if (!line) return "";
  // Strip local [HH:MM:SS] prefix and sing-box "+0300 2026-12-04 14:27:41" prefix
  line = line.replace(/^\[\d{2}:\d{2}:\d{2}\]\s*/, "");
  line = line.replace(/^[+-]\d{4}\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\s+/, "");
  return line.trim();
}

function extractConciseErrorBody(line) {
  let msg = cleanSingBoxLogLine(line);
  msg = msg.replace(/^(?:FATAL|ERROR|WARN|INFO|DEBUG)(?:\[\d+\])?\s*:?\s*/i, "");
  msg = msg.replace(/^start service:\s*/i, "");
  msg = msg.replace(/^start inbound\/[a-z0-9_-]+\[[^\]]+\]:\s*/i, "");
  msg = msg.replace(/^inbound\/[a-z0-9_-]+\[[^\]]+\]:\s*/i, "");
  msg = msg.replace(/^decode config at [^:]+:\s*/i, "Ошибка конфига: ");
  msg = msg.replace(/\s+/g, " ").trim();
  if (msg.length > 160) msg = `${msg.slice(0, 157)}…`;
  return msg;
}

export function formatSingBoxStartupError({ mode = "proxy", crashed = false, exitCode = null, startLogs = [], timeoutSec = 30 } = {}) {
  const modeLabel = mode === "tun" ? "TUN" : "Proxy";
  const lines = [];
  for (const chunk of startLogs || []) {
    for (const part of String(chunk || "").split(/\r?\n/)) {
      const cleaned = cleanSingBoxLogLine(part);
      if (cleaned) lines.push(cleaned);
    }
  }
  const joined = lines.join("\n");

  if (!crashed) {
    if (mode === "tun" && /open interface take too much time|inbound\/tun|wintun/i.test(joined)) {
      return `Не удалось поднять TUN за ${timeoutSec} с — адаптер Wintun не успел открыться. Попробуйте включить TUN ещё раз.`;
    }
    return `Не удалось запустить ${modeLabel} за ${timeoutSec} с. Попробуйте ещё раз.`;
  }

  if (/access is denied|administrator|elevation|privilege|operation not permitted/i.test(joined)) {
    return mode === "tun"
      ? "Для запуска TUN нужны права администратора."
      : "Недостаточно прав для запуска sing-box.";
  }

  if (/address already in use|only one usage of each socket address|bind:/i.test(joined)) {
    const portMatch = joined.match(/127\.0\.0\.1:(\d{2,5})|:(\d{2,5})\b/);
    const port = portMatch ? (portMatch[1] || portMatch[2]) : "";
    return port
      ? `Порт ${port} уже занят другим приложением.`
      : "Локальный порт уже занят другим приложением.";
  }

  const fatalOrErr = [...lines].reverse().find((l) => /^(?:FATAL|ERROR)\b/i.test(l));
  const detail = extractConciseErrorBody(fatalOrErr || lines[lines.length - 1] || "");

  if (mode === "tun" && /wintun|create adapter|open interface|tun\[tun-in\]/i.test(joined)) {
    return detail
      ? `Ошибка TUN-адаптера: ${detail}`
      : "Не удалось создать TUN-адаптер Wintun.";
  }

  if (detail) {
    return `Ошибка запуска ${modeLabel}: ${detail}`;
  }
  return `sing-box завершился с ошибкой при старте${exitCode !== null ? ` (код ${exitCode})` : ""}.`;
}

function formatSingBoxRuntimeExitError(mode, code, recentLogs = []) {
  const modeLabel = mode === "tun" ? "TUN" : "Proxy";
  const lines = [];
  for (const entry of recentLogs || []) {
    const cleaned = cleanSingBoxLogLine(entry);
    if (cleaned) lines.push(cleaned);
  }
  const fatalOrErr = [...lines].reverse().find((l) => /^(?:FATAL|ERROR)\b/i.test(l));
  const detail = fatalOrErr ? extractConciseErrorBody(fatalOrErr) : "";
  if (detail) return `${modeLabel} остановлен: ${detail}`;
  return `${modeLabel} неожиданно остановился${code !== null ? ` (код ${code})` : ""}.`;
}

function compileTorrentBypassRules(baseMatcher = null) {
  if (!baseMatcher) {
    return [
      { protocol: ["bittorrent"], outbound: "direct" },
      { process_name: TORRENT_CLIENT_PROCESSES, outbound: "direct" }
    ];
  }
  const out = [{ ...baseMatcher, protocol: ["bittorrent"], outbound: "direct" }];
  if (!baseMatcher.process_name && !baseMatcher.process_path_regex) {
    out.push({ ...baseMatcher, process_name: TORRENT_CLIENT_PROCESSES, outbound: "direct" });
  }
  return out;
}

function guardRulesFromTorrents(rules) {
  return (rules || []).map((rule) => {
    const { outbound, action, ...matchFields } = rule;
    const actionPart = outbound !== undefined ? { outbound } : (action !== undefined ? { action } : {});
    if (Object.keys(matchFields).length === 0) return rule;
    return {
      type: "logical",
      mode: "and",
      rules: [
        matchFields,
        { protocol: ["bittorrent"], invert: true },
        { process_name: TORRENT_CLIENT_PROCESSES, invert: true }
      ],
      ...actionPart
    };
  });
}

function matchTorrentBypassAgainstProbe(probe) {
  if (!probe) return null;
  if (probe.protocol === "bittorrent") return "protocol:bittorrent";
  if (probe.procBase && TORRENT_CLIENT_PROCESSES_LOWER.has(probe.procBase)) return probe.procBase;
  return null;
}

function isPrivateOrSpecialCidr(cidr) {
  const ip = String(cidr).split("/")[0];
  return (
    ip === "0.0.0.0" ||
    ip.startsWith("127.") ||
    ip.startsWith("10.") ||
    ip.startsWith("192.168.") ||
    ip.startsWith("169.254.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip) ||
    /^(22[4-9]|23\d|24\d|25[0-5])\./.test(ip)
  );
}

export function readSystemHostsDomains(hostsFile = SYSTEM_HOSTS_FILE) {
  try {
    if (!existsSync(hostsFile)) return [];
    const text = readFileSync(hostsFile, "utf8");
    const domains = new Set();
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, "").trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 2) continue;
      for (let i = 1; i < parts.length; i++) {
        const host = parts[i].trim().toLowerCase();
        if (!host || host === "localhost" || host.startsWith("ip6-")) continue;
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) continue;
        if (/^[a-z0-9.-]+$/.test(host)) domains.add(host);
      }
    }
    return [...domains];
  } catch {
    return [];
  }
}

export async function detectWireGuardEnv() {
  try {
    const ps = [
      "$wgs = Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceDescription -like '*WireGuard*' -and $_.Status -eq 'Up' }",
      "if (-not $wgs) { '{\"cidrs\":[],\"dns\":[]}'; exit }",
      "$idx = @($wgs | Select-Object -ExpandProperty ifIndex)",
      "$routes = @(Get-NetRoute -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $idx -contains $_.InterfaceIndex -and $_.DestinationPrefix -ne '0.0.0.0/0' } | Select-Object -ExpandProperty DestinationPrefix -Unique)",
      "$dns = @(Get-DnsClientServerAddress -ErrorAction SilentlyContinue | Where-Object { $idx -contains $_.InterfaceIndex } | ForEach-Object { $_.ServerAddresses } | Where-Object { $_ -and ($_ -notlike 'fec0:*') } | Select-Object -Unique)",
      "[PSCustomObject]@{ cidrs=$routes; dns=$dns } | ConvertTo-Json -Compress"
    ].join("; ");
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps],
      { timeout: 4000, windowsHide: true }
    );
    const parsed = JSON.parse(stdout.trim() || "{}");
    const rawCidrs = Array.isArray(parsed.cidrs) ? parsed.cidrs : (parsed.cidrs ? [parsed.cidrs] : []);
    const rawDns = Array.isArray(parsed.dns) ? parsed.dns : (parsed.dns ? [parsed.dns] : []);
    const cidrs = rawCidrs.filter(
      (cidr) =>
        typeof cidr === "string" &&
        /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(cidr) &&
        !isPrivateOrSpecialCidr(cidr)
    );
    const dnsServers = rawDns
      .map((ip) => String(ip || "").trim())
      .filter((ip) => ip && net.isIP(ip) !== 0);
    return { ok: true, cidrs, dnsServers };
  } catch {
    return { ok: false, cidrs: [], dnsServers: [] };
  }
}

export async function detectWireGuardRoutes() {
  const { cidrs } = await detectWireGuardEnv();
  return cidrs;
}

export async function detectSystemBypassEnv() {
  const hostsFile = existsSync(SYSTEM_HOSTS_FILE) ? SYSTEM_HOSTS_FILE : null;
  const hostsDomains = hostsFile ? readSystemHostsDomains(hostsFile) : [];
  const { cidrs: wireGuardCidrs, dnsServers: wireGuardDnsServers } = await detectWireGuardEnv();
  return { hostsFile, hostsDomains, wireGuardCidrs, wireGuardDnsServers };
}

function escRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractServerRegion(name) {
  const s = String(name || "");
  const iso = s.match(/\b(NL|DE|PL|FI|SE|FR|GB|UK|US|CA|SG|JP|TR|KZ|LV|LT|EE|CH|AT|CZ|ES|IT|NO|BG|RO|MD|UA|IL|AE|HK)\b/i);
  if (iso) return iso[1].toUpperCase();
  const ruMap = [
    [/нидерланд|амстердам|голланд/i, "NL"],
    [/герман|франкфурт|берлин/i, "DE"],
    [/польш|варшав/i, "PL"],
    [/финлянд|хельсинк/i, "FI"],
    [/швец|стокгольм/i, "SE"],
    [/франц|париж/i, "FR"],
    [/британи|лондон|англи/i, "GB"],
    [/сша|америк|нью-йорк/i, "US"],
    [/турц|стамбул/i, "TR"],
    [/латви|риг/i, "LV"],
    [/эстони|таллин/i, "EE"],
    [/швейцар|цюрих/i, "CH"],
    [/австри|вен/i, "AT"],
    [/чехи|праг/i, "CZ"]
  ];
  for (const [re, code] of ruMap) {
    if (re.test(s)) return code;
  }
  return "";
}

function extractHostBucket(host) {
  const h = String(host || "").trim().toLowerCase();
  if (!h) return "";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    return h.split(".").slice(0, 3).join(".");
  }
  const parts = h.split(".");
  return parts.length >= 2 ? parts.slice(-2).join(".") : h;
}

function sanitizeTagPart(s) {
  return String(s || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
}

export function getNodeTag(sourceId, serverId) {
  return `node-${sanitizeTagPart(sourceId)}-${sanitizeTagPart(serverId)}`;
}

export function getAutoTag(sourceId) {
  return `auto-${sanitizeTagPart(sourceId)}`;
}

export function getSlotTag(slotId) {
  return `slot-${sanitizeTagPart(slotId)}`;
}

export function getSlotOwnTag(slotId) {
  return `own-${sanitizeTagPart(slotId)}`;
}

export function getSlotViaTag(slotId) {
  return `via-${getSlotTag(slotId)}`;
}

export function getAppRouteTag(appId) {
  return `route-app-${sanitizeTagPart(appId)}`;
}

export function getAppTorrentRouteTag(appId) {
  return `route-app-${sanitizeTagPart(appId)}-tor`;
}

export function getAppPortRouteTag(appId, port) {
  return `route-app-${sanitizeTagPart(appId)}-p${Number(port)}`;
}

export function getAppPortTorrentRouteTag(appId, port) {
  return `route-app-${sanitizeTagPart(appId)}-p${Number(port)}-tor`;
}

export const ROUTE_DEFAULT_TAG = "route-default";
export const ROUTE_DEFAULT_TOR_TAG = "route-default-tor";
export const ROUTE_GLOBAL_TAG = "route-global";
export const ROUTE_GLOBAL_TOR_TAG = "route-global-tor";

export function slotHasPerSlotRules(slot, presetsById) {
  if (!slot?.routing) return false;
  if (slot.routing.bypassTorrents) return true;
  if (slot.routing.mode === "only") return true;
  const bypassCombined = resolveCombinedRuleList(
    slot.routing.bypassPresetIds,
    slot.routing.bypassList,
    presetsById
  );
  return compileRuleListToSingBoxRules(bypassCombined, { outbound: "direct" }, { inbound: ["__check__"] }).length > 0;
}

function getSlotActiveCombinedRuleList(slot, presetsById) {
  if (!slot?.routing) return null;
  if (slot.routing.mode === "only") {
    return resolveCombinedRuleList(slot.routing.onlyPresetIds, slot.routing.onlyList, presetsById);
  }
  return resolveCombinedRuleList(slot.routing.bypassPresetIds, slot.routing.bypassList, presetsById);
}

function slotHasActiveProcessRules(slot, presetsById) {
  const combined = getSlotActiveCombinedRuleList(slot, presetsById);
  return Boolean(combined && combined.processes.length > 0);
}

function compileSlotProcessOnlyRules(slot, slotTag, presetsById, extraMatcher = null) {
  const combined = getSlotActiveCombinedRuleList(slot, presetsById);
  if (!combined || combined.processes.length === 0) return [];
  const procOnlyList = { ...combined, domains: [], ips: [] };
  const isOnlyMode = slot.routing?.mode === "only";
  const outbound = isOnlyMode ? slotTag : "direct";
  let rules = compileRuleListToSingBoxRules(procOnlyList, { outbound }, null)
    .filter((r) => r.process_name || r.process_path_regex);
  if (extraMatcher) {
    rules = rules.map((r) => ({ ...extraMatcher, ...r }));
  }
  if (isOnlyMode && slot.routing?.bypassTorrents) {
    rules = guardRulesFromTorrents(rules);
  }
  return rules;
}

function resolveLiveRouteCandidate(target, { slotsById, slotTagMap, slotEntryTagMap, isTorrentProcess = false, directSlotTagOnly = false } = {}) {
  if (target === "direct" || typeof target !== "string" || !target.startsWith("slot:")) {
    return "direct";
  }
  const slotId = target.slice(5);
  const slot = slotsById.get(slotId);
  const info = slotTagMap.get(slotId);
  if (!slot || !info?.hasServers) return "direct";
  if (isTorrentProcess && slot.routing?.bypassTorrents) return "direct";
  if (directSlotTagOnly) return info.tag;
  return slotEntryTagMap.get(slotId) || info.tag;
}

/**
 * Merges a slot's attached preset IDs + its inline RuleList into one combined RuleList.
 */
export function resolveCombinedRuleList(presetIds, inlineList, presetsById) {
  const domains = new Set();
  const ips = new Set();
  const processes = new Set();
  const ports = new Set();
  const protocols = new Set();
  let network = inlineList?.network || "";

  for (const pid of presetIds || []) {
    const p = presetsById.get(pid);
    if (!p) continue;
    for (const d of p.domains || []) domains.add(d);
    for (const ip of p.ips || []) ips.add(ip);
    for (const pr of p.processes || []) processes.add(pr);
    for (const pt of p.ports || []) ports.add(pt);
    for (const proto of p.protocols || []) protocols.add(proto);
    if (!network && p.network) network = p.network;
  }

  for (const d of inlineList?.domains || []) domains.add(d);
  for (const ip of inlineList?.ips || []) ips.add(ip);
  for (const pr of inlineList?.processes || []) processes.add(pr);
  for (const pt of inlineList?.ports || []) ports.add(pt);
  for (const proto of inlineList?.protocols || []) protocols.add(proto);

  return {
    domains: [...domains],
    ips: [...ips],
    processes: [...processes],
    ports: [...ports],
    protocols: [...protocols],
    network
  };
}

/**
 * Parses a RuleList into sing-box 1.14 rule objects using v2rayN OR semantics:
 *   (Domain match OR IP match OR Process match) AND Port AND Protocol AND Network
 * When `appMatcher` is supplied (e.g. `{ process_name: ["chrome.exe"] }`),
 * domain/ip/port filters are intersected with `appMatcher` (process-only items in the list
 * are skipped inside an app-scoped rule unless they match globally).
 */
export function compileRuleListToSingBoxRules(ruleList, actionFields, appMatcher = null) {
  const domain = [];
  const domain_suffix = [];
  const domain_keyword = [];
  const domain_regex = [];
  const ip_cidr = [];
  const process_name = [];
  const process_path_regex = [];
  const port = [];
  const port_range = [];

  for (const raw of ruleList.domains || []) {
    const item = String(raw || "").trim().replace(/,$/, "");
    if (!item || item.startsWith("#")) continue;
    if (/^domain:/i.test(item)) {
      const v = item.slice(7).trim().replace(/^\.+/, "");
      if (v) domain_suffix.push(v);
    } else if (/^full:/i.test(item)) {
      const v = item.slice(5).trim();
      if (v) domain.push(v);
    } else if (/^keyword:/i.test(item)) {
      const v = item.slice(8).trim();
      if (v) domain_keyword.push(v);
    } else if (/^regexp:/i.test(item)) {
      const v = item.slice(7).trim();
      if (v) domain_regex.push(v);
    } else if (/^\./.test(item)) {
      // Leading dot like ".astrum.top" or ".rnis" -> domain_suffix
      const v = item.replace(/^\.+/, "").replace(/\.+$/, "");
      if (v) domain_suffix.push(v);
    } else {
      const v = item.replace(/^\*?\./, "").replace(/\.+$/, "");
      if (v) domain_suffix.push(v);
    }
  }

  for (const raw of ruleList.ips || []) {
    const item = String(raw || "").trim().replace(/,$/, "");
    if (!item || item.startsWith("#")) continue;
    if (/^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(item)) {
      ip_cidr.push(item.includes("/") ? item : `${item}/32`);
    } else if (item.includes(":") && /^[0-9a-fA-F:]+(\/\d{1,3})?$/.test(item)) {
      ip_cidr.push(item.includes("/") ? item : `${item}/128`);
    }
  }

  for (const raw of ruleList.processes || []) {
    const item = String(raw || "").trim().replace(/,$/, "");
    if (!item || item.startsWith("#")) continue;
    if (/^path:/i.test(item)) {
      const v = item.slice(5).trim();
      if (v) process_path_regex.push(`(?i)${escRegex(v)}`);
    } else {
      process_name.push(item);
    }
  }

  for (const raw of ruleList.ports || []) {
    const item = String(raw || "").trim().replace(/^port:/i, "");
    if (!item) continue;
    const rangeMatch = item.match(/^(\d{1,5})\s*[-:]\s*(\d{1,5})$/);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      if (a >= 1 && b <= 65535 && a <= b) port_range.push(`${a}:${b}`);
    } else {
      const n = Number(item);
      if (Number.isInteger(n) && n >= 1 && n <= 65535) port.push(n);
    }
  }

  // Common AND modifiers (port, protocol, network, optional appMatcher)
  const common = {};
  if (appMatcher) Object.assign(common, appMatcher);
  if (port.length) common.port = port;
  if (port_range.length) common.port_range = port_range;
  if (ruleList.protocols?.length) common.protocol = ruleList.protocols;
  if (ruleList.network === "tcp" || ruleList.network === "udp") common.network = ruleList.network;

  const hasDomain = domain.length || domain_suffix.length || domain_keyword.length || domain_regex.length;
  const hasIp = ip_cidr.length > 0;
  const hasAnyProc = process_name.length > 0 || process_path_regex.length > 0;
  const hasProc = !appMatcher && hasAnyProc;
  const hasCommonOnly = Object.keys(common).some((k) => !appMatcher || !(k in appMatcher));

  const out = [];

  if (hasDomain) {
    const r = { ...common };
    if (domain.length) r.domain = domain;
    if (domain_suffix.length) r.domain_suffix = domain_suffix;
    if (domain_keyword.length) r.domain_keyword = domain_keyword;
    if (domain_regex.length) r.domain_regex = domain_regex;
    out.push({ ...r, ...actionFields });
  }
  if (hasIp) {
    out.push({ ...common, ip_cidr, ...actionFields });
  }
  if (hasProc) {
    const r = { ...common };
    if (process_name.length) r.process_name = process_name;
    if (process_path_regex.length) r.process_path_regex = process_path_regex;
    out.push({ ...r, ...actionFields });
  }

  // Pure port / protocol / network rule (no domain/ip/process at all)
  if (!hasDomain && !hasIp && !hasAnyProc && hasCommonOnly) {
    out.push({ ...common, ...actionFields });
  }

  return out;
}

function outboundSignature(ob) {
  if (!ob || typeof ob !== "object") return "";
  return [
    ob.type || "",
    ob.server || "",
    ob.server_port || 0,
    ob.uuid || "",
    ob.password || "",
    JSON.stringify(ob.transport || null),
    JSON.stringify(ob.tls || null)
  ].join("|");
}

function selectDiverseOutbounds(obs, maxCount = 8) {
  const unique = [];
  const seenSigs = new Set();
  for (const o of obs || []) {
    if (!o || typeof o !== "object") continue;
    const sig = outboundSignature(o);
    if (!sig || seenSigs.has(sig)) continue;
    seenSigs.add(sig);
    unique.push(o);
  }
  if (unique.length <= maxCount) return unique;

  const picked = [];
  const pickedSet = new Set();
  const seenTypes = new Set();
  const seenHosts = new Set();
  const typeCounts = new Map();

  const take = (idx) => {
    const o = unique[idx];
    picked.push(o);
    pickedSet.add(idx);
    const t = String(o.type || "").toLowerCase();
    const h = String(o.server || "").toLowerCase();
    if (t) {
      seenTypes.add(t);
      typeCounts.set(t, (typeCounts.get(t) || 0) + 1);
    }
    if (h) seenHosts.add(h);
  };

  // Pass 1: maximize distinct protocol types + distinct hosts
  for (let i = 0; i < unique.length && picked.length < maxCount; i++) {
    const t = String(unique[i].type || "").toLowerCase();
    const h = String(unique[i].server || "").toLowerCase();
    if (!seenTypes.has(t) && !seenHosts.has(h)) take(i);
  }
  // Pass 2: pick remaining unseen protocol types
  for (let i = 0; i < unique.length && picked.length < maxCount; i++) {
    if (pickedSet.has(i)) continue;
    const t = String(unique[i].type || "").toLowerCase();
    if (!seenTypes.has(t)) take(i);
  }
  // Pass 3: pick unseen hosts, balancing across protocol types
  while (picked.length < maxCount) {
    let bestIdx = -1;
    let bestScore = Infinity;
    for (let i = 0; i < unique.length; i++) {
      if (pickedSet.has(i)) continue;
      const h = String(unique[i].server || "").toLowerCase();
      if (seenHosts.has(h)) continue;
      const t = String(unique[i].type || "").toLowerCase();
      const score = typeCounts.get(t) || 0;
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    take(bestIdx);
  }
  // Pass 4: fill any remaining slots up to maxCount
  for (let i = 0; i < unique.length && picked.length < maxCount; i++) {
    if (!pickedSet.has(i)) take(i);
  }
  return picked;
}

/**
 * Compiles all VPN sources & slots into sing-box outbounds + lookup metadata.
 * Deduplicates identical sub-outbounds across all servers of each source and caps
 * multi-outbound urltest groups at 8 diverse sub-outbounds for fast startup.
 */
function compileVpnOutbounds(config, { skipAutoUrltest = false } = {}) {
  const outbounds = [{ type: "direct", tag: "direct" }];
  const sourceNodeTags = new Map(); // sourceId -> { autoTag, nodes: Map<serverId, nodeTag>, subTagsByServer: Map<serverId, string[]>, allTags: [] }
  const slotTagMap = new Map(); // slotId -> { tag, hasServers, defaultNodeTag, sourceId }
  const seenTags = new Set(["direct"]);

  const pushUnique = (ob) => {
    if (!ob?.tag || seenTags.has(ob.tag)) return;
    seenTags.add(ob.tag);
    outbounds.push(ob);
  };

  // 1. Compile all unique sources once (cloned slots share the exact same underlying server nodes!)
  for (const src of config.sources || []) {
    const enabledServers = (src.servers || []).filter((srv) => !srv.disabled);
    const nodesMap = new Map();
    const subTagsByServer = new Map();
    const sigToTag = new Map(); // signature -> already-compiled outbound tag within this source
    let subCounter = 0;

    // Pass 1a: compile single-outbound servers first so multi-outbound groups can reuse their tags
    for (const srv of enabledServers) {
      const obs = srv.outbounds || [];
      if (obs.length !== 1) continue;
      const nodeTag = getNodeTag(src.id, srv.id);
      const ob = obs[0];
      pushUnique({ ...structuredClone(ob), tag: nodeTag });
      const sig = outboundSignature(ob);
      if (sig && !sigToTag.has(sig)) sigToTag.set(sig, nodeTag);
      nodesMap.set(srv.id, nodeTag);
    }

    // Pass 1b: compile multi-outbound servers (capped at 8 diverse sub-outbounds, deduplicated via sigToTag)
    for (const srv of enabledServers) {
      const obs = srv.outbounds || [];
      if (obs.length <= 1) continue;
      const nodeTag = getNodeTag(src.id, srv.id);
      const chosen = selectDiverseOutbounds(obs, 8);
      if (chosen.length === 0) continue;

      const subTags = [];
      for (const o of chosen) {
        const sig = outboundSignature(o);
        let st = sig ? sigToTag.get(sig) : null;
        if (!st) {
          st = `sub-${sanitizeTagPart(src.id)}-${subCounter++}`;
          pushUnique({ ...structuredClone(o), tag: st });
          if (sig) sigToTag.set(sig, st);
        }
        if (!subTags.includes(st)) subTags.push(st);
      }

      if (subTags.length === 1) {
        pushUnique({
          type: "selector",
          tag: nodeTag,
          outbounds: subTags,
          default: subTags[0]
        });
      } else {
        pushUnique({
          type: "urltest",
          tag: nodeTag,
          outbounds: subTags,
          url: "https://www.gstatic.com/generate_204",
          interval: "5m",
          tolerance: 50
        });
      }
      subTagsByServer.set(srv.id, subTags);
      nodesMap.set(srv.id, nodeTag);
    }

    // Preserve original server order in allTags
    const allTags = [];
    for (const srv of enabledServers) {
      const tag = nodesMap.get(srv.id);
      if (tag) allTags.push(tag);
    }

    let autoTag = null;
    if (!skipAutoUrltest && allTags.length > 1) {
      autoTag = getAutoTag(src.id);
      pushUnique({
        type: "urltest",
        tag: autoTag,
        outbounds: allTags,
        url: "https://www.gstatic.com/generate_204",
        interval: "5m",
        tolerance: 50
      });
    }

    sourceNodeTags.set(src.id, { autoTag, nodes: nodesMap, subTagsByServer, allTags });
  }

  // 2. Compile each VPN Slot as a two-layer DAG of selectors:
  //    own-<slotId>  -> selects this slot's own active server (node-* / auto-*)
  //    slot-<slotId> -> selects [own-<slotId>, ...otherActiveSlotOwnTags, "direct"] for zero-reload fallback!
  const pendingSlots = [];
  const activeOwnEntries = [];
  for (const slot of config.slots || []) {
    const slotTag = getSlotTag(slot.id);
    const ownTag = getSlotOwnTag(slot.id);
    const srcInfo = sourceNodeTags.get(slot.sourceId);
    const hasServers = Boolean(srcInfo && srcInfo.allTags.length > 0);

    if (!hasServers) {
      pushUnique({
        type: "selector",
        tag: slotTag,
        outbounds: ["direct"],
        default: "direct"
      });
      slotTagMap.set(slot.id, { tag: slotTag, ownTag: null, hasServers: false, defaultNodeTag: "direct", sourceId: slot.sourceId });
      continue;
    }

    const candidates = srcInfo.autoTag ? [srcInfo.autoTag, ...srcInfo.allTags] : [...srcInfo.allTags];
    let defaultNodeTag = candidates[0];
    if (slot.selectedServerId === "__auto__" && srcInfo.autoTag) {
      defaultNodeTag = srcInfo.autoTag;
    } else if (srcInfo.nodes.has(slot.selectedServerId)) {
      defaultNodeTag = srcInfo.nodes.get(slot.selectedServerId);
    } else {
      defaultNodeTag = srcInfo.allTags[0];
    }

    pushUnique({
      type: "selector",
      tag: ownTag,
      outbounds: candidates,
      default: defaultNodeTag
    });
    activeOwnEntries.push({ slotId: slot.id, ownTag });
    pendingSlots.push({ slot, slotTag, ownTag, defaultNodeTag });
  }

  for (const { slot, slotTag, ownTag, defaultNodeTag } of pendingSlots) {
    const outerCandidates = [ownTag];
    for (const other of activeOwnEntries) {
      if (other.slotId !== slot.id && !outerCandidates.includes(other.ownTag)) {
        outerCandidates.push(other.ownTag);
      }
    }
    outerCandidates.push("direct");

    pushUnique({
      type: "selector",
      tag: slotTag,
      outbounds: outerCandidates,
      default: ownTag
    });
    slotTagMap.set(slot.id, { tag: slotTag, ownTag, hasServers: true, defaultNodeTag, sourceId: slot.sourceId });
  }

  return { outbounds, sourceNodeTags, slotTagMap };
}

function targetToOutboundTag(target, slotTagMap) {
  if (target === "direct") return "direct";
  if (target === "block") return "block";
  if (typeof target === "string" && target.startsWith("slot:")) {
    const sid = target.slice(5);
    const info = slotTagMap.get(sid);
    if (info?.hasServers) return info.tag;
  }
  return "direct";
}

function buildAppMatcher(app) {
  if (!app?.processes?.length) return null;
  if (app.pathIncludes) {
    return {
      process_path_regex: app.processes.map(
        (exe) => `(?i)${escRegex(app.pathIncludes)}.*\\\\${escRegex(exe)}$`
      )
    };
  }
  return { process_name: app.processes };
}

/**
 * Builds the complete sing-box 1.14 configuration.
 * Modes:
 *  - "proxy": mixed-in (10800) + test-in (10801)
 *  - "tun":   mixed-in (10800) + test-in (10801) + tun-in (ProxyRouterTun)
 *  - "test":  lightweight test-only mode (test-in + clash_api only, no system proxy, no TUN)
 */
export function buildSingBoxConfig(config, mode = "proxy", bypassEnv = null, overrides = {}) {
  const isTun = mode === "tun";
  const isTestOnly = mode === "test";
  const testProxyPort = overrides.testProxyPort || config.testProxyPort || (config.routerPort + 1);
  const clashApiPort = overrides.clashApiPort || config.clashApiPort;

  const hostsFile = bypassEnv?.hostsFile ?? (existsSync(SYSTEM_HOSTS_FILE) ? SYSTEM_HOSTS_FILE : null);
  const hostsDomains = Array.isArray(bypassEnv?.hostsDomains)
    ? bypassEnv.hostsDomains
    : (hostsFile ? readSystemHostsDomains(hostsFile) : []);
  const wireGuardCidrs = Array.isArray(bypassEnv?.wireGuardCidrs)
    ? bypassEnv.wireGuardCidrs
    : [];
  const wireGuardDnsServers = Array.isArray(bypassEnv?.wireGuardDnsServers)
    ? bypassEnv.wireGuardDnsServers
    : [];
  const hasSystemHosts = Boolean(hostsFile && hostsDomains.length > 0);

  const { outbounds, sourceNodeTags, slotTagMap } = compileVpnOutbounds(config, {
    skipAutoUrltest: Boolean(overrides.skipAutoUrltest)
  });
  const presetsById = new Map((config.presets || []).map((p) => [p.id, p]));
  const slotsById = new Map((config.slots || []).map((s) => [s.id, s]));

  // Build loopback test-in HTTP proxy with per-slot & per-node auth_user so curl/TCP probes can test ANY config cleanly!
  const testUserTags = new Set(["direct"]);
  const testUsers = [{ username: "direct", password: "1" }];
  const addTestUser = (tag) => {
    if (!tag || testUserTags.has(tag)) return;
    testUserTags.add(tag);
    testUsers.push({ username: tag, password: "1" });
  };
  for (const slot of config.slots || []) {
    const info = slotTagMap.get(slot.id);
    if (info) addTestUser(info.tag);
  }
  for (const srcInfo of sourceNodeTags.values()) {
    for (const tag of srcInfo.allTags || []) {
      addTestUser(tag);
    }
  }

  const inbounds = [];
  const slotInbounds = [];
  const slotPortMap = new Map(); // slotId -> loopback mixed port
  const internalSlotPorts = overrides.internalSlotPorts instanceof Map
    ? overrides.internalSlotPorts
    : new Map(Object.entries(overrides.internalSlotPorts || {}));
  if (!isTestOnly) {
    inbounds.push({
      type: "mixed",
      tag: "mixed-in",
      listen: "127.0.0.1",
      listen_port: config.routerPort
    });
    const usedListenPorts = new Set([config.routerPort, testProxyPort, clashApiPort]);
    for (const slot of config.slots || []) {
      const configuredPort = Number(slot.localPort);
      const fallbackPort = Number(internalSlotPorts.get(slot.id));
      const lp = (Number.isInteger(configuredPort) && configuredPort >= 1024 && configuredPort <= 65535 && !usedListenPorts.has(configuredPort))
        ? configuredPort
        : ((Number.isInteger(fallbackPort) && fallbackPort >= 1024 && fallbackPort <= 65535 && !usedListenPorts.has(fallbackPort))
            ? fallbackPort
            : null);
      if (!lp) continue;
      usedListenPorts.add(lp);
      const inTag = `in-${getSlotTag(slot.id)}`;
      inbounds.push({
        type: "mixed",
        tag: inTag,
        listen: "127.0.0.1",
        listen_port: lp
      });
      slotInbounds.push({ slot, inTag, listenPort: lp });
      slotPortMap.set(slot.id, lp);
    }
  }
  inbounds.push({
    type: "mixed",
    tag: "test-in",
    listen: "127.0.0.1",
    listen_port: testProxyPort,
    users: testUsers
  });

  if (isTun) {
    const tunExcludes = [...new Set([...BASE_TUN_EXCLUDES, ...wireGuardCidrs])];
    inbounds.push({
      type: "tun",
      tag: "tun-in",
      interface_name: "ProxyRouterTun",
      address: ["172.19.0.1/30"],
      auto_route: true,
      strict_route: false,
      stack: "gvisor",
      route_exclude_address: tunExcludes
    });
  }

  // Build per-slot loopback entrypoints (via-slot-*) ONLY for active slots with per-slot rules
  // so app/default/global selectors can switch targets live via Clash API while preserving slot rules!
  const slotEntryTagMap = new Map(); // slotId -> via-slot-<id> | slot-<id>
  const routeEntryCandidates = ["direct"];
  const directSlotCandidates = ["direct"];
  const seenOutTags = new Set(outbounds.map((o) => o.tag));
  const pushRouteOutbound = (ob) => {
    if (!ob?.tag || seenOutTags.has(ob.tag)) return;
    seenOutTags.add(ob.tag);
    outbounds.push(ob);
  };

  if (!isTestOnly) {
    for (const slot of config.slots || []) {
      const info = slotTagMap.get(slot.id);
      if (!info?.hasServers) continue;
      if (!directSlotCandidates.includes(info.tag)) directSlotCandidates.push(info.tag);

      const hasRules = slotHasPerSlotRules(slot, presetsById);
      const lp = slotPortMap.get(slot.id);
      if (hasRules && lp) {
        const viaTag = getSlotViaTag(slot.id);
        pushRouteOutbound({
          type: "socks",
          tag: viaTag,
          server: "127.0.0.1",
          server_port: lp,
          version: "5"
        });
        slotEntryTagMap.set(slot.id, viaTag);
        if (!routeEntryCandidates.includes(viaTag)) routeEntryCandidates.push(viaTag);
      } else {
        slotEntryTagMap.set(slot.id, info.tag);
        if (!routeEntryCandidates.includes(info.tag)) routeEntryCandidates.push(info.tag);
      }
    }
  }

  const routeRules = [];

  // 1. Per-slot & per-node test proxy rules MUST precede `action: "sniff"` so sing-box
  //    routes and dials test-in SOCKS5/HTTP connections synchronously instead of replying
  //    early with REP=0x00 to wait for client sniff payload!
  for (const tag of testUserTags) {
    routeRules.push({ inbound: ["test-in"], auth_user: [tag], outbound: tag });
  }

  routeRules.push({ action: "sniff" });
  if (isTun) {
    routeRules.push({ protocol: "dns", action: "hijack-dns" });
  }

  // 2a. Always bypass private IPs, Windows hosts, and active WireGuard split routes
  routeRules.push({ ip_is_private: true, outbound: "direct" });
  if (hasSystemHosts) {
    routeRules.push({ domain: hostsDomains, action: "resolve", server: "system-hosts" });
    routeRules.push({ domain: hostsDomains, outbound: "direct" });
  }
  if (wireGuardCidrs.length > 0) {
    routeRules.push({ ip_cidr: wireGuardCidrs, outbound: "direct" });
  }

  // 2b. Dedicated per-slot local mixed ports (e.g. 127.0.0.1:10811 -> slot with its bypass/only rules!)
  //     MUST precede LOOP_GUARD_PROCESSES so internal `via-slot-*` loopback dials from sing-box.exe
  //     evaluate the slot's bypass/only/torrent rules instead of being short-circuited to direct!
  for (const { slot, inTag } of slotInbounds) {
    const info = slotTagMap.get(slot.id);
    const inMatcher = { inbound: [inTag] };
    if (!info?.hasServers) {
      routeRules.push({ ...inMatcher, outbound: "direct" });
      continue;
    }
    if (slot.routing?.bypassTorrents) {
      routeRules.push(...compileTorrentBypassRules(inMatcher));
    }
    if (slot.routing?.mode === "only") {
      const onlyCombined = resolveCombinedRuleList(slot.routing.onlyPresetIds, slot.routing.onlyList, presetsById);
      routeRules.push(...compileRuleListToSingBoxRules(onlyCombined, { outbound: info.tag }, inMatcher));
      routeRules.push({ ...inMatcher, outbound: "direct" });
    } else {
      const bypassCombined = resolveCombinedRuleList(slot.routing?.bypassPresetIds, slot.routing?.bypassList, presetsById);
      routeRules.push(...compileRuleListToSingBoxRules(bypassCombined, { outbound: "direct" }, inMatcher));
      routeRules.push({ ...inMatcher, outbound: info.tag });
    }
  }

  // 2c. Loop-guard processes for primary inbounds (mixed-in / tun-in)
  routeRules.push({ process_name: LOOP_GUARD_PROCESSES, outbound: "direct" });

  let finalOutbound = "direct";

  if (!isTestOnly) {
    const resolveCtx = { slotsById, slotTagMap, slotEntryTagMap };

    // 3. Global Direct presets (apply across both Split and Global modes!)
    for (const preset of config.presets || []) {
      if (!preset.globalDirect) continue;
      routeRules.push(...compileRuleListToSingBoxRules(preset, { outbound: "direct" }));
    }

    // 3b. GLOBAL MODE branch (live-switchable via Clash API `PATCH /configs { mode: "global" | "split" }`)
    const globalSlot = slotsById.get(config.globalSlotId) || (config.slots || [])[0] || null;
    const globalSlotInfo = globalSlot ? slotTagMap.get(globalSlot.id) : null;
    const globalTarget = globalSlot ? `slot:${globalSlot.id}` : "direct";
    pushRouteOutbound({
      type: "selector",
      tag: ROUTE_GLOBAL_TAG,
      outbounds: routeEntryCandidates,
      default: resolveLiveRouteCandidate(globalTarget, resolveCtx)
    });
    pushRouteOutbound({
      type: "selector",
      tag: ROUTE_GLOBAL_TOR_TAG,
      outbounds: routeEntryCandidates,
      default: resolveLiveRouteCandidate(globalTarget, { ...resolveCtx, isTorrentProcess: true })
    });
    routeRules.push({ clash_mode: "global", process_name: TORRENT_CLIENT_PROCESSES, outbound: ROUTE_GLOBAL_TOR_TAG });
    if (globalSlot && globalSlotInfo?.hasServers) {
      routeRules.push(...compileSlotProcessOnlyRules(globalSlot, globalSlotInfo.tag, presetsById, { clash_mode: "global" }));
    }
    routeRules.push({ clash_mode: "global", outbound: ROUTE_GLOBAL_TAG });

    // 4. SPLIT MODE branch (active whenever clash_mode !== "global"):
    // 4a. Per-slot "Force into this VPN from anywhere on PC" rules
    for (const slot of config.slots || []) {
      const info = slotTagMap.get(slot.id);
      if (!info?.hasServers) continue;
      const forceCombined = resolveCombinedRuleList(slot.routing?.forcePresetIds, slot.routing?.forceList, presetsById);
      const forceRules = compileRuleListToSingBoxRules(forceCombined, { outbound: info.tag });
      routeRules.push(...(slot.routing?.bypassTorrents ? guardRulesFromTorrents(forceRules) : forceRules));
    }

    // 4b. Per-App Canvas routes (pathIncludes apps first so PoE 2 matches before PoE 1!)
    //     Every non-block app & port route gets its own `selector` outbound so switching cables
    //     updates via Clash API with ZERO sing-box restart and selective per-app socket reset!
    const orderedApps = [...(config.apps || [])].sort(
      (a, b) => Number(Boolean(b.pathIncludes)) - Number(Boolean(a.pathIncludes))
    );

    for (const app of orderedApps) {
      const matcher = buildAppMatcher(app);
      if (!matcher) continue;

      const appProcs = (app.processes || []).map((p) => String(p || "").trim()).filter(Boolean);
      const torrentProcs = appProcs.filter((p) => TORRENT_CLIENT_PROCESSES_LOWER.has(p.toLowerCase()));
      const isAllTorrent = appProcs.length > 0 && torrentProcs.length === appProcs.length;
      const hasMixedTorrent = torrentProcs.length > 0 && torrentProcs.length < appProcs.length;

      // Explicit per-port sub-routes on the app card (e.g. quick "+ Порт" from inspector)
      for (const pr of app.portRoutes || []) {
        if (pr.target === "block") {
          routeRules.push({ ...matcher, port: [pr.port], action: "reject" });
          continue;
        }
        const prTag = getAppPortRouteTag(app.id, pr.port);
        if (!isAllTorrent) {
          const prTorTag = getAppPortTorrentRouteTag(app.id, pr.port);
          pushRouteOutbound({
            type: "selector",
            tag: prTorTag,
            outbounds: directSlotCandidates,
            default: resolveLiveRouteCandidate(pr.target, { ...resolveCtx, isTorrentProcess: true, directSlotTagOnly: true })
          });
          if (hasMixedTorrent) {
            routeRules.push({ ...matcher, process_name: torrentProcs, port: [pr.port], outbound: prTorTag });
          }
          routeRules.push({ ...matcher, port: [pr.port], protocol: ["bittorrent"], outbound: prTorTag });
        }
        pushRouteOutbound({
          type: "selector",
          tag: prTag,
          outbounds: directSlotCandidates,
          default: resolveLiveRouteCandidate(pr.target, { ...resolveCtx, isTorrentProcess: isAllTorrent, directSlotTagOnly: true })
        });
        routeRules.push({ ...matcher, port: [pr.port], outbound: prTag });
      }

      if (app.target === "block") {
        routeRules.push({ ...matcher, action: "reject" });
        continue;
      }

      const appTag = getAppRouteTag(app.id);
      if (hasMixedTorrent) {
        const appTorTag = getAppTorrentRouteTag(app.id);
        pushRouteOutbound({
          type: "selector",
          tag: appTorTag,
          outbounds: routeEntryCandidates,
          default: resolveLiveRouteCandidate(app.target, { ...resolveCtx, isTorrentProcess: true })
        });
        routeRules.push({ ...matcher, process_name: torrentProcs, outbound: appTorTag });
      }

      pushRouteOutbound({
        type: "selector",
        tag: appTag,
        outbounds: routeEntryCandidates,
        default: resolveLiveRouteCandidate(app.target, { ...resolveCtx, isTorrentProcess: isAllTorrent })
      });
      routeRules.push({ ...matcher, outbound: appTag });
    }

    // 4c. Default target ("Остальной трафик") — live-switchable selector
    const defTarget = config.defaultTarget || "direct";
    const defSlot = String(defTarget).startsWith("slot:") ? slotsById.get(defTarget.slice(5)) : null;
    const defSlotInfo = defSlot ? slotTagMap.get(defSlot.id) : null;
    pushRouteOutbound({
      type: "selector",
      tag: ROUTE_DEFAULT_TOR_TAG,
      outbounds: routeEntryCandidates,
      default: resolveLiveRouteCandidate(defTarget, { ...resolveCtx, isTorrentProcess: true })
    });
    pushRouteOutbound({
      type: "selector",
      tag: ROUTE_DEFAULT_TAG,
      outbounds: routeEntryCandidates,
      default: resolveLiveRouteCandidate(defTarget, resolveCtx)
    });
    routeRules.push({ process_name: TORRENT_CLIENT_PROCESSES, outbound: ROUTE_DEFAULT_TOR_TAG });
    if (defSlot && defSlotInfo?.hasServers) {
      routeRules.push(...compileSlotProcessOnlyRules(defSlot, defSlotInfo.tag, presetsById));
    }
    finalOutbound = ROUTE_DEFAULT_TAG;
  }

  const dnsServers = [];
  const dnsRules = [];
  if (hasSystemHosts) {
    dnsServers.push({ tag: "system-hosts", type: "hosts", path: [hostsFile] });
    dnsRules.push({ domain: hostsDomains, server: "system-hosts" });
  }
  // In Proxy mode, if an active WireGuard tunnel specifies a DNS server (e.g. local dnscrypt-proxy
  // split-DNS for private/corporate domains), query it directly because sing-box's type:"local" on
  // Windows only queries the default Ethernet interface DNS and misses WireGuard split-DNS!
  // Otherwise use OS system DNS (type: "local") in Proxy mode and explicit UDP in TUN mode.
  const localDnsServer = isTun
    ? { tag: "local-dns", type: "udp", server: "77.88.8.8" }
    : (wireGuardDnsServers.length > 0
        ? { tag: "local-dns", type: "udp", server: wireGuardDnsServers[0] }
        : { tag: "local-dns", type: "local" });
  dnsServers.push(
    localDnsServer,
    { tag: "google-dns", type: "udp", server: "8.8.8.8" }
  );

  return {
    log: { level: "warn", timestamp: true },
    dns: {
      servers: dnsServers,
      ...(dnsRules.length ? { rules: dnsRules } : {}),
      final: "local-dns"
    },
    inbounds,
    outbounds,
    route: {
      auto_detect_interface: isTun,
      default_domain_resolver: "local-dns",
      rules: routeRules,
      final: finalOutbound
    },
    experimental: {
      clash_api: {
        external_controller: `127.0.0.1:${clashApiPort}`,
        ...(!isTestOnly ? { default_mode: config.routingMode === "global" ? "global" : "split" } : {})
      }
    }
  };
}

function ipv4ToInt(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function ipv6ToBigInt(ip) {
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  let val = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    val = (val << 16n) | BigInt(parseInt(g, 16));
  }
  return val;
}

function matchIpCidr(ip, cidr) {
  const item = String(cidr || "").trim().replace(/,$/, "");
  if (!item || item.startsWith("#")) return false;
  if (net.isIPv4(ip)) {
    const [base, prefixStr] = item.split("/");
    if (!net.isIPv4(base)) return false;
    const prefix = prefixStr !== undefined ? Number(prefixStr) : 32;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
    const a = ipv4ToInt(ip);
    const b = ipv4ToInt(base);
    if (a === null || b === null) return false;
    const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
    return (a & mask) === (b & mask);
  }
  if (net.isIPv6(ip)) {
    const [base, prefixStr] = item.split("/");
    if (!net.isIPv6(base)) return false;
    const prefix = prefixStr !== undefined ? Number(prefixStr) : 128;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return false;
    const a = ipv6ToBigInt(ip);
    const b = ipv6ToBigInt(base);
    if (a === null || b === null) return false;
    if (prefix === 0) return true;
    const shift = BigInt(128 - prefix);
    return (a >> shift) === (b >> shift);
  }
  return false;
}

function parseProbeInput({ address = "", processName = "", port = null, protocol = "", network = "" } = {}) {
  const rawAddr = String(address || "").trim();
  let host = "";
  let parsedPort = null;

  if (rawAddr) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawAddr)) {
      try {
        const u = new URL(rawAddr);
        host = u.hostname.replace(/^\[|\]$/g, "");
        parsedPort = u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : u.protocol === "http:" ? 80 : null);
      } catch {
        host = rawAddr;
      }
    } else if (/^:?\d{1,5}$/.test(rawAddr)) {
      parsedPort = Number(rawAddr.replace(/^:/, ""));
    } else if (rawAddr.startsWith("[")) {
      const m = rawAddr.match(/^\[([^\]]+)\](?::(\d{1,5}))?$/);
      if (m) {
        host = m[1];
        if (m[2]) parsedPort = Number(m[2]);
      } else {
        host = rawAddr;
      }
    } else {
      const cleanNoPath = rawAddr.split("/")[0];
      const colonCount = (cleanNoPath.match(/:/g) || []).length;
      if (colonCount === 1) {
        const idx = cleanNoPath.lastIndexOf(":");
        const p = Number(cleanNoPath.slice(idx + 1));
        if (Number.isInteger(p) && p >= 1 && p <= 65535) {
          host = cleanNoPath.slice(0, idx);
          parsedPort = p;
        } else {
          host = cleanNoPath;
        }
      } else {
        host = cleanNoPath;
      }
    }
  }

  host = host.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  const isIp = net.isIP(host) !== 0;
  const finalPort = Number.isInteger(Number(port)) && Number(port) >= 1 && Number(port) <= 65535
    ? Number(port)
    : parsedPort;

  const rawProc = String(processName || "").trim();
  const procPathLower = rawProc.toLowerCase();
  const procBase = rawProc ? rawProc.split(/[\\/]/).pop().toLowerCase() : "";

  return {
    host,
    isIp,
    port: finalPort,
    protocol: String(protocol || "").trim().toLowerCase(),
    network: String(network || "").trim().toLowerCase(),
    rawProc,
    procPathLower,
    procBase
  };
}

function matchDomainList(host, domains) {
  if (!host || net.isIP(host) !== 0) return null;
  for (const raw of domains || []) {
    const item = String(raw || "").trim().replace(/,$/, "");
    if (!item || item.startsWith("#")) continue;
    if (/^domain:/i.test(item)) {
      const v = item.slice(7).trim().toLowerCase().replace(/^\.+|\.+$/g, "");
      if (v && (host === v || host.endsWith(`.${v}`))) return item;
    } else if (/^full:/i.test(item)) {
      const v = item.slice(5).trim().toLowerCase();
      if (v && host === v) return item;
    } else if (/^keyword:/i.test(item)) {
      const v = item.slice(8).trim().toLowerCase();
      if (v && host.includes(v)) return item;
    } else if (/^regexp:/i.test(item)) {
      const pat = item.slice(7).trim();
      if (pat) {
        try {
          if (new RegExp(pat, "i").test(host)) return item;
        } catch { /* ignore invalid regex */ }
      }
    } else {
      const v = item.toLowerCase().replace(/^\*?\./, "").replace(/^\.+|\.+$/g, "");
      if (v && (host === v || host.endsWith(`.${v}`))) return item;
    }
  }
  return null;
}

function matchIpList(host, ips) {
  if (!host || net.isIP(host) === 0) return null;
  for (const raw of ips || []) {
    if (matchIpCidr(host, raw)) return String(raw).trim();
  }
  return null;
}

function matchProcessList(probe, processes) {
  if (!probe.procBase && !probe.procPathLower) return null;
  for (const raw of processes || []) {
    const item = String(raw || "").trim().replace(/,$/, "");
    if (!item || item.startsWith("#")) continue;
    if (/^path:/i.test(item)) {
      const v = item.slice(5).trim().toLowerCase();
      if (v && probe.procPathLower.includes(v)) return item;
    } else {
      const lower = item.toLowerCase();
      if (probe.procBase === lower || (!probe.procBase.endsWith(".exe") && `${probe.procBase}.exe` === lower)) {
        return item;
      }
    }
  }
  return null;
}

function matchPortList(probePort, ports) {
  if (!ports || ports.length === 0) return { required: false, hit: null };
  if (probePort == null) return { required: true, hit: null };
  for (const raw of ports) {
    const item = String(raw || "").trim().replace(/^port:/i, "");
    if (!item) continue;
    const rangeMatch = item.match(/^(\d{1,5})\s*[-:]\s*(\d{1,5})$/);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      if (probePort >= a && probePort <= b) return { required: true, hit: `port:${item}` };
    } else if (Number(item) === probePort) {
      return { required: true, hit: `port:${item}` };
    }
  }
  return { required: true, hit: null };
}

function matchRuleListAgainstProbe(ruleList, probe, { skipProcess = false } = {}) {
  if (!ruleList) return null;
  const portCheck = matchPortList(probe.port, ruleList.ports);
  if (portCheck.required && !portCheck.hit) return null;

  const hasProtoConstraint = Array.isArray(ruleList.protocols) && ruleList.protocols.length > 0;
  if (hasProtoConstraint && (!probe.protocol || !ruleList.protocols.includes(probe.protocol))) return null;

  const hasNetConstraint = ruleList.network === "tcp" || ruleList.network === "udp";
  if (hasNetConstraint && probe.network !== ruleList.network) return null;

  const hasDomain = (ruleList.domains || []).length > 0;
  const hasIp = (ruleList.ips || []).length > 0;
  const hasAnyProc = (ruleList.processes || []).length > 0;

  const suffix = portCheck.hit ? ` (${portCheck.hit})` : "";
  if (hasDomain || hasIp || hasAnyProc) {
    const dHit = matchDomainList(probe.host, ruleList.domains);
    if (dHit) return `${dHit}${suffix}`;
    const iHit = matchIpList(probe.host, ruleList.ips);
    if (iHit) return `${iHit}${suffix}`;
    if (!skipProcess) {
      const pHit = matchProcessList(probe, ruleList.processes);
      if (pHit) return `${pHit}${suffix}`;
    }
    return null;
  }

  if (portCheck.hit) return portCheck.hit;
  if (hasProtoConstraint) return `protocol:${probe.protocol}`;
  if (hasNetConstraint) return `network:${probe.network}`;
  return null;
}

function matchCombinedAgainstProbe(presetIds, inlineList, presetsById, probe, opts = {}) {
  const combined = resolveCombinedRuleList(presetIds, inlineList, presetsById);
  const combinedHit = matchRuleListAgainstProbe(combined, probe, opts);
  if (!combinedHit) return null;

  for (const pid of presetIds || []) {
    const p = presetsById.get(pid);
    if (!p) continue;
    const hit = matchRuleListAgainstProbe(p, probe, opts);
    if (hit) return { matchedRule: hit, sourceName: `набор «${p.name}»` };
  }
  const inlineHit = matchRuleListAgainstProbe(inlineList, probe, opts);
  if (inlineHit) return { matchedRule: inlineHit, sourceName: "свой список" };
  return { matchedRule: combinedHit, sourceName: "комбинированное правило" };
}

function matchAppAgainstProbe(app, probe) {
  if (!probe.procBase && !probe.procPathLower) return false;
  const procs = (app.processes || []).map((p) => String(p).toLowerCase());
  const procHit = procs.some((p) => probe.procBase === p || (!probe.procBase.endsWith(".exe") && `${probe.procBase}.exe` === p));
  if (!procHit) return false;
  if (app.pathIncludes && !probe.procPathLower.includes(app.pathIncludes.toLowerCase())) return false;
  if (app.pathExcludes && probe.procPathLower.includes(app.pathExcludes.toLowerCase())) return false;
  return true;
}

/**
 * Evaluates the exact v2 routing precedence for a given destination address and/or processName:
 *   loop-guard/private IP -> globalDirect presets -> global mode (globalSlot bypass/only)
 *   -> split mode (slot force* -> per-app portRoutes & slot.routing bypass/only -> defaultTarget)
 */
export function evaluateProbe(config, { address = "", processName = "", port = null, protocol = "", network = "" } = {}) {
  const probe = parseProbeInput({ address, processName, port, protocol, network });
  const presetsById = new Map((config.presets || []).map((p) => [p.id, p]));
  const slotsById = new Map((config.slots || []).map((s) => [s.id, s]));
  const sourcesById = new Map((config.sources || []).map((s) => [s.id, s]));

  const slotHasServers = (slot) => {
    if (!slot) return false;
    const src = sourcesById.get(slot.sourceId);
    return Boolean((src?.servers || []).some((s) => !s.disabled));
  };

  const formatResult = (target, reason, matchedRule = null) => {
    let targetLabel = "Напрямую";
    if (target === "block") targetLabel = "Блокировать";
    else if (typeof target === "string" && target.startsWith("slot:")) {
      const sl = slotsById.get(target.slice(5));
      targetLabel = sl ? sl.name : target;
    }
    return { target, targetLabel, reason, matchedRule };
  };

  // 0. Loop-guard processes & private IPs
  if (probe.procBase && LOOP_GUARD_PROCESSES.some((p) => p.toLowerCase() === probe.procBase)) {
    return formatResult("direct", "Системный процесс (защита от петли)", probe.procBase);
  }
  if (probe.isIp && net.isIPv4(probe.host) && isPrivateOrSpecialCidr(probe.host)) {
    return formatResult("direct", "Приватный / локальный IP (всегда напрямую)", probe.host);
  }

  // 1. Global Direct presets (apply in both Split and Global modes)
  for (const preset of config.presets || []) {
    if (!preset.globalDirect) continue;
    const hit = matchRuleListAgainstProbe(preset, probe);
    if (hit) {
      return formatResult("direct", `Глобальный набор «${preset.name}» (Напрямую)`, hit);
    }
  }

  // 2. Global routing mode
  if (config.routingMode === "global") {
    const globalSlot = slotsById.get(config.globalSlotId) || (config.slots || [])[0];
    if (!globalSlot || !slotHasServers(globalSlot)) {
      return formatResult("direct", "Глобальный режим: нет активного VPN-слота с серверами", null);
    }
    if (globalSlot.routing?.bypassTorrents) {
      const torHit = matchTorrentBypassAgainstProbe(probe);
      if (torHit) {
        return formatResult("direct", `Обход торрентов глобального слота «${globalSlot.name}» (P2P → Напрямую)`, torHit);
      }
    }
    const target = `slot:${globalSlot.id}`;
    if (globalSlot.routing?.mode === "only") {
      const m = matchCombinedAgainstProbe(globalSlot.routing.onlyPresetIds, globalSlot.routing.onlyList, presetsById, probe);
      if (m) {
        return formatResult(target, `Глобальный слот «${globalSlot.name}» (только выбранные: ${m.sourceName})`, m.matchedRule);
      }
      return formatResult("direct", `Глобальный слот «${globalSlot.name}» в режиме «Только выбранные» — нет совпадения`, null);
    }
    const m = matchCombinedAgainstProbe(globalSlot.routing?.bypassPresetIds, globalSlot.routing?.bypassList, presetsById, probe);
    if (m) {
      return formatResult("direct", `Исключение глобального слота «${globalSlot.name}» (${m.sourceName})`, m.matchedRule);
    }
    return formatResult(target, `Глобальный режим -> слот «${globalSlot.name}»`, null);
  }

  // 3. Split mode — 3a: Per-slot "Force into this VPN from anywhere on PC" rules
  const torrentHit = matchTorrentBypassAgainstProbe(probe);
  for (const slot of config.slots || []) {
    if (!slotHasServers(slot)) continue;
    if (slot.routing?.bypassTorrents && torrentHit) continue;
    const m = matchCombinedAgainstProbe(slot.routing?.forcePresetIds, slot.routing?.forceList, presetsById, probe);
    if (m) {
      return formatResult(`slot:${slot.id}`, `Принудительно в слот «${slot.name}» (${m.sourceName})`, m.matchedRule);
    }
  }

  // 3b: Per-App Canvas routes (pathIncludes apps first, matching buildSingBoxConfig)
  const orderedApps = [...(config.apps || [])].sort(
    (a, b) => Number(Boolean(b.pathIncludes)) - Number(Boolean(a.pathIncludes))
  );
  for (const app of orderedApps) {
    if (!matchAppAgainstProbe(app, probe)) continue;

    // App per-port overrides
    if (probe.port != null) {
      const pr = (app.portRoutes || []).find((x) => Number(x.port) === probe.port);
      if (pr) {
        const prSlot = typeof pr.target === "string" && pr.target.startsWith("slot:")
          ? slotsById.get(pr.target.slice(5))
          : null;
        if (prSlot?.routing?.bypassTorrents && torrentHit) {
          return formatResult("direct", `Обход торрентов слота «${prSlot.name}» (P2P → Напрямую)`, torrentHit);
        }
        const effTarget = pr.target === "block"
          ? "block"
          : (typeof pr.target === "string" && pr.target.startsWith("slot:") && slotHasServers(prSlot))
            ? pr.target
            : "direct";
        return formatResult(effTarget, `Приложение «${app.name}» — правило порта ${pr.port} (${pr.label || `Порт ${pr.port}`})`, `port:${pr.port}`);
      }
    }

    if (app.target === "block") {
      return formatResult("block", `Приложение «${app.name}» -> Блокировка`, probe.procBase);
    }
    if (app.target === "direct" || !String(app.target || "").startsWith("slot:")) {
      return formatResult("direct", `Приложение «${app.name}» -> Напрямую`, probe.procBase);
    }

    const slotId = app.target.slice(5);
    const slot = slotsById.get(slotId);
    if (!slot || !slotHasServers(slot)) {
      return formatResult("direct", `Приложение «${app.name}» -> слот недоступен (откат на Напрямую)`, probe.procBase);
    }

    if (slot.routing?.bypassTorrents && torrentHit) {
      return formatResult("direct", `Обход торрентов слота «${slot.name}» (P2P → Напрямую)`, torrentHit);
    }

    if (slot.routing?.mode === "only") {
      const m = matchCombinedAgainstProbe(slot.routing.onlyPresetIds, slot.routing.onlyList, presetsById, probe, { skipProcess: true });
      if (m) {
        return formatResult(app.target, `Приложение «${app.name}» -> слот «${slot.name}» (только выбранные: ${m.sourceName})`, m.matchedRule);
      }
      return formatResult("direct", `Приложение «${app.name}» -> слот «${slot.name}» в режиме «Только выбранные» — остальное напрямую`, probe.procBase);
    }

    const m = matchCombinedAgainstProbe(slot.routing?.bypassPresetIds, slot.routing?.bypassList, presetsById, probe, { skipProcess: true });
    if (m) {
      return formatResult("direct", `Приложение «${app.name}» — исключение слота «${slot.name}» (${m.sourceName})`, m.matchedRule);
    }
    return formatResult(app.target, `Приложение «${app.name}» -> слот «${slot.name}»`, probe.procBase);
  }

  // 3c: Default target ("Остальной трафик")
  if (String(config.defaultTarget || "").startsWith("slot:")) {
    const defSlotId = config.defaultTarget.slice(5);
    const defSlot = slotsById.get(defSlotId);
    if (defSlot && slotHasServers(defSlot)) {
      if (defSlot.routing?.bypassTorrents && torrentHit) {
        return formatResult("direct", `Обход торрентов слота «${defSlot.name}» (P2P → Напрямую)`, torrentHit);
      }
      if (defSlot.routing?.mode === "only") {
        const m = matchCombinedAgainstProbe(defSlot.routing.onlyPresetIds, defSlot.routing.onlyList, presetsById, probe);
        if (m) {
          return formatResult(config.defaultTarget, `Остальной трафик -> слот «${defSlot.name}» (только выбранные: ${m.sourceName})`, m.matchedRule);
        }
        return formatResult("direct", `Остальной трафик -> слот «${defSlot.name}» (только выбранные) — нет совпадения`, null);
      }
      const m = matchCombinedAgainstProbe(defSlot.routing?.bypassPresetIds, defSlot.routing?.bypassList, presetsById, probe);
      if (m) {
        return formatResult("direct", `Исключение слота по умолчанию «${defSlot.name}» (${m.sourceName})`, m.matchedRule);
      }
      return formatResult(config.defaultTarget, `Остальной трафик -> слот «${defSlot.name}»`, null);
    }
  }

  return formatResult("direct", "Остальной трафик -> Напрямую", null);
}

export async function validateSingBoxConfig(config, mode = "proxy") {
  if (!existsSync(config.singBoxPath)) {
    return { ok: false, error: `Не найден sing-box.exe по пути: ${config.singBoxPath}` };
  }
  const bypassEnv = await detectSystemBypassEnv();
  const internalSlotPorts = new Map();
  if (mode !== "test") {
    const presetsById = new Map((config.presets || []).map((p) => [p.id, p]));
    const testProxyPort = config.testProxyPort || (config.routerPort + 1);
    const usedPorts = new Set([config.routerPort, testProxyPort, config.clashApiPort]);
    for (const slot of config.slots || []) {
      const lp = Number(slot.localPort);
      if (Number.isInteger(lp) && lp >= 1024 && lp <= 65535 && !usedPorts.has(lp)) {
        usedPorts.add(lp);
      }
    }
    for (const slot of config.slots || []) {
      const lp = Number(slot.localPort);
      const hasExplicitPort = Number.isInteger(lp) && lp >= 1024 && lp <= 65535 && usedPorts.has(lp);
      if (hasExplicitPort || !slotHasPerSlotRules(slot, presetsById)) continue;
      for (let attempt = 0; attempt < 8; attempt++) {
        const freePort = await getFreeTcpPort();
        if (freePort && !usedPorts.has(freePort)) {
          usedPorts.add(freePort);
          internalSlotPorts.set(slot.id, freePort);
          break;
        }
      }
    }
  }
  const sbConfig = buildSingBoxConfig(config, mode, bypassEnv, { internalSlotPorts });
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(GENERATED_CONFIG_FILE, JSON.stringify(sbConfig, null, 2) + "\n", "utf8");
  try {
    await execFileAsync(config.singBoxPath, ["check", "-c", GENERATED_CONFIG_FILE], { timeout: 8000 });
    return { ok: true, configPath: GENERATED_CONFIG_FILE, sbConfig, bypassEnv, internalSlotPorts };
  } catch (err) {
    const rawMsg = (err.stderr || err.stdout || err.message || "sing-box check failed").trim();
    const lines = rawMsg.split(/\r?\n/).map(cleanSingBoxLogLine).filter(Boolean);
    const keyLine = [...lines].reverse().find((l) => /^(?:FATAL|ERROR)\b/i.test(l)) || lines[lines.length - 1] || rawMsg;
    return { ok: false, error: extractConciseErrorBody(keyLine) || "Ошибка проверки конфига sing-box" };
  }
}

function stableStructuralSignature(config) {
  return {
    singBoxPath: config.singBoxPath || "",
    routerPort: Number(config.routerPort) || 0,
    testProxyPort: Number(config.testProxyPort) || 0,
    clashApiPort: Number(config.clashApiPort) || 0,
    sources: (config.sources || []).map((s) => ({
      id: s.id,
      servers: (s.servers || []).map((srv) => ({
        id: srv.id,
        disabled: Boolean(srv.disabled),
        outbounds: srv.outbounds || []
      }))
    })),
    presets: (config.presets || []).map((p) => ({
      id: p.id,
      globalDirect: Boolean(p.globalDirect),
      domains: p.domains || [],
      ips: p.ips || [],
      processes: p.processes || [],
      ports: p.ports || [],
      protocols: p.protocols || [],
      network: p.network || ""
    })),
    slots: (config.slots || []).map((sl) => ({
      id: sl.id,
      sourceId: sl.sourceId,
      localPort: sl.localPort ?? null,
      routing: sl.routing || null
    })),
    apps: (config.apps || []).map((a) => ({
      id: a.id,
      processes: a.processes || [],
      pathIncludes: a.pathIncludes || "",
      pathExcludes: a.pathExcludes || "",
      isBlocked: a.target === "block",
      portRoutes: (a.portRoutes || []).map((pr) => ({
        port: Number(pr.port),
        isBlocked: pr.target === "block"
      }))
    }))
  };
}

/**
 * Classifies a config transition into:
 *  - "none":   no sing-box routing impact (e.g. autostart, names, colors, fallback metadata)
 *  - "live":   can be applied instantaneously via Clash API selectors / clash_mode without restarting sing-box
 *  - "reload": structural change requiring sing-box restart (new/removed apps/slots, rules/presets/sources, block toggle)
 */
export function classifyConfigDiff(prevConfig, nextConfig) {
  if (!prevConfig || !nextConfig) {
    return { kind: "reload", liveOps: null };
  }
  const prevSig = JSON.stringify(stableStructuralSignature(prevConfig));
  const nextSig = JSON.stringify(stableStructuralSignature(nextConfig));
  if (prevSig !== nextSig) {
    return { kind: "reload", liveOps: null };
  }

  const prevRoutingMode = prevConfig.routingMode === "global" ? "global" : "split";
  const nextRoutingMode = nextConfig.routingMode === "global" ? "global" : "split";
  const routingModeChanged = prevRoutingMode !== nextRoutingMode;

  const prevGlobalSlotId = prevConfig.globalSlotId || (prevConfig.slots || [])[0]?.id || "";
  const nextGlobalSlotId = nextConfig.globalSlotId || (nextConfig.slots || [])[0]?.id || "";
  const globalSlotChanged = prevGlobalSlotId !== nextGlobalSlotId;

  const prevDefaultTarget = prevConfig.defaultTarget || "direct";
  const nextDefaultTarget = nextConfig.defaultTarget || "direct";
  const defaultTargetChanged = prevDefaultTarget !== nextDefaultTarget;

  // Process-based per-slot bypass/only rules are compiled on Hop 1 for globalSlot & defaultTarget;
  // switching those targets to/from a slot with process rules requires a structural reload.
  if (globalSlotChanged || defaultTargetChanged) {
    const presetsById = new Map((nextConfig.presets || []).map((p) => [p.id, p]));
    const slotsById = new Map((nextConfig.slots || []).map((s) => [s.id, s]));
    if (globalSlotChanged) {
      if (
        slotHasActiveProcessRules(slotsById.get(prevGlobalSlotId), presetsById) ||
        slotHasActiveProcessRules(slotsById.get(nextGlobalSlotId), presetsById)
      ) {
        return { kind: "reload", liveOps: null };
      }
    }
    if (defaultTargetChanged) {
      const prevDefSlot = String(prevDefaultTarget).startsWith("slot:") ? slotsById.get(prevDefaultTarget.slice(5)) : null;
      const nextDefSlot = String(nextDefaultTarget).startsWith("slot:") ? slotsById.get(nextDefaultTarget.slice(5)) : null;
      if (
        slotHasActiveProcessRules(prevDefSlot, presetsById) ||
        slotHasActiveProcessRules(nextDefSlot, presetsById)
      ) {
        return { kind: "reload", liveOps: null };
      }
    }
  }

  const prevAppsById = new Map((prevConfig.apps || []).map((a) => [a.id, a]));
  const changedApps = [];
  const changedPortRoutes = [];
  for (const nextApp of nextConfig.apps || []) {
    const prevApp = prevAppsById.get(nextApp.id);
    if (!prevApp) return { kind: "reload", liveOps: null };
    if (prevApp.target !== nextApp.target) {
      changedApps.push({ app: nextApp, prevTarget: prevApp.target, nextTarget: nextApp.target });
    }
    const prevPorts = new Map((prevApp.portRoutes || []).map((pr) => [Number(pr.port), pr]));
    for (const nextPr of nextApp.portRoutes || []) {
      const prevPr = prevPorts.get(Number(nextPr.port));
      if (!prevPr) return { kind: "reload", liveOps: null };
      if (prevPr.target !== nextPr.target) {
        changedPortRoutes.push({
          app: nextApp,
          port: Number(nextPr.port),
          prevTarget: prevPr.target,
          nextTarget: nextPr.target
        });
      }
    }
  }

  const prevSlotsById = new Map((prevConfig.slots || []).map((s) => [s.id, s]));
  const changedSlotServers = [];
  for (const nextSlot of nextConfig.slots || []) {
    const prevSlot = prevSlotsById.get(nextSlot.id);
    if (!prevSlot) return { kind: "reload", liveOps: null };
    if (prevSlot.selectedServerId !== nextSlot.selectedServerId) {
      changedSlotServers.push({
        slotId: nextSlot.id,
        prevServerId: prevSlot.selectedServerId,
        nextServerId: nextSlot.selectedServerId
      });
    }
  }

  const hasLiveChanges =
    routingModeChanged ||
    globalSlotChanged ||
    defaultTargetChanged ||
    changedApps.length > 0 ||
    changedPortRoutes.length > 0 ||
    changedSlotServers.length > 0;

  if (!hasLiveChanges) {
    return { kind: "none", liveOps: null };
  }

  return {
    kind: "live",
    liveOps: {
      routingModeChanged,
      prevRoutingMode,
      nextRoutingMode,
      globalSlotChanged,
      prevGlobalSlotId,
      nextGlobalSlotId,
      defaultTargetChanged,
      prevDefaultTarget,
      nextDefaultTarget,
      changedApps,
      changedPortRoutes,
      changedSlotServers
    }
  };
}

function isOurProxyServer(server, routerPort = 10800) {
  const s = String(server || "").trim().toLowerCase();
  if (!s || !routerPort) return false;
  const p = String(routerPort);
  return (
    s === `127.0.0.1:${p}` ||
    s === `localhost:${p}` ||
    s === `http://127.0.0.1:${p}` ||
    s === `http://localhost:${p}` ||
    s.includes(`127.0.0.1:${p}`) ||
    s.includes(`localhost:${p}`)
  );
}

function isLoopbackProxyAlive(server) {
  const s = String(server || "").trim();
  const m = s.match(/(?:^|[=;\/])(127\.0\.0\.1|localhost):(\d{1,5})(?:$|[;\/\s])/i);
  if (!m) return Promise.resolve(true); // Non-loopback corporate proxy — trust saved setting
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false);
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: "127.0.0.1", port });
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(250, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

async function readWindowsSystemProxy() {
  const { stdout } = await execFileAsync("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
    "$r = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'; [PSCustomObject]@{ enabled=($r.ProxyEnable -eq 1); server=[string]$r.ProxyServer } | ConvertTo-Json -Compress"
  ], { timeout: 5000 });
  return JSON.parse(stdout.trim());
}

const DISABLE_SYSTEM_PROXY = process.env.KORD_DISABLE_SYSTEM_PROXY === "1";

async function setWindowsSystemProxy(enabled, server) {
  if (DISABLE_SYSTEM_PROXY) return;
  const safeServer = String(server || "").replace(/'/g, "");
  const regCmd = enabled
    ? `Set-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -Name ProxyEnable -Value 1; Set-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -Name ProxyServer -Value '${safeServer}'`
    : `Set-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -Name ProxyEnable -Value 0`;
  // Notify WinINet (Chrome, Edge, Electron, Windows apps) immediately so proxy changes apply without delay
  const notifyCmd = [
    "$sig = '[DllImport(\"wininet.dll\", SetLastError=true)] public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);'",
    "$wininet = Add-Type -MemberDefinition $sig -Name 'WinInetProxyNotify' -Namespace 'ProxyRouter' -PassThru",
    "[void]$wininet::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0)",
    "[void]$wininet::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)"
  ].join("; ");
  await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `${regCmd}; ${notifyCmd}`],
    { timeout: 6000, windowsHide: true }
  );
}

export class SingBoxController {
  constructor({ onChange } = {}) {
    this.child = null;
    this.mode = "monitor"; // "monitor" | "proxy" | "tun"
    this.lastError = null;
    this.logs = [];
    this.savedSystemProxy = null;
    this.activeConfig = null;
    this.onChange = typeof onChange === "function" ? onChange : null;
    this._opChain = Promise.resolve();
    this._wgRouteSig = "";
    this._wgNetIfSig = "";
    this._wgLastPsCheckAt = 0;
    this._wgPendingRetries = 0;
    this._wgWatchTimer = null;
    this._startupInFlight = false;
    this._wgCheckInFlight = false;
    this._engineStartedAt = 0;
    this._fallbackGen = 0;
    this._slotFallbackGen = new Map();
    this._slotFallbackLocks = new Map();
    this._fallbackStates = new Map();
    this._fallbackWatchTimer = null;
    this._fallbackEventSeq = 0;
    this._lastFallbackEvent = null;
    this._internalSlotPorts = new Map();
  }

  _bumpFallbackGen(slotId = null) {
    if (!slotId) {
      this._fallbackGen += 1;
    } else {
      this._slotFallbackGen.set(slotId, (this._slotFallbackGen.get(slotId) || 0) + 1);
    }
  }

  _getSlotFallbackGen(slotId) {
    return this._slotFallbackGen.get(slotId) || 0;
  }

  _withSlotFallbackLock(slotId, fn) {
    const prev = this._slotFallbackLocks.get(slotId) || Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.catch(() => {});
    this._slotFallbackLocks.set(slotId, settled);
    settled.finally(() => {
      if (this._slotFallbackLocks.get(slotId) === settled) {
        this._slotFallbackLocks.delete(slotId);
      }
    });
    return run;
  }

  _isFallbackCheckStillValid(slotId, globalGen, slotGen, startChild, requireEnabled = false) {
    if (!this.child || this.child !== startChild || this.mode === "monitor" || !this.activeConfig) {
      return false;
    }
    if (this._fallbackGen !== globalGen || this._getSlotFallbackGen(slotId) !== slotGen) {
      return false;
    }
    const slot = (this.activeConfig.slots || []).find((s) => s.id === slotId);
    if (!slot) return false;
    if (requireEnabled && !slot.fallback?.enabled) return false;
    return true;
  }

  _startWgWatcher({ initialNetIfSig = null } = {}) {
    this._stopWgWatcher();
    const curSig = getNetworkInterfacesSignature();
    this._wgNetIfSig = initialNetIfSig !== null ? initialNetIfSig : curSig;
    this._wgLastPsCheckAt = Date.now();
    this._wgPendingRetries = initialNetIfSig !== null && initialNetIfSig !== curSig ? 2 : 0;
    this._wgWatchTimer = setInterval(async () => {
      if (this._wgCheckInFlight || !this.child || this.mode === "monitor" || !this.activeConfig) return;
      const curIfSig = getNetworkInterfacesSignature();
      const ifChanged = curIfSig !== this._wgNetIfSig;
      const wgActive = Boolean(this._wgRouteSig && this._wgRouteSig !== "|");
      const now = Date.now();
      // Zero-spawn fast path: skip spawning PowerShell unless network adapters changed,
      // pending bring-up retries remain, or WireGuard is actively up and 5 min elapsed.
      if (!ifChanged && this._wgPendingRetries <= 0 && (!wgActive || now - this._wgLastPsCheckAt < 300_000)) {
        return;
      }
      this._wgCheckInFlight = true;
      try {
        const res = await detectWireGuardEnv();
        if (!res.ok) {
          // Transient PowerShell failure/timeout: keep previous _wgNetIfSig so next tick retries
          return;
        }
        this._wgNetIfSig = curIfSig;
        this._wgLastPsCheckAt = Date.now();
        const sig = `${[...res.cidrs].sort().join(",")}|${[...res.dnsServers].sort().join(",")}`;
        if (sig !== this._wgRouteSig) {
          this._wgPendingRetries = 0;
          this.appendLog(`WireGuard обновился (${res.cidrs.length} публ. CIDR, DNS: ${res.dnsServers.join(", ") || "нет"}) — синхронизирую...`);
          this._wgRouteSig = sig;
          await this.reloadIfActive(this.activeConfig);
        } else if (ifChanged && sig === "|") {
          // New adapter appeared before WireGuard installed routes/DNS — retry twice on next ticks
          this._wgPendingRetries = 2;
        } else if (this._wgPendingRetries > 0) {
          this._wgPendingRetries -= 1;
        }
      } catch { /* ignore transient poll errors */ } finally {
        this._wgCheckInFlight = false;
      }
    }, 10_000);
    this._wgWatchTimer.unref?.();
  }

  _stopWgWatcher() {
    if (this._wgWatchTimer) {
      clearInterval(this._wgWatchTimer);
      this._wgWatchTimer = null;
    }
  }

  _enqueue(fn) {
    const run = this._opChain.then(fn, fn);
    this._opChain = run.catch(() => {});
    return run;
  }

  getFallbackStates() {
    const out = {};
    for (const [slotId, st] of this._fallbackStates.entries()) {
      out[slotId] = {
        slotId,
        activeStepIdx: st.activeStepIdx,
        inFallback: st.activeStepIdx >= 0,
        activeLabel: st.activeLabel,
        activeTargetKind: st.activeTargetKind,
        activeTargetRef: st.activeTargetRef,
        failCount: st.failCount,
        primaryOkCount: st.primaryOkCount,
        primaryHealthy: st.primaryHealthy,
        lastCheckAt: st.lastCheckAt,
        lastPrimaryMs: st.lastPrimaryMs,
        lastActiveMs: st.lastActiveMs,
        lastError: st.lastError,
        lastSwitchAt: st.lastSwitchAt,
        lastSwitchReason: st.lastSwitchReason,
        checking: st.checking
      };
    }
    return out;
  }

  _ensureFallbackState(slotId) {
    let st = this._fallbackStates.get(slotId);
    if (!st) {
      st = {
        slotId,
        activeStepIdx: -1,
        activeLabel: null,
        activeTargetKind: "primary",
        activeTargetRef: null,
        failCount: 0,
        primaryOkCount: 0,
        primaryHealthy: true,
        lastCheckAt: 0,
        lastPrimaryMs: null,
        lastActiveMs: null,
        lastError: null,
        lastSwitchAt: 0,
        lastSwitchReason: "",
        checking: false
      };
      this._fallbackStates.set(slotId, st);
    }
    return st;
  }

  _emitFallbackEvent(slotId, slotName, type, message, activeLabel = null) {
    this._fallbackEventSeq += 1;
    this._lastFallbackEvent = {
      seq: this._fallbackEventSeq,
      at: Date.now(),
      slotId,
      slotName,
      type, // "failover" | "recover" | "manual-restore" | "all-down"
      message,
      activeLabel
    };
  }

  _resolvePrimaryNodeTag(config, slot) {
    const src = (config.sources || []).find((s) => s.id === slot.sourceId);
    const enabledServers = (src?.servers || []).filter((s) => !s.disabled);
    if (!src || !enabledServers.length) return null;
    if (slot.selectedServerId === "__auto__" && enabledServers.length > 1) {
      return getAutoTag(src.id);
    }
    const found = enabledServers.find((s) => s.id === slot.selectedServerId) || enabledServers[0];
    return found ? getNodeTag(src.id, found.id) : null;
  }

  _resolveFallbackSteps(config, slot) {
    const src = (config.sources || []).find((s) => s.id === slot.sourceId);
    const enabledServers = (src?.servers || []).filter((s) => !s.disabled);
    const ownTag = getSlotOwnTag(slot.id);
    const primaryNodeTag = this._resolvePrimaryNodeTag(config, slot);
    const steps = [];
    const chain = Array.isArray(slot.fallback?.chain) ? slot.fallback.chain : [];

    for (let i = 0; i < chain.length; i++) {
      const item = chain[i];
      if (!item || typeof item !== "object") continue;
      if (item.kind === "server") {
        if (!src || !enabledServers.length) continue;
        let tag = null;
        let label = "";
        if (item.serverId === "__auto__") {
          if (enabledServers.length <= 1) continue;
          tag = getAutoTag(src.id);
          label = "⚡ Авто (быстрейший)";
        } else {
          const srv = enabledServers.find((s) => s.id === item.serverId);
          if (!srv) continue;
          tag = getNodeTag(src.id, srv.id);
          label = srv.name;
        }
        if (!tag || tag === primaryNodeTag) continue;
        steps.push({
          chainIndex: i,
          kind: "server",
          ref: item.serverId,
          label,
          probeTag: tag,
          outerTag: ownTag,
          innerTag: tag
        });
      } else if (item.kind === "slot") {
        const other = (config.slots || []).find((s) => s.id === item.slotId);
        if (!other || other.id === slot.id) continue;
        const otherSrc = (config.sources || []).find((s) => s.id === other.sourceId);
        if (!otherSrc || !(otherSrc.servers || []).some((s) => !s.disabled)) continue;
        const otherOwnTag = getSlotOwnTag(other.id);
        steps.push({
          chainIndex: i,
          kind: "slot",
          ref: other.id,
          label: other.name,
          probeTag: otherOwnTag,
          outerTag: otherOwnTag,
          innerTag: primaryNodeTag
        });
      } else if (item.kind === "direct") {
        steps.push({
          chainIndex: i,
          kind: "direct",
          ref: "direct",
          label: "Напрямую",
          probeTag: "direct",
          outerTag: "direct",
          innerTag: primaryNodeTag
        });
      }
    }
    return { primaryNodeTag, ownTag, slotTag: getSlotTag(slot.id), steps };
  }

  async _probeOutboundDelay(clashApiPort, tag, timeoutMs = 4500) {
    try {
      const url = `http://127.0.0.1:${clashApiPort}/proxies/${encodeURIComponent(tag)}/delay?url=${encodeURIComponent("https://www.gstatic.com/generate_204")}&timeout=${timeoutMs}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs + 1500) });
      const body = await res.json().catch(() => ({}));
      if (res.ok && Number.isFinite(Number(body.delay)) && Number(body.delay) > 0) {
        return { ok: true, ms: Number(body.delay) };
      }
      return { ok: false, error: body.message || `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "timeout" };
    }
  }

  async _putSelector(clashApiPort, selectorTag, targetTag) {
    try {
      const res = await fetch(`http://127.0.0.1:${clashApiPort}/proxies/${encodeURIComponent(selectorTag)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: targetTag }),
        signal: AbortSignal.timeout(2000)
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async _patchClashMode(clashApiPort, mode) {
    try {
      const res = await fetch(`http://127.0.0.1:${clashApiPort}/configs`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
        signal: AbortSignal.timeout(2000)
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async _getRawLiveConnections() {
    if (!this.child || !this.activeConfig) return [];
    try {
      const res = await fetch(`http://127.0.0.1:${this.activeConfig.clashApiPort}/connections`, {
        signal: AbortSignal.timeout(1500)
      });
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data.connections) ? data.connections : [];
    } catch {
      return [];
    }
  }

  async _closeConnectionsMatching(predicate) {
    if (!this.child || !this.activeConfig) return 0;
    const rawConns = await this._getRawLiveConnections();
    const toClose = rawConns.filter((c) => {
      try {
        return Boolean(predicate(c));
      } catch {
        return false;
      }
    });
    if (toClose.length === 0) return 0;
    const port = this.activeConfig.clashApiPort;
    let closed = 0;
    await Promise.all(
      toClose.map(async (c) => {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/connections/${encodeURIComponent(c.id)}`, {
            method: "DELETE",
            signal: AbortSignal.timeout(1500)
          });
          if (res.ok || res.status === 204) closed++;
        } catch { /* ignore */ }
      })
    );
    return closed;
  }

  async _closeSlotConnections(slotTags) {
    const tagSet = new Set(Array.isArray(slotTags) ? slotTags.filter(Boolean) : [slotTags].filter(Boolean));
    if (tagSet.size === 0) return 0;
    return this._closeConnectionsMatching((c) => (c.chains || []).some((t) => tagSet.has(t)));
  }

  _buildLiveRoutingContext(config) {
    const presetsById = new Map((config.presets || []).map((p) => [p.id, p]));
    const slotsById = new Map((config.slots || []).map((s) => [s.id, s]));
    const sourcesById = new Map((config.sources || []).map((s) => [s.id, s]));
    const slotTagMap = new Map();
    const slotEntryTagMap = new Map();
    const testProxyPort = config.testProxyPort || (config.routerPort + 1);
    const usedListenPorts = new Set([config.routerPort, testProxyPort, config.clashApiPort]);

    for (const slot of config.slots || []) {
      const src = sourcesById.get(slot.sourceId);
      const hasServers = Boolean((src?.servers || []).some((srv) => !srv.disabled));
      const tag = getSlotTag(slot.id);
      slotTagMap.set(slot.id, { tag, hasServers });

      const configuredPort = Number(slot.localPort);
      const fallbackPort = Number(this._internalSlotPorts?.get(slot.id));
      const lp = (Number.isInteger(configuredPort) && configuredPort >= 1024 && configuredPort <= 65535 && !usedListenPorts.has(configuredPort))
        ? configuredPort
        : ((Number.isInteger(fallbackPort) && fallbackPort >= 1024 && fallbackPort <= 65535 && !usedListenPorts.has(fallbackPort))
            ? fallbackPort
            : null);
      if (lp) usedListenPorts.add(lp);

      if (hasServers) {
        const hasRules = slotHasPerSlotRules(slot, presetsById);
        slotEntryTagMap.set(slot.id, hasRules && lp ? getSlotViaTag(slot.id) : tag);
      }
    }

    return { presetsById, slotsById, slotTagMap, slotEntryTagMap };
  }

  async _applySlotRouteLive(clashApiPort, { slotTag, ownTag, outerTag, innerTag }) {
    if (ownTag && innerTag) {
      const ownOk = await this._putSelector(clashApiPort, ownTag, innerTag);
      if (!ownOk) return false;
    }
    return this._putSelector(clashApiPort, slotTag, outerTag);
  }

  _startFallbackWatcher() {
    this._stopFallbackWatcher();
    const hasEnabledFallback = (this.activeConfig?.slots || []).some(
      (slot) => Boolean(slot.fallback?.enabled && slot.fallback?.chain?.length)
    );
    if (!hasEnabledFallback) return;
    this._fallbackWatchTimer = setInterval(() => {
      if (!this.child || this.mode === "monitor" || !this.activeConfig) return;
      const now = Date.now();
      // Give sing-box 5s after startup before automatic checks begin
      if (now - this._engineStartedAt < 5000) return;

      for (const slot of this.activeConfig.slots || []) {
        const fb = slot.fallback;
        if (!fb?.enabled || !fb.chain?.length) continue;
        const st = this._ensureFallbackState(slot.id);
        if (st.checking) continue;
        const intervalMs = Math.max(5, Number(fb.intervalSec) || 20) * 1000;
        if (now - st.lastCheckAt < intervalMs) continue;
        void this._runSlotFallbackCheck(slot.id);
      }
    }, 2000);
    this._fallbackWatchTimer.unref?.();
  }

  _stopFallbackWatcher() {
    if (this._fallbackWatchTimer) {
      clearInterval(this._fallbackWatchTimer);
      this._fallbackWatchTimer = null;
    }
  }

  async _runSlotFallbackCheck(slotId, { force = false } = {}) {
    if (!this.child || this.mode === "monitor" || !this.activeConfig) return null;
    const startChild = this.child;
    const globalGen = this._fallbackGen;
    const slotGen = this._getSlotFallbackGen(slotId);
    const config = this.activeConfig;
    const slot = (config.slots || []).find((s) => s.id === slotId);
    if (!slot) return null;
    const fb = slot.fallback;
    if (!fb?.enabled && !force) return null;

    const { primaryNodeTag, ownTag, slotTag, steps } = this._resolveFallbackSteps(config, slot);
    if (!primaryNodeTag) return null;

    const st = this._ensureFallbackState(slotId);
    if (st.checking) return st;
    st.checking = true;
    const clashPort = config.clashApiPort;
    const timeoutMs = Math.max(1500, Math.min(15000, Number(fb?.timeoutMs) || 4500));
    const failThreshold = Math.max(1, Math.min(10, Number(fb?.failThreshold) || 3));
    const recoverThreshold = Math.max(1, Math.min(10, Number(fb?.recoverThreshold) || 2));
    const autoRecover = fb?.autoRecover !== false;
    let changed = false;
    let stale = false;

    const stillValid = (requireEnabled = false) =>
      this._isFallbackCheckStillValid(slotId, globalGen, slotGen, startChild, requireEnabled);

    try {
      // CASE 1: Currently on PRIMARY
      if (st.activeStepIdx < 0) {
        const res = await this._probeOutboundDelay(clashPort, primaryNodeTag, timeoutMs);
        if (!stillValid(!force)) { stale = true; return null; }
        st.lastCheckAt = Date.now();

        if (res.ok) {
          if (st.failCount > 0 || !st.primaryHealthy || st.lastError) changed = true;
          st.failCount = 0;
          st.primaryOkCount = 0;
          st.primaryHealthy = true;
          st.lastPrimaryMs = res.ms;
          st.lastActiveMs = res.ms;
          st.lastError = null;
        } else {
          st.failCount += 1;
          st.primaryHealthy = false;
          st.lastPrimaryMs = null;
          st.lastActiveMs = null;
          st.lastError = res.error;
          changed = true;
          this.appendLog(`Авто-резерв [${slot.name}]: основной не отвечает (${st.failCount}/${failThreshold}) — ${res.error}`);

          if (fb?.enabled && steps.length > 0 && st.failCount >= failThreshold) {
            let switched = false;
            for (let i = 0; i < steps.length; i++) {
              const step = steps[i];
              const stepRes = await this._probeOutboundDelay(clashPort, step.probeTag, timeoutMs);
              if (!stillValid(true)) { stale = true; return null; }
              if (!stepRes.ok) continue;

              const applied = await this._withSlotFallbackLock(slotId, async () => {
                if (!stillValid(true)) { stale = true; return false; }
                const ok = await this._applySlotRouteLive(clashPort, {
                  slotTag,
                  ownTag,
                  outerTag: step.outerTag,
                  innerTag: step.innerTag
                });
                if (!ok || !stillValid(true)) return false;
                const tagsToClose = step.kind === "server" ? [slotTag, ownTag] : [slotTag];
                await this._closeSlotConnections(tagsToClose);
                st.activeStepIdx = i;
                st.activeLabel = step.label;
                st.activeTargetKind = step.kind;
                st.activeTargetRef = step.ref;
                st.failCount = 0;
                st.primaryOkCount = 0;
                st.lastActiveMs = stepRes.ms;
                st.lastError = null;
                st.lastSwitchAt = Date.now();
                st.lastSwitchReason = `Основной не ответил ${failThreshold}×`;
                const msg = `${slot.name} → резерв «${step.label}» (${stepRes.ms} мс)`;
                this.appendLog(`Авто-резерв: ${msg}`);
                this._emitFallbackEvent(slot.id, slot.name, "failover", msg, step.label);
                return true;
              });
              if (stale) return null;
              if (applied) {
                switched = true;
                break;
              }
            }
            if (!switched && stillValid(true)) {
              st.lastError = "Основной и все резервы не отвечают";
              this.appendLog(`Авто-резерв [${slot.name}]: все резервные варианты также недоступны`);
            }
          }
        }
      } else {
        // CASE 2: Currently on FALLBACK step
        let recovered = false;

        // 2a. Background check of PRIMARY for failback
        if (autoRecover) {
          const priRes = await this._probeOutboundDelay(clashPort, primaryNodeTag, timeoutMs);
          if (!stillValid(true)) { stale = true; return null; }
          st.lastCheckAt = Date.now();
          if (priRes.ok) {
            st.primaryOkCount += 1;
            st.primaryHealthy = true;
            st.lastPrimaryMs = priRes.ms;
            changed = true;
            this.appendLog(`Авто-резерв [${slot.name}]: основной ответил ${priRes.ms} мс (${st.primaryOkCount}/${recoverThreshold})`);

            if (st.primaryOkCount >= recoverThreshold) {
              const applied = await this._withSlotFallbackLock(slotId, async () => {
                if (!stillValid(true)) { stale = true; return false; }
                const ok = await this._applySlotRouteLive(clashPort, {
                  slotTag,
                  ownTag,
                  outerTag: ownTag,
                  innerTag: primaryNodeTag
                });
                if (!ok || !stillValid(true)) return false;
                st.activeStepIdx = -1;
                st.activeLabel = null;
                st.activeTargetKind = "primary";
                st.activeTargetRef = null;
                st.failCount = 0;
                st.primaryOkCount = 0;
                st.lastActiveMs = priRes.ms;
                st.lastError = null;
                st.lastSwitchAt = Date.now();
                st.lastSwitchReason = "Основной восстановился";
                const msg = `${slot.name}: основной сервер восстановлен (${priRes.ms} мс)`;
                this.appendLog(`Авто-резерв: ${msg}`);
                this._emitFallbackEvent(slot.id, slot.name, "recover", msg, null);
                return true;
              });
              if (stale) return null;
              if (applied) recovered = true;
              else st.lastError = "Не удалось вернуть основной сервер через Clash API";
            }
          } else {
            if (st.primaryOkCount > 0 || st.primaryHealthy) changed = true;
            st.primaryOkCount = 0;
            st.primaryHealthy = false;
            st.lastPrimaryMs = null;
          }
        }

        // 2b. Verify currently active fallback step is still alive; otherwise cascade to next healthy step
        if (!recovered) {
          const curStep = steps[st.activeStepIdx];
          if (!curStep) {
            // Active step disappeared from chain — return to primary cleanly
            await this._withSlotFallbackLock(slotId, async () => {
              if (!stillValid(true)) { stale = true; return; }
              const ok = await this._applySlotRouteLive(clashPort, { slotTag, ownTag, outerTag: ownTag, innerTag: primaryNodeTag });
              if (!ok) {
                st.lastError = "Не удалось вернуть основной сервер через Clash API";
                changed = true;
                return;
              }
              st.activeStepIdx = -1;
              st.activeLabel = null;
              st.activeTargetKind = "primary";
              st.activeTargetRef = null;
              st.failCount = 0;
              changed = true;
            });
            if (stale) return null;
          } else {
            const curRes = await this._probeOutboundDelay(clashPort, curStep.probeTag, timeoutMs);
            if (!stillValid(true)) { stale = true; return null; }
            st.lastCheckAt = Date.now();
            if (curRes.ok) {
              if (st.failCount > 0 || st.lastError) changed = true;
              st.failCount = 0;
              st.lastActiveMs = curRes.ms;
              st.lastError = null;
            } else {
              st.failCount += 1;
              st.lastActiveMs = null;
              st.lastError = curRes.error;
              changed = true;
              this.appendLog(`Авто-резерв [${slot.name}]: резерв «${curStep.label}» не отвечает (${st.failCount}/${failThreshold})`);

              if (st.failCount >= failThreshold && steps.length > 1) {
                for (let offset = 1; offset < steps.length; offset++) {
                  const nextIdx = (st.activeStepIdx + offset) % steps.length;
                  const nextStep = steps[nextIdx];
                  const nextRes = await this._probeOutboundDelay(clashPort, nextStep.probeTag, timeoutMs);
                  if (!stillValid(true)) { stale = true; return null; }
                  if (!nextRes.ok) continue;

                  const applied = await this._withSlotFallbackLock(slotId, async () => {
                    if (!stillValid(true)) { stale = true; return false; }
                    const ok = await this._applySlotRouteLive(clashPort, {
                      slotTag,
                      ownTag,
                      outerTag: nextStep.outerTag,
                      innerTag: nextStep.innerTag
                    });
                    if (!ok || !stillValid(true)) return false;
                    const ownChanged = curStep.kind === "server" || nextStep.kind === "server";
                    await this._closeSlotConnections(ownChanged ? [slotTag, ownTag] : [slotTag]);
                    st.activeStepIdx = nextIdx;
                    st.activeLabel = nextStep.label;
                    st.activeTargetKind = nextStep.kind;
                    st.activeTargetRef = nextStep.ref;
                    st.failCount = 0;
                    st.lastActiveMs = nextRes.ms;
                    st.lastError = null;
                    st.lastSwitchAt = Date.now();
                    st.lastSwitchReason = `Резерв «${curStep.label}» не ответил ${failThreshold}×`;
                    const msg = `${slot.name} → следующий резерв «${nextStep.label}» (${nextRes.ms} мс)`;
                    this.appendLog(`Авто-резерв: ${msg}`);
                    this._emitFallbackEvent(slot.id, slot.name, "failover", msg, nextStep.label);
                    return true;
                  });
                  if (stale) return null;
                  if (applied) break;
                }
              }
            }
          }
        }
      }
    } finally {
      st.checking = false;
      if (!stale && (changed || force)) this.onChange?.();
    }
    return st;
  }

  /**
   * Updates fallback config in memory WITHOUT restarting sing-box!
   */
  async updateFallbackConfig(config, touchedSlotId = null) {
    this.activeConfig = config;
    if (touchedSlotId) this._bumpFallbackGen(touchedSlotId);
    else this._bumpFallbackGen();

    const validSlots = new Map((config.slots || []).map((s) => [s.id, s]));
    const errors = [];

    for (const [slotId, st] of [...this._fallbackStates.entries()]) {
      const slot = validSlots.get(slotId);
      const stepsInfo = slot ? this._resolveFallbackSteps(config, slot) : null;
      const hasEffectiveSteps = Boolean(slot && slot.fallback?.enabled && stepsInfo && stepsInfo.steps.length > 0);

      if (!hasEffectiveSteps) {
        await this._withSlotFallbackLock(slotId, async () => {
          if (st.activeStepIdx >= 0 && slot && this.child && this.mode !== "monitor" && stepsInfo?.primaryNodeTag) {
            const ok = await this._applySlotRouteLive(config.clashApiPort, {
              slotTag: stepsInfo.slotTag,
              ownTag: stepsInfo.ownTag,
              outerTag: stepsInfo.ownTag,
              innerTag: stepsInfo.primaryNodeTag
            });
            if (!ok) {
              const msg = `Не удалось вернуть «${slot.name}» на основной сервер через Clash API`;
              st.lastError = msg;
              errors.push(msg);
              return;
            }
            if (st.activeTargetKind === "server") {
              await this._closeSlotConnections([stepsInfo.slotTag, stepsInfo.ownTag]);
            }
          }
          this._fallbackStates.delete(slotId);
        });
        continue;
      }

      // If currently on fallback, verify the active step still matches an index in the updated chain
      if (st.activeStepIdx >= 0) {
        await this._withSlotFallbackLock(slotId, async () => {
          const matchIdx = stepsInfo.steps.findIndex(
            (x) => x.kind === st.activeTargetKind && x.ref === st.activeTargetRef
          );
          if (matchIdx >= 0) {
            st.activeStepIdx = matchIdx;
            st.activeLabel = stepsInfo.steps[matchIdx].label;
          } else if (this.child && this.mode !== "monitor" && stepsInfo.primaryNodeTag) {
            const ok = await this._applySlotRouteLive(config.clashApiPort, {
              slotTag: stepsInfo.slotTag,
              ownTag: stepsInfo.ownTag,
              outerTag: stepsInfo.ownTag,
              innerTag: stepsInfo.primaryNodeTag
            });
            if (!ok) {
              const msg = `Не удалось вернуть «${slot.name}» на основной сервер после изменения цепочки`;
              st.lastError = msg;
              errors.push(msg);
              return;
            }
            if (st.activeTargetKind === "server") {
              await this._closeSlotConnections([stepsInfo.slotTag, stepsInfo.ownTag]);
            }
            st.activeStepIdx = -1;
            st.activeLabel = null;
            st.activeTargetKind = "primary";
            st.activeTargetRef = null;
            st.failCount = 0;
            st.primaryOkCount = 0;
            st.lastError = null;
          }
        });
      }
    }

    if (this.child && this.mode !== "monitor" && !this._startupInFlight) {
      this._startFallbackWatcher();
    }
    this.onChange?.();
    return {
      ok: errors.length === 0,
      ...(errors.length ? { error: errors.join("; ") } : {}),
      router: this.getStatus()
    };
  }

  async restoreSlotFallbackPrimary(config, slotId) {
    this.activeConfig = config;
    const slot = (config.slots || []).find((s) => s.id === slotId);
    if (!slot) return { ok: false, error: "VPN-слот не найден", router: this.getStatus() };

    this._bumpFallbackGen(slotId);
    return this._withSlotFallbackLock(slotId, async () => {
      const st = this._ensureFallbackState(slotId);
      const prevKind = st.activeTargetKind;
      if (this.child && this.mode !== "monitor") {
        const { primaryNodeTag, ownTag, slotTag } = this._resolveFallbackSteps(config, slot);
        if (!primaryNodeTag) {
          return { ok: false, error: "У слота нет доступного основного сервера", router: this.getStatus() };
        }
        const ok = await this._applySlotRouteLive(config.clashApiPort, {
          slotTag,
          ownTag,
          outerTag: ownTag,
          innerTag: primaryNodeTag
        });
        if (!ok) {
          const err = "Не удалось вернуть основной сервер через Clash API";
          st.lastError = err;
          this.onChange?.();
          return { ok: false, error: err, router: this.getStatus() };
        }
        if (prevKind === "server") {
          await this._closeSlotConnections([slotTag, ownTag]);
        }
      }
      st.activeStepIdx = -1;
      st.activeLabel = null;
      st.activeTargetKind = "primary";
      st.activeTargetRef = null;
      st.failCount = 0;
      st.primaryOkCount = 0;
      st.lastError = null;
      st.lastSwitchAt = Date.now();
      st.lastSwitchReason = "Ручной возврат";
      const msg = `${slot.name}: возвращён на основной сервер`;
      this.appendLog(`Авто-резерв: ${msg}`);
      this._emitFallbackEvent(slot.id, slot.name, "manual-restore", msg, null);
      this.onChange?.();
      return { ok: true, router: this.getStatus() };
    });
  }

  async checkSlotFallbackNow(config, slotId) {
    this.activeConfig = config;
    if (!this.child || this.mode === "monitor") {
      return { ok: false, error: "Сначала включите Proxy или TUN" };
    }
    await this._runSlotFallbackCheck(slotId, { force: true });
    return { ok: true, router: this.getStatus() };
  }

  /**
   * Analyzes candidate servers in the slot's subscription (real RTT + host/subnet/country/protocol diversity)
   * and builds an optimal fallback chain. Respects `allowedServerIds` (from multi-select) or the slot's saved
   * `excludedServerIds` so excluded LTE/limited servers are never pinged or selected.
   */
  async suggestSlotFallbackChain(
    config,
    slotId,
    {
      maxSteps = null,
      allowedServerIds = null,
      allowedSlotIds = null,
      includeOtherSlots = true,
      includeDirect = false
    } = {}
  ) {
    const slot = (config.slots || []).find((s) => s.id === slotId);
    if (!slot) return { ok: false, error: "VPN-слот не найден" };
    const src = (config.sources || []).find((s) => s.id === slot.sourceId);
    if (!src) return { ok: false, error: "Источник VPN не найден" };

    const effectiveMaxSteps = Math.max(
      1,
      Math.min(24, Number(maxSteps) || Number(slot.fallback?.maxAutoSteps) || 3)
    );
    const hasExplicitServerList = Array.isArray(allowedServerIds);
    const allowedServerSet = hasExplicitServerList ? new Set(allowedServerIds.map(String)) : null;
    const excludedServerSet = new Set((slot.fallback?.excludedServerIds || []).map(String));

    const chain = [];
    const details = [];
    let sourcePings = null;

    // 1. Multi-server subscription: probe ONLY eligible enabled non-excluded candidate servers!
    const enabledSrcServers = (src.servers || []).filter((s) => !s.disabled);
    if (enabledSrcServers.length > 1) {
      const candidateServers = enabledSrcServers.filter((srv) => {
        if (srv.id === slot.selectedServerId) return false;
        if (allowedServerSet) return allowedServerSet.has(srv.id);
        return !excludedServerSet.has(srv.id);
      });

      if (candidateServers.length > 0) {
        const onlyIds = new Set(candidateServers.map((s) => s.id));
        sourcePings = await this.pingSourceServers(config, src.id, { onlyServerIds: onlyIds });
        const primarySrv = slot.selectedServerId === "__auto__"
          ? null
          : (src.servers.find((s) => s.id === slot.selectedServerId) || null);

        const usedBuckets = new Set();
        const usedRegions = new Set();
        const usedProtos = new Set();
        if (primarySrv) {
          const pb = extractHostBucket(primarySrv.server);
          const pr = extractServerRegion(primarySrv.name);
          const pp = String(primarySrv.protocol || "").toLowerCase();
          if (pb) usedBuckets.add(pb);
          if (pr) usedRegions.add(pr);
          if (pp) usedProtos.add(pp);
        }

        const pool = candidateServers
          .filter((srv) => sourcePings[srv.id]?.ok)
          .map((srv) => ({
            srv,
            ms: Number(sourcePings[srv.id].ms),
            bucket: extractHostBucket(srv.server),
            region: extractServerRegion(srv.name),
            proto: String(srv.protocol || "").toLowerCase()
          }));

        const pickedIds = new Set();
        while (chain.length < effectiveMaxSteps && pickedIds.size < pool.length) {
          let best = null;
          let bestScore = Infinity;
          for (const cand of pool) {
            if (pickedIds.has(cand.srv.id)) continue;
            let score = cand.ms;
            if (cand.bucket && usedBuckets.has(cand.bucket)) score += 280;
            if (cand.region && usedRegions.has(cand.region)) score += 120;
            if (cand.proto && !usedProtos.has(cand.proto)) score -= 25;
            if (score < bestScore) {
              bestScore = score;
              best = cand;
            }
          }
          if (!best) break;
          pickedIds.add(best.srv.id);
          const independentHost = !best.bucket || !usedBuckets.has(best.bucket);
          const independentRegion = !best.region || !usedRegions.has(best.region);
          if (best.bucket) usedBuckets.add(best.bucket);
          if (best.region) usedRegions.add(best.region);
          if (best.proto) usedProtos.add(best.proto);

          chain.push({ kind: "server", serverId: best.srv.id });
          details.push({
            kind: "server",
            name: best.srv.name,
            ms: best.ms,
            region: best.region,
            protocol: best.proto,
            independentHost,
            independentRegion
          });
        }
      }
    }

    // 2. Other VPN slots: respect explicit allowedSlotIds OR persisted slot.fallback.allowedSlotIds
    const persistedAllowedSlots = Array.isArray(slot.fallback?.allowedSlotIds)
      ? slot.fallback.allowedSlotIds
      : null;
    const effectiveAllowedSlotIds = Array.isArray(allowedSlotIds)
      ? allowedSlotIds
      : persistedAllowedSlots;
    const hasExplicitSlotList = Array.isArray(effectiveAllowedSlotIds);
    const shouldProbeSlots = hasExplicitSlotList
      ? effectiveAllowedSlotIds.length > 0 && chain.length < effectiveMaxSteps
      : includeOtherSlots && chain.length < Math.min(2, effectiveMaxSteps);

    if (shouldProbeSlots) {
      const allowedSlotSet = hasExplicitSlotList ? new Set(effectiveAllowedSlotIds.map(String)) : null;
      const otherSlots = (config.slots || []).filter((other) => {
        if (other.id === slot.id) return false;
        if (allowedSlotSet && !allowedSlotSet.has(other.id)) return false;
        const oSrc = (config.sources || []).find((s) => s.id === other.sourceId);
        return Boolean((oSrc?.servers || []).some((srv) => !srv.disabled));
      });

      if (otherSlots.length > 0) {
        const useLiveOwnTags = Boolean(this.child && this.child.exitCode === null && this.mode !== "monitor");

        // In monitor mode, prune test config to ONLY the candidate otherSlots and their selected (or non-excluded) servers
        // so excluded LTE nodes are never compiled into auto-* urltest groups or probed!
        let probeConfig = config;
        let probeOverrides = {};
        if (!useLiveOwnTags) {
          const neededServersBySource = new Map();
          let anyAutoSlot = false;
          for (const other of otherSlots) {
            const oSrc = (config.sources || []).find((s) => s.id === other.sourceId);
            const oEnabled = (oSrc?.servers || []).filter((srv) => !srv.disabled);
            if (!oEnabled.length) continue;
            if (!neededServersBySource.has(oSrc.id)) neededServersBySource.set(oSrc.id, new Set());
            const bucket = neededServersBySource.get(oSrc.id);
            if (other.selectedServerId === "__auto__" && oEnabled.length > 1) {
              anyAutoSlot = true;
              const otherExcl = new Set((other.fallback?.excludedServerIds || []).map(String));
              const eligible = oEnabled.filter((srv) => !otherExcl.has(srv.id));
              for (const srv of eligible.length ? eligible : oEnabled) bucket.add(srv.id);
            } else {
              const targetSrv = oEnabled.find((srv) => srv.id === other.selectedServerId) || oEnabled[0];
              if (targetSrv) bucket.add(targetSrv.id);
            }
          }
          const prunedSources = (config.sources || [])
            .filter((s) => neededServersBySource.has(s.id))
            .map((s) => {
              const keep = neededServersBySource.get(s.id);
              return { ...s, servers: (s.servers || []).filter((srv) => keep.has(srv.id)) };
            });
          probeConfig = { ...config, sources: prunedSources, slots: otherSlots };
          probeOverrides = anyAutoSlot
            ? {}
            : { skipAutoUrltest: true, skipUrltestWarmup: true };
        }

        const slotProbes = await this.withTestRuntime(probeConfig, async ({ clashApiPort }) => {
          const out = [];
          await Promise.all(
            otherSlots.map(async (other) => {
              const probeTag = useLiveOwnTags
                ? getSlotOwnTag(other.id)
                : this._resolvePrimaryNodeTag(probeConfig, other);
              if (!probeTag) return;
              const res = await this._probeOutboundDelay(clashApiPort, probeTag, 5000);
              if (res.ok) out.push({ other, ms: res.ms });
            })
          );
          return out;
        }, probeOverrides);

        slotProbes.sort((a, b) => a.ms - b.ms);
        const usedSources = new Set([slot.sourceId]);
        const usedServerKeys = new Set([`${slot.sourceId}:${slot.selectedServerId}`]);
        const pickedSlotIds = new Set();

        const pickItem = (item) => {
          pickedSlotIds.add(item.other.id);
          usedSources.add(item.other.sourceId);
          usedServerKeys.add(`${item.other.sourceId}:${item.other.selectedServerId}`);
          chain.push({ kind: "slot", slotId: item.other.id });
          details.push({
            kind: "slot",
            name: item.other.name,
            ms: item.ms,
            region: "",
            protocol: "slot",
            independentHost: true,
            independentRegion: true
          });
        };

        // Pass 1: pick fastest healthy slot from each DISTINCT VPN source first
        for (const item of slotProbes) {
          if (chain.length >= effectiveMaxSteps) break;
          if (pickedSlotIds.has(item.other.id)) continue;
          if (usedSources.has(item.other.sourceId)) continue;
          pickItem(item);
        }
        // Pass 2: fill remaining capacity with copies pointing to DISTINCT servers (skip identical duplicates)
        for (const item of slotProbes) {
          if (chain.length >= effectiveMaxSteps) break;
          if (pickedSlotIds.has(item.other.id)) continue;
          const srvKey = `${item.other.sourceId}:${item.other.selectedServerId}`;
          if (usedServerKeys.has(srvKey)) continue;
          pickItem(item);
        }
      }
    }

    if (includeDirect && chain.length < effectiveMaxSteps) {
      chain.push({ kind: "direct" });
      details.push({
        kind: "direct",
        name: "Напрямую",
        ms: 0,
        region: "",
        protocol: "direct",
        independentHost: true,
        independentRegion: true
      });
    }

    if (chain.length === 0) {
      return {
        ok: false,
        error: "Не найдено живых резервных серверов среди выбранных кандидатов",
        sourcePings
      };
    }

    const summary = details
      .map((d) => (d.kind === "direct" ? d.name : `${d.name} (${d.ms} мс)`))
      .join(" → ");
    return { ok: true, chain, details, summary, sourceId: src.id, sourcePings };
  }

  getStatus() {
    return {
      mode: this.mode,
      running: Boolean(this.child && !this.child.killed),
      pid: this.child?.pid ?? null,
      lastError: this.lastError,
      logs: this.logs.slice(-50),
      savedSystemProxy: this.savedSystemProxy,
      fallbackStates: this.getFallbackStates(),
      lastFallbackEvent: this._lastFallbackEvent
    };
  }

  clearLastError() {
    if (!this.lastError) return;
    this.lastError = null;
    this.onChange?.();
  }

  appendLog(line) {
    const raw = stripAnsi(line).replace(/\r/g, "");
    const ts = new Date().toLocaleTimeString("ru-RU");
    for (const part of raw.split("\n")) {
      const cleaned = cleanSingBoxLogLine(part);
      if (!cleaned) continue;
      this.logs.push(`[${ts}] ${cleaned}`);
      if (this.logs.length > 120) this.logs.shift();
    }
  }

  async start(config, mode, opts = {}) {
    return this._enqueue(() => this._startUnlocked(config, mode, opts));
  }

  async _startUnlocked(config, mode, { manageSystemProxy = true, preserveFallback = false } = {}) {
    if (mode === "monitor") {
      await this._stopUnlocked();
      return this.getStatus();
    }

    const preservedFallbacks = preserveFallback
      ? [...this._fallbackStates.values()]
          .filter((st) => st.activeStepIdx >= 0)
          .map((st) => ({ ...st }))
      : [];

    const preStartNetIfSig = getNetworkInterfacesSignature();
    const check = await validateSingBoxConfig(config, mode);
    if (!check.ok) {
      this.lastError = check.error;
      this.appendLog(`Config error: ${check.error}`);
      this.onChange?.();
      throw new Error(check.error);
    }

    const prevMode = this.mode;
    await this.stopChildOnly(prevMode === "tun" || mode === "tun");
    await this.killOrphanedSingBox(config.clashApiPort);

    this.lastError = null;
    this.activeConfig = config;
    this._internalSlotPorts = check.internalSlotPorts instanceof Map ? check.internalSlotPorts : new Map();
    const wgCidrsSig = [...(check.bypassEnv?.wireGuardCidrs || [])].sort().join(",");
    const wgDnsSig = [...(check.bypassEnv?.wireGuardDnsServers || [])].sort().join(",");
    this._wgRouteSig = `${wgCidrsSig}|${wgDnsSig}`;

    // Ensure wintun.dll is present in DATA_DIR for TUN mode
    if (mode === "tun") {
      const dstWintun = join(DATA_DIR, "wintun.dll");
      if (!existsSync(dstWintun)) {
        const found = resolveBundledWintunPath(config.singBoxPath);
        if (found) {
          try { await copyFile(found, dstWintun); } catch { /* ignore */ }
        }
      }
    }

    const child = spawn(config.singBoxPath, ["run", "-c", check.configPath], {
      cwd: DATA_DIR,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    this.child = child;
    this.mode = mode;
    this._startupInFlight = true;

    const startLogs = [];
    let startupSettled = false;
    const captureOutput = (d) => {
      const text = d.toString("utf8");
      if (!startupSettled && startLogs.length < 40) startLogs.push(text);
      this.appendLog(text);
    };

    child.stdout.on("data", captureOutput);
    child.stderr.on("data", captureOutput);
    child.on("error", (err) => {
      const msg = `ERROR spawn: ${err.message}`;
      if (!startupSettled) startLogs.push(msg);
      this.appendLog(`sing-box spawn error: ${err.message}`);
    });
    child.on("exit", (code) => {
      this.appendLog(`sing-box exited (code=${code})`);
      if (this.child === child) {
        const prevRunningMode = this.mode;
        this.child = null;
        if (startupSettled && prevRunningMode !== "monitor") {
          this.lastError = formatSingBoxRuntimeExitError(prevRunningMode, code, this.logs.slice(-8));
          this.mode = "monitor";
          this._stopWgWatcher();
          this._stopFallbackWatcher();
          this._bumpFallbackGen();
          this._fallbackStates.clear();
          void this.restoreSystemProxy().finally(() => this.onChange?.());
          this.onChange?.();
        }
      }
    });

    const timeoutMs = mode === "tun" ? TUN_START_TIMEOUT_MS : PROXY_START_TIMEOUT_MS;
    const timeoutSec = Math.round(timeoutMs / 1000);
    const deadline = Date.now() + timeoutMs;
    let ready = false;
    while (Date.now() < deadline) {
      if (!this.child || this.child.exitCode !== null) break;
      try {
        const res = await fetch(`http://127.0.0.1:${config.clashApiPort}/version`, {
          signal: AbortSignal.timeout(450)
        });
        if (res.ok) { ready = true; break; }
      } catch { /* retry */ }
      await new Promise((r) => setTimeout(r, 200));
    }

    startupSettled = true;
    this._startupInFlight = false;

    if (!this.child || this.child.exitCode !== null || !ready) {
      const crashed = !this.child || this.child.exitCode !== null;
      const exitCode = child.exitCode;
      const reason = formatSingBoxStartupError({ mode, crashed, exitCode, startLogs, timeoutSec });
      this.lastError = reason;
      this.mode = "monitor";
      this._stopWgWatcher();
      this._stopFallbackWatcher();
      await this.stopChildOnly(mode === "tun");
      await this.restoreSystemProxy(config.routerPort);
      this.onChange?.();
      const err = new Error(reason);
      err.code = crashed ? "SINGBOX_CRASHED" : "SINGBOX_START_TIMEOUT";
      throw err;
    }

    if (mode === "proxy" && manageSystemProxy) {
      if (!this.savedSystemProxy) {
        try {
          const current = await readWindowsSystemProxy();
          if (current.enabled && current.server && !isOurProxyServer(current.server, config.routerPort)) {
            this.savedSystemProxy = { enabled: true, server: current.server };
          } else {
            this.savedSystemProxy = { enabled: false, server: "" };
          }
        } catch {
          this.savedSystemProxy = { enabled: false, server: "" };
        }
      }
      await setWindowsSystemProxy(true, `127.0.0.1:${config.routerPort}`);
      this.appendLog(
        DISABLE_SYSTEM_PROXY
          ? `Windows System Proxy пропущен (изолированный режим, 127.0.0.1:${config.routerPort})`
          : `Windows System Proxy -> 127.0.0.1:${config.routerPort}`
      );
    } else if (mode === "tun") {
      // Leaving proxy mode into TUN mode: always ensure our System Proxy is cleared so apps route cleanly through TUN
      await this.restoreSystemProxy(config.routerPort);
    }

    this._engineStartedAt = Date.now();
    this._bumpFallbackGen();
    this._fallbackStates.clear();

    // Preserve active fallback targets across config/WireGuard reloads (including autoRecover: false!)
    for (const prev of preservedFallbacks) {
      const slot = (config.slots || []).find((s) => s.id === prev.slotId);
      if (!slot || !slot.fallback?.enabled) continue;
      const { primaryNodeTag, ownTag, slotTag, steps } = this._resolveFallbackSteps(config, slot);
      if (!primaryNodeTag) continue;
      const matchIdx = steps.findIndex(
        (x) => x.kind === prev.activeTargetKind && x.ref === prev.activeTargetRef
      );
      if (matchIdx < 0) continue;
      const step = steps[matchIdx];
      const ok = await this._applySlotRouteLive(config.clashApiPort, {
        slotTag,
        ownTag,
        outerTag: step.outerTag,
        innerTag: step.innerTag
      });
      if (ok) {
        const restored = this._ensureFallbackState(slot.id);
        restored.activeStepIdx = matchIdx;
        restored.activeLabel = step.label;
        restored.activeTargetKind = step.kind;
        restored.activeTargetRef = step.ref;
        restored.primaryHealthy = false;
        restored.primaryOkCount = prev.primaryOkCount || 0;
        restored.lastSwitchAt = prev.lastSwitchAt || Date.now();
        restored.lastSwitchReason = prev.lastSwitchReason || "Сохранено после перезагрузки";
        this.appendLog(`Авто-резерв [${slot.name}]: сохранён активный резерв «${step.label}» после reload`);
      }
    }

    this._startWgWatcher({ initialNetIfSig: mode === "tun" ? null : preStartNetIfSig });
    this._startFallbackWatcher();
    this.onChange?.();
    return this.getStatus();
  }

  async reloadIfActive(config) {
    return this._enqueue(async () => {
      if (this.mode === "monitor") return this.getStatus();
      return this._startUnlocked(config, this.mode, { manageSystemProxy: this.mode === "proxy", preserveFallback: true });
    });
  }

  /**
   * Smart config update:
   *  - Non-network changes -> update activeConfig only (0 restarts, 0 dropped sockets)
   *  - Live-switchable route changes (app cables, port routes, defaultTarget, Split<->Global, globalSlotId, slot server)
   *    -> apply via Clash API without restarting sing-box, tearing down ONLY the affected app/slot sockets!
   *  - Structural changes (or if Clash API fails) -> fall back to full sing-box reload.
   */
  async applyConfigChange(prevConfig, nextConfig) {
    return this._enqueue(async () => {
      if (this.mode === "monitor" || !this.child || this.child.exitCode !== null) {
        this.activeConfig = nextConfig;
        return { ok: true, live: false, reloaded: false, closed: 0, router: this.getStatus() };
      }

      const baseline = this.activeConfig || prevConfig;
      const diff = classifyConfigDiff(baseline, nextConfig);

      if (diff.kind === "none") {
        this.activeConfig = nextConfig;
        this._startFallbackWatcher();
        return { ok: true, live: true, reloaded: false, closed: 0, router: this.getStatus() };
      }

      if (diff.kind === "live") {
        const liveRes = await this._applyLiveOpsUnlocked(baseline, nextConfig, diff.liveOps);
        if (liveRes.ok) {
          this.activeConfig = nextConfig;
          this._startFallbackWatcher();
          this.onChange?.();
          return {
            ok: true,
            live: true,
            reloaded: false,
            closed: liveRes.closed,
            router: this.getStatus()
          };
        }
        this.appendLog("Живое переключение через Clash API не удалось — выполняю перезапуск sing-box");
      }

      await this._startUnlocked(nextConfig, this.mode, {
        manageSystemProxy: this.mode === "proxy",
        preserveFallback: true
      });
      return { ok: true, live: false, reloaded: true, closed: 0, router: this.getStatus() };
    });
  }

  async _applyLiveOpsUnlocked(prevConfig, nextConfig, ops) {
    const clashPort = nextConfig.clashApiPort;
    const ctx = this._buildLiveRoutingContext(nextConfig);
    const selectorUpdates = [];

    // 1. Slot server switches (if changed through config:save)
    const slotServerUpdates = [];
    for (const ch of ops.changedSlotServers) {
      const slot = (nextConfig.slots || []).find((s) => s.id === ch.slotId);
      if (!slot) return { ok: false, closed: 0 };
      const primaryNodeTag = this._resolvePrimaryNodeTag(nextConfig, slot);
      if (!primaryNodeTag) return { ok: false, closed: 0 };
      slotServerUpdates.push({
        slotId: slot.id,
        slotTag: getSlotTag(slot.id),
        ownTag: getSlotOwnTag(slot.id),
        innerTag: primaryNodeTag
      });
    }

    // 2. Global slot selector updates
    if (ops.globalSlotChanged || (ops.routingModeChanged && ops.nextRoutingMode === "global")) {
      const globalTarget = ops.nextGlobalSlotId ? `slot:${ops.nextGlobalSlotId}` : "direct";
      selectorUpdates.push(
        [ROUTE_GLOBAL_TAG, resolveLiveRouteCandidate(globalTarget, ctx)],
        [ROUTE_GLOBAL_TOR_TAG, resolveLiveRouteCandidate(globalTarget, { ...ctx, isTorrentProcess: true })]
      );
    }

    // 3. Default target ("Остальной трафик") selector updates
    if (ops.defaultTargetChanged) {
      const defTarget = ops.nextDefaultTarget || "direct";
      selectorUpdates.push(
        [ROUTE_DEFAULT_TAG, resolveLiveRouteCandidate(defTarget, ctx)],
        [ROUTE_DEFAULT_TOR_TAG, resolveLiveRouteCandidate(defTarget, { ...ctx, isTorrentProcess: true })]
      );
    }

    // 4. Per-app route selector updates
    const changedAppTags = new Set();
    for (const { app, nextTarget } of ops.changedApps) {
      if (!buildAppMatcher(app)) continue;
      const appProcs = (app.processes || []).map((p) => String(p || "").trim()).filter(Boolean);
      const torrentProcs = appProcs.filter((p) => TORRENT_CLIENT_PROCESSES_LOWER.has(p.toLowerCase()));
      const isAllTorrent = appProcs.length > 0 && torrentProcs.length === appProcs.length;
      const hasMixedTorrent = torrentProcs.length > 0 && torrentProcs.length < appProcs.length;

      const appTag = getAppRouteTag(app.id);
      selectorUpdates.push([
        appTag,
        resolveLiveRouteCandidate(nextTarget, { ...ctx, isTorrentProcess: isAllTorrent })
      ]);
      changedAppTags.add(appTag);

      if (hasMixedTorrent) {
        const appTorTag = getAppTorrentRouteTag(app.id);
        selectorUpdates.push([
          appTorTag,
          resolveLiveRouteCandidate(nextTarget, { ...ctx, isTorrentProcess: true })
        ]);
        changedAppTags.add(appTorTag);
      }
    }

    // 5. Per-app port route selector updates
    const changedPortTags = new Set();
    for (const { app, port, nextTarget } of ops.changedPortRoutes) {
      if (!buildAppMatcher(app)) continue;
      const appProcs = (app.processes || []).map((p) => String(p || "").trim()).filter(Boolean);
      const torrentProcs = appProcs.filter((p) => TORRENT_CLIENT_PROCESSES_LOWER.has(p.toLowerCase()));
      const isAllTorrent = appProcs.length > 0 && torrentProcs.length === appProcs.length;
      const hasMixedTorrent = torrentProcs.length > 0 && torrentProcs.length < appProcs.length;

      const prTag = getAppPortRouteTag(app.id, port);
      selectorUpdates.push([
        prTag,
        resolveLiveRouteCandidate(nextTarget, { ...ctx, isTorrentProcess: isAllTorrent, directSlotTagOnly: true })
      ]);
      changedPortTags.add(prTag);

      if (!isAllTorrent) {
        const prTorTag = getAppPortTorrentRouteTag(app.id, port);
        selectorUpdates.push([
          prTorTag,
          resolveLiveRouteCandidate(nextTarget, { ...ctx, isTorrentProcess: true, directSlotTagOnly: true })
        ]);
        changedPortTags.add(prTorTag);
      }
    }

    // Apply slot server switches first
    for (const u of slotServerUpdates) {
      this._bumpFallbackGen(u.slotId);
      const ok = await this._withSlotFallbackLock(u.slotId, async () => {
        const applied = await this._applySlotRouteLive(clashPort, {
          slotTag: u.slotTag,
          ownTag: u.ownTag,
          outerTag: u.ownTag,
          innerTag: u.innerTag
        });
        if (applied && this._fallbackStates.has(u.slotId)) {
          const st = this._fallbackStates.get(u.slotId);
          st.activeStepIdx = -1;
          st.activeLabel = null;
          st.activeTargetKind = "primary";
          st.activeTargetRef = null;
          st.failCount = 0;
          st.primaryOkCount = 0;
          st.lastError = null;
        }
        return applied;
      });
      if (!ok) return { ok: false, closed: 0 };
    }

    // Apply all selector updates in parallel
    if (selectorUpdates.length > 0) {
      const results = await Promise.all(
        selectorUpdates.map(([selTag, targetTag]) => this._putSelector(clashPort, selTag, targetTag))
      );
      if (results.some((ok) => !ok)) return { ok: false, closed: 0 };
    }

    // Apply clash_mode switch (Split <-> Global)
    if (ops.routingModeChanged) {
      const modeOk = await this._patchClashMode(clashPort, ops.nextRoutingMode);
      if (!modeOk) return { ok: false, closed: 0 };
    }

    // Selectively close ONLY the connections whose effective route actually changed!
    const exactCloseTags = new Set();
    for (const u of slotServerUpdates) {
      exactCloseTags.add(u.slotTag);
      exactCloseTags.add(u.ownTag);
    }
    if (ops.nextRoutingMode === "split") {
      for (const t of changedAppTags) exactCloseTags.add(t);
      for (const t of changedPortTags) exactCloseTags.add(t);
      if (ops.defaultTargetChanged) {
        exactCloseTags.add(ROUTE_DEFAULT_TAG);
        exactCloseTags.add(ROUTE_DEFAULT_TOR_TAG);
      }
    }
    if (!ops.routingModeChanged && ops.nextRoutingMode === "global" && ops.globalSlotChanged) {
      exactCloseTags.add(ROUTE_GLOBAL_TAG);
      exactCloseTags.add(ROUTE_GLOBAL_TOR_TAG);
    }

    const closed = await this._closeConnectionsMatching((c) => {
      const chains = c.chains || [];
      if (chains.some((t) => exactCloseTags.has(t))) return true;

      if (ops.routingModeChanged) {
        const typeStr = String(c.metadata?.type || "");
        // Dedicated per-slot local ports (internal or external) and test-in probes are unaffected by Split <-> Global
        if (typeStr.startsWith("mixed/in-slot-") || typeStr.startsWith("mixed/test-in")) return false;

        const host = c.metadata?.host || c.metadata?.destinationIP || "";
        const proc = c.metadata?.processPath || c.metadata?.process || "";
        const port = c.metadata?.destinationPort ? Number(c.metadata.destinationPort) : null;
        const network = c.metadata?.network || "";
        const prevEval = evaluateProbe(prevConfig, { address: host, processName: proc, port, network });
        const nextEval = evaluateProbe(nextConfig, { address: host, processName: proc, port, network });
        return prevEval.target !== nextEval.target;
      }

      return false;
    });

    const summaryParts = [];
    if (ops.routingModeChanged) {
      summaryParts.push(ops.nextRoutingMode === "global" ? "режим Глобально" : "режим По правилам");
    }
    if (ops.globalSlotChanged && ops.nextRoutingMode === "global") {
      const sl = (nextConfig.slots || []).find((s) => s.id === ops.nextGlobalSlotId);
      summaryParts.push(`глобальный VPN → ${sl?.name || "Напрямую"}`);
    }
    for (const { app } of ops.changedApps) {
      summaryParts.push(`«${app.name}»`);
    }
    for (const { app, port } of ops.changedPortRoutes) {
      summaryParts.push(`«${app.name}» :${port}`);
    }
    if (ops.defaultTargetChanged) {
      summaryParts.push("Остальной трафик");
    }
    for (const u of slotServerUpdates) {
      summaryParts.push(`сервер слота ${u.slotId}`);
    }
    const label = summaryParts.length ? summaryParts.join(", ") : "маршрут";
    this.appendLog(`Переключено без перезапуска (${label}, сброшено сокетов: ${closed})`);
    return { ok: true, closed };
  }

  /**
   * Instant zero-downtime server switch inside an active VPN slot via Clash API selector!
   * Closes ONLY active connections routed through that slot so unrelated apps/slots stay intact.
   */
  async switchSlotServerLive(config, slotId, serverId) {
    if (!this.child || this.mode === "monitor") return { live: false };
    const slot = (config.slots || []).find((s) => s.id === slotId);
    if (!slot) return { live: false };
    const src = (config.sources || []).find((s) => s.id === slot.sourceId);
    const enabledServers = (src?.servers || []).filter((s) => !s.disabled);
    if (!src || !enabledServers.length) return { live: false };
    if (serverId !== "__auto__" && !enabledServers.some((s) => s.id === serverId)) return { live: false };

    const slotTag = getSlotTag(slotId);
    const ownTag = getSlotOwnTag(slotId);
    const targetTag = serverId === "__auto__"
      ? (enabledServers.length > 1 ? getAutoTag(src.id) : getNodeTag(src.id, enabledServers[0].id))
      : getNodeTag(src.id, serverId);

    this._bumpFallbackGen(slotId);
    return this._withSlotFallbackLock(slotId, async () => {
      try {
        const applied = await this._applySlotRouteLive(config.clashApiPort, {
          slotTag,
          ownTag,
          outerTag: ownTag,
          innerTag: targetTag
        });
        if (applied) {
          this.activeConfig = config;
          // Reset any active fallback state since user explicitly chose a new primary server
          if (this._fallbackStates.has(slotId)) {
            const st = this._fallbackStates.get(slotId);
            st.activeStepIdx = -1;
            st.activeLabel = null;
            st.activeTargetKind = "primary";
            st.activeTargetRef = null;
            st.failCount = 0;
            st.primaryOkCount = 0;
            st.lastError = null;
          }
          const closed = await this._closeSlotConnections([slotTag, ownTag]);
          this.appendLog(`Слот "${slot.name}" -> сервер переключён мгновенно (${targetTag}, сброшено сокетов: ${closed})`);
          this.onChange?.();
          return { live: true, closed };
        }
      } catch { /* handled by caller */ }
      return { live: false };
    });
  }

  /**
   * Runs a callback with a live Clash API + test-in proxy.
   * If sing-box is already running, reuses it directly; if stopped (monitor), spins up a clean ephemeral
   * test-only sing-box instance (no TUN, no System Proxy) on free ports and terminates it immediately after!
   */
  async withTestRuntime(config, fn, buildOverrides = {}) {
    if (this.child && this.child.exitCode === null && this.mode !== "monitor") {
      return fn({
        clashApiPort: config.clashApiPort,
        testProxyPort: config.testProxyPort || (config.routerPort + 1)
      });
    }

    if (!existsSync(config.singBoxPath)) {
      throw new Error(`Не найден sing-box.exe: ${config.singBoxPath}`);
    }

    const ephemeralClashPort = await getFreeTcpPort();
    const ephemeralProxyPort = await getFreeTcpPort();
    const testConfigFile = join(DATA_DIR, `singbox-test-${ephemeralClashPort}.json`);
    const sbConfig = buildSingBoxConfig(config, "test", null, {
      ...buildOverrides,
      clashApiPort: ephemeralClashPort,
      testProxyPort: ephemeralProxyPort
    });
    await mkdir(DATA_DIR, { recursive: true });
    await writeFile(testConfigFile, JSON.stringify(sbConfig, null, 2) + "\n", "utf8");

    const tempChild = spawn(config.singBoxPath, ["run", "-c", testConfigFile], {
      cwd: DATA_DIR,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    const onAbort = () => {
      try { tempChild.kill(); } catch { /* ignore */ }
    };
    const abortSignal = buildOverrides.signal || null;
    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
        await unlink(testConfigFile).catch(() => {});
        throw new Error("Проверка остановлена");
      }
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const deadline = Date.now() + 4500;
      let ready = false;
      while (Date.now() < deadline) {
        if (abortSignal?.aborted) throw new Error("Проверка остановлена");
        if (tempChild.exitCode !== null) break;
        try {
          const r = await fetch(`http://127.0.0.1:${ephemeralClashPort}/version`, {
            signal: AbortSignal.timeout(300)
          });
          if (r.ok) { ready = true; break; }
        } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, 120));
      }
      if (!ready) throw new Error("Не удалось запустить временный тест-раннер sing-box");
      if (!buildOverrides.skipUrltestWarmup && sbConfig.outbounds?.some((o) => o.type === "urltest")) {
        await new Promise((r) => setTimeout(r, 950));
      }
      return await fn({ clashApiPort: ephemeralClashPort, testProxyPort: ephemeralProxyPort });
    } finally {
      if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
      try { tempChild.kill(); } catch { /* ignore */ }
      await unlink(testConfigFile).catch(() => {});
    }
  }

  /**
   * Real end-to-end RTT ping of servers in a VPN source via Clash API /proxies/:tag/delay.
   * When `onlyServerIds` is provided, probes ONLY those servers (saving quota on excluded LTE nodes!).
   */
  async pingSourceServers(config, sourceId, { onlyServerIds = null } = {}) {
    const src = (config.sources || []).find((s) => s.id === sourceId);
    const enabledServers = (src?.servers || []).filter((s) => !s.disabled);
    if (!src || !enabledServers.length) return {};

    const filterSet = onlyServerIds instanceof Set
      ? onlyServerIds
      : (Array.isArray(onlyServerIds) ? new Set(onlyServerIds.map(String)) : null);
    const targetServers = filterSet
      ? enabledServers.filter((s) => filterSet.has(s.id))
      : [...enabledServers];
    if (targetServers.length === 0) return {};

    // When stopped (monitor mode), pass a pruned config with ONLY this source (and target servers) and no auto urltest flood
    const prunedSrc = filterSet ? { ...src, servers: targetServers } : src;
    const prunedConfig = { ...config, sources: [prunedSrc], slots: [] };
    const isMonitor = this.mode === "monitor";
    const runtimeConfig = isMonitor ? prunedConfig : config;
    const buildOverrides = isMonitor ? { skipAutoUrltest: true } : {};
    // Compile tag map from the EXACT runtimeConfig used by sing-box so sub-* indices match live outbounds!
    const { sourceNodeTags } = compileVpnOutbounds(runtimeConfig, { skipAutoUrltest: isMonitor });
    const subTagsByServer = sourceNodeTags.get(src.id)?.subTagsByServer || new Map();

    const delayTimeoutMs = 7000;
    const probeDelay = async (clashApiPort, tag) => {
      try {
        const url = `http://127.0.0.1:${clashApiPort}/proxies/${encodeURIComponent(tag)}/delay?url=${encodeURIComponent("https://www.gstatic.com/generate_204")}&timeout=${delayTimeoutMs}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(delayTimeoutMs + 1500) });
        const body = await res.json().catch(() => ({}));
        if (res.ok && Number.isFinite(Number(body.delay)) && Number(body.delay) > 0) {
          return { ok: true, ms: Number(body.delay), testedAt: Date.now() };
        }
        return { ok: false, error: body.message || `HTTP ${res.status}`, testedAt: Date.now() };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "timeout", testedAt: Date.now() };
      }
    };

    return this.withTestRuntime(runtimeConfig, async ({ clashApiPort }) => {
      const results = {};
      const concurrency = 6;
      const queue = [...targetServers];

      const worker = async () => {
        while (queue.length > 0) {
          const srv = queue.shift();
          if (!srv) break;
          const nodeTag = getNodeTag(src.id, srv.id);
          let res = await probeDelay(clashApiPort, nodeTag);
          if (!res.ok && (srv.outbounds || []).length > 1) {
            const firstSubTag = subTagsByServer.get(srv.id)?.[0];
            if (firstSubTag && firstSubTag !== nodeTag) {
              const fallbackRes = await probeDelay(clashApiPort, firstSubTag);
              if (fallbackRes.ok) res = fallbackRes;
            }
          }
          results[srv.id] = res;
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
      return results;
    }, buildOverrides);
  }

  async killOrphanedSingBox(clashApiPort) {
    try {
      const res = await fetch(`http://127.0.0.1:${clashApiPort}/version`, {
        signal: AbortSignal.timeout(350)
      });
      if (!res.ok) return;
      const { stdout } = await execFileAsync("netstat.exe", ["-ano", "-p", "TCP"], { timeout: 3000 });
      const re = new RegExp(`127\\.0\\.0\\.1:${clashApiPort}\\s+\\S+\\s+LISTENING\\s+(\\d+)`);
      const m = stdout.match(re);
      if (m) {
        const pid = Number(m[1]);
        if (Number.isFinite(pid) && pid > 0) {
          this.appendLog(`Очистка зависшего sing-box (PID ${pid})`);
          await execFileAsync("taskkill.exe", ["/F", "/PID", String(pid)], { timeout: 3000 }).catch(() => {});
          await new Promise((r) => setTimeout(r, 450));
        }
      }
    } catch { /* free */ }
  }

  async stopChildOnly(waitForTun = false) {
    if (!this.child) return;
    const old = this.child;
    this.child = null;
    const exited = new Promise((resolve) => {
      if (old.exitCode !== null) return resolve();
      old.once("exit", () => resolve());
      setTimeout(resolve, 2500);
    });
    try { old.kill(); } catch { /* ignore */ }
    const escalate = setTimeout(() => {
      if (old.exitCode === null && old.pid) {
        execFileAsync("taskkill.exe", ["/F", "/PID", String(old.pid)], { timeout: 2500 }).catch(() => {});
      }
    }, 900);
    await exited;
    clearTimeout(escalate);
    await new Promise((r) => setTimeout(r, waitForTun ? 700 : 150));
  }

  async restoreSystemProxy(routerPort = this.activeConfig?.routerPort || 10800) {
    const prev = this.savedSystemProxy;
    this.savedSystemProxy = null;
    if (DISABLE_SYSTEM_PROXY) return;
    try {
      if (prev) {
        if (prev.enabled && prev.server && !isOurProxyServer(prev.server, routerPort)) {
          const alive = await isLoopbackProxyAlive(prev.server);
          if (alive) {
            await setWindowsSystemProxy(true, prev.server);
            this.appendLog(`Восстановлен System Proxy: ${prev.server}`);
            return;
          }
          await setWindowsSystemProxy(false, "");
          this.appendLog(`Прежний прокси (${prev.server}) не запущен — System Proxy выключен`);
          return;
        }
        await setWindowsSystemProxy(false, "");
        this.appendLog("System Proxy выключен");
        return;
      }

      // Fallback safety: even if savedSystemProxy wasn't captured, never leave our own dead routerPort enabled!
      const current = await readWindowsSystemProxy();
      if (current.enabled && isOurProxyServer(current.server, routerPort)) {
        await setWindowsSystemProxy(false, "");
        this.appendLog(`Очищен зависший System Proxy (${current.server}) -> выкл`);
      }
    } catch { /* ignore */ }
  }

  async stop() {
    return this._enqueue(() => this._stopUnlocked());
  }

  async _stopUnlocked() {
    this._stopWgWatcher();
    this._stopFallbackWatcher();
    this._bumpFallbackGen();
    this._fallbackStates.clear();
    const wasTun = this.mode === "tun";
    this.mode = "monitor";
    this._wgRouteSig = "";
    await this.stopChildOnly(wasTun);
    await this.restoreSystemProxy();
    this.onChange?.();
    return this.getStatus();
  }

  async getLiveConnections() {
    const rawConns = await this._getRawLiveConnections();
    if (rawConns.length === 0) return [];

    const internalHopTargets = new Map(); // `in-slot-...|host:port` -> "direct" | slotTag
    const visibleConns = [];

    for (const c of rawConns) {
      const proc = c.metadata?.process || c.metadata?.processPath?.split(/[\\/]/).pop() || "unknown";
      const typeStr = String(c.metadata?.type || "");
      const isInternalHop = typeStr.startsWith("mixed/in-slot-") && proc.toLowerCase() === "sing-box.exe";
      if (isInternalHop) {
        const inTag = typeStr.slice("mixed/".length);
        const destHost = c.metadata?.host || c.metadata?.destinationIP || "";
        const destPort = c.metadata?.destinationPort || "";
        const destNet = c.metadata?.network || "tcp";
        const key = `${inTag}|${destNet}|${destHost}:${destPort}`;
        const chains = c.chains || [];
        const slotTag = chains.find((t) => t.startsWith("slot-")) || "direct";
        internalHopTargets.set(key, slotTag);
      } else {
        visibleConns.push({ raw: c, proc });
      }
    }

    return visibleConns.map(({ raw: c, proc }) => {
      const chains = c.chains || [];
      const host = c.metadata?.host || c.metadata?.destinationIP || "?";
      const port = c.metadata?.destinationPort || "";
      const network = c.metadata?.network || "tcp";
      let outbound = "direct";
      const directSlot = chains.find((t) => t.startsWith("slot-"));
      const viaSlot = chains.find((t) => t.startsWith("via-slot-"));
      if (directSlot) {
        outbound = directSlot;
      } else if (viaSlot) {
        const slotTag = viaSlot.slice(4); // "via-slot-xxx" -> "slot-xxx"
        const hopKey = `in-${slotTag}|${network}|${c.metadata?.host || c.metadata?.destinationIP || ""}:${port}`;
        outbound = internalHopTargets.get(hopKey) || slotTag;
      } else if (chains.includes("direct")) {
        outbound = "direct";
      } else {
        outbound = chains.at(-1) || "direct";
      }

      return {
        id: c.id,
        process: proc,
        host,
        port,
        network: c.metadata?.network || "tcp",
        outbound,
        chain: chains,
        rule: c.rule || "",
        upload: c.upload || 0,
        download: c.download || 0,
        start: c.start
      };
    });
  }

  async resetAppConnections(processNames) {
    if (!this.child || !this.activeConfig) return 0;
    const lower = new Set((processNames || []).map((p) => p.toLowerCase()));
    return this._closeConnectionsMatching((c) => {
      const proc = (c.metadata?.process || c.metadata?.processPath?.split(/[\\/]/).pop() || "unknown").toLowerCase();
      const typeStr = String(c.metadata?.type || "");
      if (typeStr.startsWith("mixed/in-slot-") && proc === "sing-box.exe") return false;
      return lower.size === 0 || lower.has(proc);
    });
  }
}
