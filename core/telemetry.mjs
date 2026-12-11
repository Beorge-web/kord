import { execFile } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";
import { getSlotTag } from "./singbox-engine.mjs";

const execFileAsync = promisify(execFile);
const TWITCH_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";

const testResults = new Map();
const pidPathCache = new Map(); // pid -> executablePath (evicted when PID exits)
const recentProcConns = new Map(); // appKey -> Map<"addr:port", entry>
const RECENT_CONN_TTL_MS = 180_000; // keep short-lived login/queue sockets visible for 3 minutes

const OS_SNAPSHOT_CACHE_TTL_MS = 2500;
const SYS_PROXY_CACHE_TTL_MS = 30_000;
let cachedOsSnapshot = null; // { ts, byPid, runningNames, tcpRows }
let inFlightOsSnapshot = null;
let cachedSystemProxy = null; // { ts, value }
let inFlightSystemProxy = null;
let systemProxyGen = 0;

export function invalidateSystemProxyCache() {
  systemProxyGen += 1;
  cachedSystemProxy = null;
  inFlightSystemProxy = null;
}

export function getStoredTests() {
  return Object.fromEntries(testResults.entries());
}

export function clearProcessInspectionHistory(appKey) {
  if (appKey) recentProcConns.delete(appKey);
  else recentProcConns.clear();
}

async function resolveProcessPathsForNames(targetLowerNames, byPid) {
  // Evict dead PIDs from cache
  for (const pid of pidPathCache.keys()) {
    if (!byPid.has(pid)) pidPathCache.delete(pid);
  }
  const missingPids = [];
  for (const [pid, name] of byPid.entries()) {
    if (targetLowerNames.has(name.toLowerCase()) && !pidPathCache.has(pid)) {
      missingPids.push(pid);
    }
  }
  if (missingPids.length === 0) return;

  const filter = missingPids.map((id) => `ProcessId=${id}`).join(" OR ");
  const psCmd = `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { "$($_.ProcessId)|$($_.ExecutablePath)" }`;
  try {
    const { stdout } = await execFileAsync("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psCmd
    ], { timeout: 4500, windowsHide: true });
    for (const line of stdout.split(/\r?\n/)) {
      const idx = line.indexOf("|");
      if (idx <= 0) continue;
      const pid = Number(line.slice(0, idx).trim());
      const exePath = line.slice(idx + 1).trim();
      if (Number.isFinite(pid)) pidPathCache.set(pid, exePath);
    }
  } catch { /* ignore */ }
  for (const pid of missingPids) {
    if (!pidPathCache.has(pid)) pidPathCache.set(pid, "");
  }
}

function getMatchingPidsForApp(app, byPid) {
  const lowerProcs = new Set((app.processes || []).map((x) => String(x).toLowerCase()));
  const inc = app.pathIncludes ? app.pathIncludes.toLowerCase() : null;
  const exc = app.pathExcludes ? app.pathExcludes.toLowerCase() : null;
  const matchedPids = new Set();
  const matchedPaths = new Set();

  for (const [pid, pname] of byPid.entries()) {
    if (!lowerProcs.has(pname.toLowerCase())) continue;
    if (inc || exc) {
      const fullPath = (pidPathCache.get(pid) || "").toLowerCase();
      if (inc && !fullPath.includes(inc)) continue;
      if (exc && fullPath.includes(exc)) continue;
      if (pidPathCache.get(pid)) matchedPaths.add(pidPathCache.get(pid));
    }
    matchedPids.add(pid);
  }
  return { matchedPids, matchedPaths: [...matchedPaths] };
}

export async function checkIsAdmin() {
  try {
    await execFileAsync("net.exe", ["session"], { timeout: 2500, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

// Fast native Windows helpers (~40-80ms total, no PowerShell CLR cold start!)
async function readSystemProxyFast({ forceFresh = false } = {}) {
  const now = Date.now();
  if (!forceFresh && cachedSystemProxy && now - cachedSystemProxy.ts < SYS_PROXY_CACHE_TTL_MS) {
    return cachedSystemProxy.value;
  }
  if (!forceFresh && inFlightSystemProxy) {
    return inFlightSystemProxy;
  }
  const gen = forceFresh ? ++systemProxyGen : systemProxyGen;
  const run = (async () => {
    try {
      const { stdout } = await execFileAsync("reg.exe", [
        "query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"
      ], { timeout: 3000, windowsHide: true });
      const enabledMatch = stdout.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
      const serverMatch = stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
      const enabled = enabledMatch ? parseInt(enabledMatch[1], 16) === 1 : false;
      const server = serverMatch ? serverMatch[1].trim() : "";
      let port = null;
      if (enabled && server) {
        const pm = server.match(/(?:127\.0\.0\.1|localhost):(\d+)/i);
        if (pm) port = Number(pm[1]);
      }
      const value = { enabled, server, port };
      if (gen === systemProxyGen) {
        cachedSystemProxy = { ts: Date.now(), value };
      }
      return value;
    } catch {
      return { enabled: false, server: "", port: null };
    } finally {
      if (inFlightSystemProxy === run) inFlightSystemProxy = null;
    }
  })();
  inFlightSystemProxy = run;
  return run;
}

async function readProcessMapFast() {
  const { stdout } = await execFileAsync("tasklist.exe", ["/FO", "CSV", "/NH"], {
    maxBuffer: 4 * 1024 * 1024,
    timeout: 4000,
    windowsHide: true
  });
  const byPid = new Map();
  const runningNames = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("\"")) continue;
    const parts = line.split("\",\"");
    if (parts.length < 2) continue;
    const name = parts[0].replace(/^"/, "").trim();
    const pid = Number(parts[1].replace(/"/g, "").trim());
    if (name && Number.isFinite(pid)) {
      byPid.set(pid, name);
      runningNames.add(name.toLowerCase());
    }
  }
  return { byPid, runningNames };
}

async function readNetstatFast() {
  const { stdout } = await execFileAsync("netstat.exe", ["-ano", "-p", "TCP"], {
    maxBuffer: 8 * 1024 * 1024,
    timeout: 4000,
    windowsHide: true
  });
  const rows = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("TCP")) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 5) continue;
    const local = splitHostPort(cols[1]);
    const remote = splitHostPort(cols[2]);
    if (!local || !remote) continue;
    rows.push({
      localAddr: local.host,
      localPort: local.port,
      remoteAddr: remote.host,
      remotePort: remote.port,
      state: cols[3],
      pid: Number(cols[4])
    });
  }
  return rows;
}

async function readOsProcessAndTcpSnapshot({ maxAgeMs = 0 } = {}) {
  const now = Date.now();
  if (maxAgeMs > 0 && cachedOsSnapshot && now - cachedOsSnapshot.ts <= maxAgeMs) {
    return cachedOsSnapshot;
  }
  if (inFlightOsSnapshot) {
    return inFlightOsSnapshot;
  }
  const run = (async () => {
    try {
      const [{ byPid, runningNames }, tcpRows] = await Promise.all([
        readProcessMapFast(),
        readNetstatFast()
      ]);
      const snap = { ts: Date.now(), byPid, runningNames, tcpRows };
      cachedOsSnapshot = snap;
      return snap;
    } finally {
      if (inFlightOsSnapshot === run) inFlightOsSnapshot = null;
    }
  })();
  inFlightOsSnapshot = run;
  return run;
}

function splitHostPort(addr) {
  if (!addr) return null;
  if (addr.startsWith("[")) {
    const end = addr.indexOf("]:");
    if (end < 0) return null;
    return { host: addr.slice(1, end), port: Number(addr.slice(end + 2)) };
  }
  const idx = addr.lastIndexOf(":");
  if (idx < 0) return null;
  return { host: addr.slice(0, idx), port: Number(addr.slice(idx + 1)) };
}

export async function collectWindowsSnapshot(config, { serverPingsBySource = {}, forceSystemProxy = false } = {}) {
  const [{ byPid, runningNames, tcpRows }, systemProxy] = await Promise.all([
    readOsProcessAndTcpSnapshot({ maxAgeMs: 0 }),
    readSystemProxyFast({ forceFresh: forceSystemProxy })
  ]);

  const sourcesById = new Map((config.sources || []).map((s) => [s.id, s]));

  const sources = (config.sources || []).map((src) => {
    const allServers = src.servers || [];
    const enabledCount = allServers.filter((s) => !s.disabled).length;
    return {
      id: src.id,
      name: src.name,
      kind: src.kind,
      url: src.url,
      userAgentMode: src.userAgentMode,
      customHwid: src.customHwid,
      lastUpdatedAt: src.lastUpdatedAt,
      meta: src.meta,
      serverCount: allServers.length,
      enabledServerCount: enabledCount,
      servers: allServers.map((s) => ({
        id: s.id,
        name: s.name,
        protocol: s.protocol,
        security: s.security,
        transport: s.transport,
        server: s.server,
        port: s.port,
        disabled: Boolean(s.disabled),
        ping: serverPingsBySource[src.id]?.[s.id] || null
      }))
    };
  });

  const slots = (config.slots || []).map((slot) => {
    const src = sourcesById.get(slot.sourceId);
    const totalServers = (src?.servers || []).length;
    const servers = (src?.servers || []).filter((s) => !s.disabled);
    const online = servers.length > 0;
    const activeSrv = slot.selectedServerId === "__auto__"
      ? null
      : (servers.find((s) => s.id === slot.selectedServerId) || servers[0] || null);
    return {
      id: slot.id,
      target: `slot:${slot.id}`,
      sourceId: slot.sourceId,
      sourceName: src?.name || slot.name,
      sourceKind: src?.kind || "single",
      name: slot.name,
      color: slot.color,
      isCopy: slot.isCopy,
      localPort: slot.localPort ?? null,
      selectedServerId: slot.selectedServerId,
      activeServerName: slot.selectedServerId === "__auto__"
        ? (servers.length > 0 ? `⚡ Авто (${servers.length})` : (totalServers > 0 ? "Все серверы отключены" : "Нет серверов"))
        : (activeSrv?.name || (totalServers > 0 ? "Все серверы отключены" : "Нет серверов")),
      activeProtocol: activeSrv ? activeSrv.protocol : (servers.length > 1 ? "auto" : "offline"),
      serverCount: servers.length,
      online,
      warning: src?.meta?.warning || (!online ? (totalServers > 0 ? "Все серверы отключены" : "Нет доступных серверов") : ""),
      meta: src?.meta || null,
      routing: slot.routing,
      fallback: slot.fallback,
      test: testResults.get(`slot:${slot.id}`) || null
    };
  });

  // Resolve ExecutablePath ONLY for running apps that disambiguate by folder (e.g. multiple apps sharing one .exe name)
  const pathCheckNames = new Set();
  for (const app of config.apps || []) {
    if (app.pathIncludes || app.pathExcludes) {
      for (const proc of app.processes || []) {
        if (runningNames.has(proc.toLowerCase())) pathCheckNames.add(proc.toLowerCase());
      }
    }
  }
  if (pathCheckNames.size > 0) {
    await resolveProcessPathsForNames(pathCheckNames, byPid);
  }

  // Count total outgoing TCP connections per app (path-aware when pathIncludes/pathExcludes are set)
  const apps = (config.apps || []).map((app) => {
    const { matchedPids, matchedPaths } = getMatchingPidsForApp(app, byPid);
    const running = matchedPids.size > 0;
    let totalSockets = 0;
    for (const r of tcpRows) {
      if (r.state !== "ESTABLISHED" && r.state !== "SYN_SENT") continue;
      if (matchedPids.has(r.pid)) totalSockets++;
    }
    return { ...app, running, matchedPaths, totalSockets };
  });

  const runningUserApps = [...runningNames]
    .filter((n) => !/^(svchost|conhost|csrss|smss|wininit|services|lsass|dwm|fontdrvhost|sihost|taskhostw|runtimebroker|searchhost|dllhost|ctfmon|wudfhost|audiodg|spoolsv|wmiprvse|idle|system|registry|memory compression)\.exe$/i.test(n))
    .sort();

  return {
    timestamp: Date.now(),
    systemProxy,
    wireguard: {
      active: runningNames.has("wireguard.exe"),
      name: runningNames.has("wireguard.exe") ? "WireGuard" : null
    },
    sources,
    slots,
    direct: {
      id: "direct",
      target: "direct",
      name: "Напрямую",
      label: "Напрямую (Провайдер / локальная сеть)",
      online: true,
      test: testResults.get("direct") || null
    },
    apps,
    runningUserApps
  };
}

function classifyPortHint(remoteAddr, remotePort, processName, config) {
  const isLocal = remoteAddr === "127.0.0.1" || remoteAddr === "::1";
  if (isLocal) {
    if (remotePort === config?.routerPort) return { tag: "Proxy Router", kind: "router" };
    if (remotePort === config?.testProxyPort) return { tag: "Тест-прокси", kind: "router" };
    return { tag: `Локальный :${remotePort}`, kind: "local" };
  }
  if (remotePort === 443) return { tag: "HTTPS (443)", kind: "web" };
  if (remotePort === 80) return { tag: "HTTP (80)", kind: "web" };
  if (remotePort === 53) return { tag: "DNS (53)", kind: "direct" };
  if (remotePort === 22) return { tag: "SSH (22)", kind: "direct" };
  return { tag: `TCP :${remotePort}`, kind: "direct" };
}

/**
 * Inspect ALL real-time outgoing TCP connections of an app directly from Windows OS,
 * with optional path disambiguation and a 3-minute recent history buffer so
 * brief connection attempts stay visible even after disconnecting.
 */
export async function inspectProcessConnections(appOrProcesses, config, liveSingBoxConns = [], { forceFresh = false } = {}) {
  const appDesc = Array.isArray(appOrProcesses)
    ? { id: appOrProcesses.join(","), processes: appOrProcesses }
    : (appOrProcesses || { id: "unknown", processes: [] });
  const appKey = String(appDesc.id || (appDesc.processes || []).join(","));
  const lowerSet = new Set((appDesc.processes || []).map((p) => String(p).toLowerCase()));
  const { byPid, runningNames, tcpRows } = await readOsProcessAndTcpSnapshot({
    maxAgeMs: forceFresh ? 0 : OS_SNAPSHOT_CACHE_TTL_MS
  });

  if (appDesc.pathIncludes || appDesc.pathExcludes) {
    const needNames = new Set([...lowerSet].filter((n) => runningNames.has(n)));
    if (needNames.size > 0) await resolveProcessPathsForNames(needNames, byPid);
  }
  const { matchedPids, matchedPaths } = getMatchingPidsForApp(appDesc, byPid);

  const now = Date.now();
  let hist = recentProcConns.get(appKey);
  if (!hist) {
    hist = new Map();
    recentProcConns.set(appKey, hist);
  }

  const liveKeys = new Set();
  for (const r of tcpRows) {
    if (r.state === "LISTENING" || r.remotePort === 0 || r.remoteAddr === "0.0.0.0" || r.remoteAddr === "::") continue;
    if (!matchedPids.has(r.pid)) continue;
    const pname = byPid.get(r.pid) || "";
    const hint = classifyPortHint(r.remoteAddr, r.remotePort, pname, config);
    const key = `${r.remoteAddr}:${r.remotePort}`;
    liveKeys.add(key);
    hist.set(key, {
      source: "os",
      process: pname,
      pid: r.pid,
      localAddr: `${r.localAddr}:${r.localPort}`,
      remoteAddr: r.remoteAddr,
      remotePort: r.remotePort,
      state: r.state,
      hint: hint.tag,
      hintKind: hint.kind,
      live: true,
      lastSeenAt: now
    });
  }

  const osConnections = [];
  for (const [key, item] of hist.entries()) {
    if (!liveKeys.has(key)) {
      const ageMs = now - item.lastSeenAt;
      if (ageMs > RECENT_CONN_TTL_MS) {
        hist.delete(key);
        continue;
      }
      osConnections.push({ ...item, live: false, closedAgoSec: Math.max(1, Math.round(ageMs / 1000)) });
    } else {
      osConnections.push(item);
    }
  }

  osConnections.sort((a, b) => {
    const score = (x) => (x.live ? 0 : 10) + (x.state === "ESTABLISHED" ? 0 : 1);
    return score(a) - score(b) || b.lastSeenAt - a.lastSeenAt || a.remotePort - b.remotePort;
  });

  const routerConnections = (liveSingBoxConns || []).filter((c) => lowerSet.has(String(c.process).toLowerCase()));
  return { timestamp: now, matchedPaths, osConnections, routerConnections };
}

function buildCurlProxyArgs(target, testProxyPort) {
  if (target === "direct") return ["--noproxy", "*", "-4"];
  if (typeof target === "string" && target.startsWith("slot:")) {
    if (!testProxyPort) {
      throw new Error("Не указан testProxyPort для проверки VPN-слота");
    }
    const slotTag = getSlotTag(target.slice(5));
    return ["-x", `http://${slotTag}:1@127.0.0.1:${testProxyPort}`];
  }
  return ["-x", `http://${target}`];
}

async function curlMetrics(url, { target = "direct", testProxyPort = null, method = "GET", headers = [], body = null, nullOut = false, timeout = 12 } = {}) {
  const args = ["-sS", "--max-time", String(timeout), ...buildCurlProxyArgs(target, testProxyPort)];
  if (method !== "GET") args.push("-X", method);
  for (const h of headers) args.push("-H", h);
  if (body !== null) args.push("--data-raw", body);
  if (nullOut) args.push("-o", "NUL");
  args.push("-w", "\n__M__%{http_code} %{time_appconnect} %{time_starttransfer} %{time_total} %{size_download} %{speed_download}", url);
  const { stdout } = await execFileAsync("curl.exe", args, { maxBuffer: 12 * 1024 * 1024, timeout: (timeout + 3) * 1000 });
  const idx = stdout.lastIndexOf("\n__M__");
  const text = idx >= 0 ? stdout.slice(0, idx) : "";
  const p = (idx >= 0 ? stdout.slice(idx + 6) : stdout).trim().split(" ");
  return {
    text,
    code: Number(p[0]),
    tlsMs: Math.round(Number(p[1]) * 1000),
    ttfbMs: Math.round(Number(p[2]) * 1000),
    totalMs: Math.round(Number(p[3]) * 1000),
    bytes: Number(p[4]),
    kbps: Math.round((Number(p[5]) * 8) / 1000)
  };
}

function parseTrace(text) {
  const map = {};
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) map[line.slice(0, eq)] = line.slice(eq + 1);
  }
  const ip = map.ip || "";
  const maskedIp = ip.includes(".")
    ? ip.replace(/^(\d+\.\d+)\.\d+\.\d+$/, "$1.x.x")
    : ip.includes(":")
      ? ip.split(":").slice(0, 3).join(":") + "::…"
      : "—";
  return { loc: map.loc || "?", colo: map.colo || "?", ipPrefix: maskedIp };
}

function recordTest(target, patch) {
  const prev = testResults.get(target) || {};
  const next = { ...prev, ...patch, updatedAt: Date.now() };
  testResults.set(target, next);
  return next;
}

export async function runPingTest(target, { testProxyPort } = {}) {
  try {
    const tr = await curlMetrics("https://www.cloudflare.com/cdn-cgi/trace", { target, testProxyPort, timeout: 10 });
    if (tr.code < 200 || tr.code >= 400) throw new Error(`HTTP ${tr.code}`);
    const trace = parseTrace(tr.text);
    let mbps = null;
    try {
      const sp = await curlMetrics("https://speed.cloudflare.com/__down?bytes=1500000", { target, testProxyPort, nullOut: true, timeout: 12 });
      if (sp.code === 200 && sp.bytes > 0) mbps = Number((sp.kbps / 1000).toFixed(1));
    } catch { /* optional */ }
    return recordTest(target, {
      ping: { ok: true, ...trace, tlsMs: tr.tlsMs, ttfbMs: tr.ttfbMs, mbps, testedAt: Date.now() }
    });
  } catch (err) {
    return recordTest(target, {
      ping: { ok: false, error: err instanceof Error ? err.message.split(/\r?\n/)[0].slice(0, 100) : "Ошибка", testedAt: Date.now() }
    });
  }
}

export async function runTwitchTest(target, { testProxyPort } = {}) {
  try {
    const listRes = await curlMetrics("https://gql.twitch.tv/gql", {
      target, testProxyPort, method: "POST",
      headers: [`Client-Id: ${TWITCH_CLIENT_ID}`, "Content-Type: application/json"],
      body: JSON.stringify({ query: "{ streams(first: 3) { edges { node { broadcaster { login } } } } }" }),
      timeout: 10
    });
    const channel = JSON.parse(listRes.text)?.data?.streams?.edges?.[0]?.node?.broadcaster?.login || "ohnepixel";
    const tokRes = await curlMetrics("https://gql.twitch.tv/gql", {
      target, testProxyPort, method: "POST",
      headers: [`Client-Id: ${TWITCH_CLIENT_ID}`, "Content-Type: application/json"],
      body: JSON.stringify({
        query: `query { streamPlaybackAccessToken(channelName: "${channel}", params: { platform: "web", playerBackend: "mediaplayer", playerType: "site" }) { value signature } }`
      }),
      timeout: 10
    });
    const tok = JSON.parse(tokRes.text)?.data?.streamPlaybackAccessToken;
    if (!tok?.value) throw new Error("Нет токена Twitch");
    const master = await curlMetrics(
      `https://usher.ttvnw.net/api/channel/hls/${channel}.m3u8?allow_source=true&fast_bread=true&p=${Math.floor(Math.random() * 999999)}&player_backend=mediaplayer&playlist_include_framerate=true&sig=${encodeURIComponent(tok.signature)}&token=${encodeURIComponent(tok.value)}`,
      { target, testProxyPort, timeout: 12 }
    );
    const lines = master.text.split(/\r?\n/);
    let best = null;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith("#EXT-X-STREAM-INF:")) {
        const bw = Number(lines[i].match(/BANDWIDTH=(\d+)/)?.[1] || 0);
        const res = lines[i].match(/RESOLUTION=(\d+x\d+)/)?.[1] || "?";
        const url = lines[i + 1]?.trim();
        if (url?.startsWith("http") && (!best || bw > best.bw)) best = { bw, res, url };
      }
    }
    if (!best) throw new Error(`HTTP ${master.code}`);
    const weaver = new URL(best.url).host;
    const media = await curlMetrics(best.url, { target, testProxyPort, timeout: 12 });
    const ml = media.text.split(/\r?\n/);
    const segUrls = [];
    for (let i = 0; i < ml.length; i++) {
      if (ml[i].startsWith("#EXTINF:") && ml[i + 1] && !ml[i + 1].startsWith("#")) {
        segUrls.push(new URL(ml[i + 1].trim(), best.url).href);
      }
    }
    if (!segUrls.length) throw new Error("Нет сегментов");
    const sampleUrls = segUrls.slice(-3);
    const args = ["-sS", "--max-time", "15", ...buildCurlProxyArgs(target, testProxyPort)];
    for (const u of sampleUrls) {
      args.push("-o", "NUL", "-w", "%{http_code} %{time_starttransfer} %{time_total} %{speed_download}\n", u);
    }
    const { stdout } = await execFileAsync("curl.exe", args, { timeout: 20_000 });
    const rows = stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => {
      const p = l.trim().split(" ");
      return { ttfbMs: Math.round(+p[1] * 1000), totalMs: Math.round(+p[2] * 1000), kbps: Math.round((+p[3] * 8) / 1000) };
    });
    const steady = rows.length > 1 ? rows.slice(1) : rows;
    const segMbps = Number((steady.reduce((a, b) => a + b.kbps, 0) / steady.length / 1000).toFixed(1));
    const segTtfbMs = Math.round(steady.reduce((a, b) => a + b.ttfbMs, 0) / steady.length);
    const has1080 = best.res.includes("1920") || best.res.includes("1080") || best.bw >= 5_000_000;
    let verdict = "Отлично (1080p60)";
    if (!has1080) verdict = `Ограничено (${best.res})`;
    else if (segMbps < 10) verdict = "Риск подгрузок";
    else if (media.ttfbMs > 900) verdict = "Высокий пинг плейлиста";

    return recordTest(target, {
      twitch: { ok: true, channel, quality: best.res, has1080, weaver, playlistTtfbMs: media.ttfbMs, segTtfbMs, segMbps, verdict, testedAt: Date.now() }
    });
  } catch (err) {
    return recordTest(target, {
      twitch: { ok: false, error: err instanceof Error ? err.message.split(/\r?\n/)[0].slice(0, 100) : "Ошибка Twitch", testedAt: Date.now() }
    });
  }
}

const RESOURCE_PROBE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

function stripBrackets(host) {
  const s = String(host || "").trim();
  return s.startsWith("[") && s.endsWith("]") ? s.slice(1, -1) : s;
}

function formatUrlHost(host) {
  const clean = stripBrackets(host);
  return net.isIPv6(clean) ? `[${clean}]` : clean;
}

function formatHostPort(host, port) {
  return `${formatUrlHost(host)}:${port}`;
}

export function parseResourceProbeTarget(rawInput) {
  const raw = String(rawInput || "").trim();
  if (!raw) {
    throw new Error("Введите URL, домен или IP для проверки");
  }
  if (/\s/.test(raw)) {
    throw new Error("Адрес не должен содержать пробелы");
  }

  const schemeMatch = raw.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (!["http", "https", "tcp"].includes(scheme)) {
      throw new Error("Поддерживаются только http://, https://, tcp://, домен или IP[:port]");
    }
    let u;
    try {
      u = new URL(raw);
    } catch {
      throw new Error("Некорректный формат URL");
    }
    const host = stripBrackets(u.hostname).toLowerCase();
    if (!host) throw new Error("Не указан хост в адресе");
    const isIp = net.isIP(host) !== 0;

    if (scheme === "tcp") {
      const port = Number(u.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("Для tcp:// укажите порт (например, tcp://1.1.1.1:443)");
      }
      return {
        raw,
        mode: "tcp",
        url: null,
        fallbackUrl: null,
        host,
        port,
        isIp,
        insecure: false,
        displayTarget: `tcp://${formatHostPort(host, port)}`,
        ruleHost: host,
        ruleKind: isIp ? "ip" : "domain"
      };
    }

    const port = u.port ? Number(u.port) : (scheme === "http" ? 80 : 443);
    return {
      raw,
      mode: "http",
      url: u.href,
      fallbackUrl: null,
      host,
      port,
      isIp,
      insecure: scheme === "https" && isIp,
      displayTarget: u.href,
      ruleHost: host,
      ruleKind: isIp ? "ip" : "domain"
    };
  }

  // Bare IPv6 without scheme
  if (net.isIPv6(raw)) {
    const host = raw.toLowerCase();
    return {
      raw,
      mode: "http",
      url: `https://[${host}]/`,
      fallbackUrl: `http://[${host}]/`,
      host,
      port: 443,
      isIp: true,
      insecure: true,
      displayTarget: `[${host}]`,
      ruleHost: host,
      ruleKind: "ip"
    };
  }

  // [IPv6]:port without scheme
  const v6Port = raw.match(/^\[([^\]]+)\]:(\d+)$/);
  if (v6Port && net.isIPv6(v6Port[1])) {
    const host = v6Port[1].toLowerCase();
    const port = Number(v6Port[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Некорректный порт");
    }
    if (port === 80) {
      return {
        raw, mode: "http", url: `http://[${host}]/`, fallbackUrl: null,
        host, port, isIp: true, insecure: false, displayTarget: `http://[${host}]/`,
        ruleHost: host, ruleKind: "ip"
      };
    }
    if (port === 443) {
      return {
        raw, mode: "http", url: `https://[${host}]/`, fallbackUrl: null,
        host, port, isIp: true, insecure: true, displayTarget: `https://[${host}]/`,
        ruleHost: host, ruleKind: "ip"
      };
    }
    return {
      raw, mode: "tcp", url: null, fallbackUrl: null,
      host, port, isIp: true, insecure: false, displayTarget: `tcp://[${host}]:${port}`,
      ruleHost: host, ruleKind: "ip"
    };
  }

  // Detect explicit :port from raw authority before new URL("https://...") normalizes default :443 away
  const rawAuth = raw.split(/[/?#]/)[0];
  let rawExplicitPort = null;
  const rawPortMatch = rawAuth.startsWith("[")
    ? rawAuth.match(/^\[[^\]]+\]:(\d+)$/)
    : rawAuth.match(/:(\d+)$/);
  if (rawPortMatch) {
    const p = Number(rawPortMatch[1]);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new Error("Некорректный порт");
    }
    rawExplicitPort = p;
  }

  const defaultScheme = rawExplicitPort === 80 ? "http" : "https";
  let u;
  try {
    u = new URL(`${defaultScheme}://${raw}`);
  } catch {
    throw new Error("Некорректный адрес — введите URL, домен или IP[:port]");
  }

  const host = stripBrackets(u.hostname).toLowerCase();
  const isIp = net.isIP(host) !== 0;
  if (!host || (!isIp && !host.includes(".") && host !== "localhost")) {
    throw new Error("Введите корректный URL, домен (example.com) или IP-адрес");
  }

  const explicitPort = rawExplicitPort ?? (u.port ? Number(u.port) : null);
  const hasPath = (u.pathname && u.pathname !== "/") || Boolean(u.search);

  const urlHost = formatUrlHost(host);
  if (explicitPort && !hasPath) {
    if (explicitPort === 80) {
      const url = `http://${urlHost}/`;
      return {
        raw, mode: "http", url, fallbackUrl: null,
        host, port: 80, isIp, insecure: false, displayTarget: url,
        ruleHost: host, ruleKind: isIp ? "ip" : "domain"
      };
    }
    if (explicitPort === 443) {
      const url = `https://${urlHost}/`;
      return {
        raw, mode: "http", url, fallbackUrl: null,
        host, port: 443, isIp, insecure: isIp, displayTarget: url,
        ruleHost: host, ruleKind: isIp ? "ip" : "domain"
      };
    }
    return {
      raw, mode: "tcp", url: null, fallbackUrl: null,
      host, port: explicitPort, isIp, insecure: false,
      displayTarget: `tcp://${formatHostPort(host, explicitPort)}`,
      ruleHost: host, ruleKind: isIp ? "ip" : "domain"
    };
  }

  if (isIp && !hasPath) {
    return {
      raw,
      mode: "http",
      url: `https://${urlHost}/`,
      fallbackUrl: `http://${urlHost}/`,
      host,
      port: 443,
      isIp: true,
      insecure: true,
      displayTarget: urlHost,
      ruleHost: host,
      ruleKind: "ip"
    };
  }

  return {
    raw,
    mode: "http",
    url: u.href,
    fallbackUrl: null,
    host,
    port: explicitPort || (defaultScheme === "http" ? 80 : 443),
    isIp,
    insecure: defaultScheme === "https" && isIp,
    displayTarget: u.href,
    ruleHost: host,
    ruleKind: isIp ? "ip" : "domain"
  };
}

function classifyCurlFailure(stderr, exitCode) {
  const msg = String(stderr || "").trim();
  const lower = msg.toLowerCase();
  if (lower.includes("timed out") || exitCode === 28) return "Таймаут";
  if (lower.includes("could not resolve")) return "DNS ошибка";
  if (lower.includes("connection reset") || lower.includes("recv failure") || exitCode === 56) return "Сброс соединения";
  if (lower.includes("ssl") || lower.includes("tls") || lower.includes("certificate") || exitCode === 35 || exitCode === 60) return "Ошибка TLS";
  if (lower.includes("refused") || lower.includes("failed to connect") || exitCode === 7) return "Нет связи";
  if (lower.includes("proxy") || lower.includes("502") || lower.includes("503")) return "Ошибка прокси";
  return "Недоступен";
}

function parseLastHeaderBlock(rawHeaders) {
  const blocks = String(rawHeaders || "")
    .split(/\r?\n\r?\n/)
    .map((b) => b.trim())
    .filter((b) => /^HTTP\/\d/i.test(b));
  const last = blocks.at(-1) || "";
  const headers = {};
  for (const line of last.split(/\r?\n/).slice(1)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim().toLowerCase();
    const v = line.slice(idx + 1).trim();
    headers[k] = v;
  }
  return headers;
}

async function runSingleHttpProbe(url, { outboundTag = "direct", testProxyPort = null, timeoutSec = 8, insecure = false, signal = null } = {}) {
  const args = [
    "-sS",
    "--connect-timeout", String(Math.min(timeoutSec, 6)),
    "--max-time", String(timeoutSec),
    "-L", "--max-redirs", "5",
    "-A", RESOURCE_PROBE_UA,
    "-H", "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "-H", "Accept-Language: ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",
    "-D", "-",
    "-o", "NUL",
    "-w", "\n__M__%{http_code}\t%{time_appconnect}\t%{time_starttransfer}\t%{time_total}\t%{size_download}\t%{url_effective}"
  ];
  if (insecure) args.push("-k");
  if (outboundTag === "direct") {
    args.push("--noproxy", "*");
  } else {
    if (!testProxyPort) throw new Error("Не указан testProxyPort для проверки VPN-конфига");
    args.push("--noproxy", "", "-x", `socks5h://${outboundTag}:1@127.0.0.1:${testProxyPort}`);
  }
  args.push(url);

  const cleanEnv = { ...process.env };
  for (const k of ["NO_PROXY", "no_proxy", "HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) {
    delete cleanEnv[k];
  }

  let stdout = "";
  let stderr = "";
  let exitCode = 0;

  try {
    const res = await execFileAsync("curl.exe", args, {
      env: cleanEnv,
      maxBuffer: 4 * 1024 * 1024,
      timeout: (timeoutSec + 3) * 1000,
      windowsHide: true,
      signal: signal || undefined
    });
    stdout = res.stdout || "";
    stderr = res.stderr || "";
  } catch (err) {
    if (signal?.aborted || err?.name === "AbortError" || err?.code === "ABORT_ERR") {
      return { aborted: true, status: "fail", tier: 4, statusLabel: "Остановлено", error: "Проверка остановлена" };
    }
    stdout = typeof err?.stdout === "string" ? err.stdout : "";
    stderr = typeof err?.stderr === "string" ? err.stderr : (err instanceof Error ? err.message : "");
    exitCode = Number.isFinite(Number(err?.code)) ? Number(err.code) : 1;
  }

  const markerIdx = stdout.lastIndexOf("\n__M__");
  const headerPart = markerIdx >= 0 ? stdout.slice(0, markerIdx) : "";
  const metricsPart = (markerIdx >= 0 ? stdout.slice(markerIdx + 6) : "").trim();
  const cols = metricsPart.split("\t");

  const httpCode = Number(cols[0]) || 0;
  const tlsMs = Number.isFinite(Number(cols[1])) && Number(cols[1]) > 0 ? Math.round(Number(cols[1]) * 1000) : null;
  const ttfbMs = Number.isFinite(Number(cols[2])) && Number(cols[2]) > 0 ? Math.round(Number(cols[2]) * 1000) : null;
  const totalMs = Number.isFinite(Number(cols[3])) && Number(cols[3]) > 0 ? Math.round(Number(cols[3]) * 1000) : null;
  const bytes = Number.isFinite(Number(cols[4])) ? Number(cols[4]) : 0;
  const effectiveUrl = (cols[5] || "").trim() || url;
  const headers = parseLastHeaderBlock(headerPart);
  const cfChallenge = String(headers["cf-mitigated"] || "").toLowerCase().includes("challenge");

  // Defense-in-depth: synthetic proxy 502 with empty body & bare header is a transport error, not origin HTTP 502
  const isSyntheticProxy502 = outboundTag !== "direct" && httpCode === 502 && bytes === 0 && Object.keys(headers).length <= 1;

  // If curl timed out only because body was large/streaming after a valid 2xx/3xx response, treat as working
  const hasValidHttp = !isSyntheticProxy502 && httpCode >= 100 && (exitCode === 0 || (exitCode === 28 && ttfbMs != null && httpCode >= 200 && httpCode < 400));

  if (isSyntheticProxy502) {
    return {
      ok: false,
      status: "fail",
      tier: 4,
      httpCode: null,
      statusLabel: "Ошибка прокси",
      ttfbMs: null,
      tlsMs: null,
      totalMs,
      bytes: 0,
      effectiveUrl: null,
      finalHost: "",
      error: "Proxy 502 Bad Gateway (outbound unreachable)"
    };
  }

  if (hasValidHttp) {
    let status = "http_error";
    let tier = 3;
    let statusLabel = `HTTP ${httpCode}`;

    if (httpCode >= 200 && httpCode < 300) {
      status = "ok";
      tier = 0;
      statusLabel = exitCode === 28 ? `${httpCode} OK (поток)` : (httpCode === 200 ? "200 OK" : `${httpCode} OK`);
    } else if (httpCode >= 300 && httpCode < 400) {
      status = "redirect";
      tier = 1;
      statusLabel = `HTTP ${httpCode}`;
    } else if (httpCode === 403 || httpCode === 451 || httpCode === 429 || httpCode === 401) {
      status = "blocked";
      tier = 2;
      if (cfChallenge) statusLabel = `${httpCode} Cloudflare`;
      else if (httpCode === 451) statusLabel = "451 Геоблок";
      else if (httpCode === 429) statusLabel = "429 Лимит";
      else if (httpCode === 403) statusLabel = "403 Блок";
      else statusLabel = "401 Доступ";
    }

    let finalHost = "";
    try { finalHost = new URL(effectiveUrl).hostname; } catch { /* ignore */ }
    return {
      ok: status === "ok" || status === "redirect",
      status,
      tier,
      httpCode,
      statusLabel,
      ttfbMs: ttfbMs ?? totalMs,
      tlsMs,
      totalMs: totalMs ?? ttfbMs,
      bytes,
      effectiveUrl,
      finalHost,
      error: null
    };
  }

  const firstErr = String(stderr || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || `curl exit ${exitCode}`;
  return {
    ok: false,
    status: "fail",
    tier: 4,
    httpCode: httpCode || null,
    statusLabel: classifyCurlFailure(firstErr, exitCode),
    ttfbMs: null,
    tlsMs: null,
    totalMs,
    bytes: 0,
    effectiveUrl: null,
    finalHost: "",
    error: firstErr.slice(0, 180)
  };
}

function runTcpProbe(host, port, { outboundTag = "direct", testProxyPort = null, timeoutSec = 8, signal = null } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ aborted: true, ok: false, status: "fail", tier: 4, statusLabel: "Остановлено", error: "Проверка остановлена" });
      return;
    }

    const timeoutMs = Math.max(1500, timeoutSec * 1000);
    const startedAt = performance.now();
    let settled = false;
    let socket = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      try { socket?.destroy(); } catch { /* ignore */ }
      resolve(result);
    };

    const onAbort = () => {
      finish({ aborted: true, ok: false, status: "fail", tier: 4, statusLabel: "Остановлено", error: "Проверка остановлена" });
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      finish({ ok: false, status: "fail", tier: 4, httpCode: null, statusLabel: "Таймаут", ttfbMs: null, tlsMs: null, totalMs: timeoutMs, error: `TCP timeout (${timeoutSec}s)` });
    }, timeoutMs);

    if (outboundTag === "direct") {
      socket = net.connect({ host, port });
      socket.once("connect", () => {
        const ms = Math.max(1, Math.round(performance.now() - startedAt));
        finish({ ok: true, status: "ok", tier: 0, httpCode: null, statusLabel: "TCP OK", ttfbMs: ms, tlsMs: null, totalMs: ms, bytes: 0, error: null });
      });
      socket.once("error", (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        finish({ ok: false, status: "fail", tier: 4, httpCode: null, statusLabel: classifyCurlFailure(msg, 7), ttfbMs: null, tlsMs: null, totalMs: Math.round(performance.now() - startedAt), error: msg.slice(0, 180) });
      });
      return;
    }

    if (!testProxyPort) {
      finish({ ok: false, status: "fail", tier: 4, httpCode: null, statusLabel: "Ошибка прокси", error: "Не указан testProxyPort" });
      return;
    }

    // Use SOCKS5 on mixed test-in so sing-box synchronously dials the outbound before replying REP=0x00
    const cleanHost = stripBrackets(host);
    const userBuf = Buffer.from(String(outboundTag), "utf8");
    const passBuf = Buffer.from("1", "utf8");
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(port);

    let addrBuf;
    if (net.isIPv4(cleanHost)) {
      addrBuf = Buffer.concat([Buffer.from([0x01]), Buffer.from(cleanHost.split(".").map(Number))]);
    } else if (net.isIPv6(cleanHost)) {
      const parts = cleanHost.split("::");
      const left = parts[0] ? parts[0].split(":").filter(Boolean) : [];
      const right = parts.length > 1 && parts[1] ? parts[1].split(":").filter(Boolean) : [];
      const missing = Math.max(0, 8 - left.length - right.length);
      const groups = [...left, ...Array(missing).fill("0"), ...right].slice(0, 8);
      const ipBytes = Buffer.alloc(16);
      groups.forEach((g, idx) => ipBytes.writeUInt16BE(parseInt(g, 16) || 0, idx * 2));
      addrBuf = Buffer.concat([Buffer.from([0x04]), ipBytes]);
    } else {
      const hostBytes = Buffer.from(cleanHost, "utf8");
      addrBuf = Buffer.concat([Buffer.from([0x03, hostBytes.length]), hostBytes]);
    }

    let stage = 0;
    let recvBuf = Buffer.alloc(0);

    const socksErrLabel = (rep) => ({
      1: "Нет связи",
      2: "Запрещено",
      3: "Сеть недоступна",
      4: "Хост недоступен",
      5: "Отклонён",
      6: "Таймаут",
      7: "Ошибка прокси",
      8: "Ошибка адреса"
    }[rep] || `SOCKS5 #${rep}`);

    socket = net.connect({ host: "127.0.0.1", port: testProxyPort });
    socket.once("connect", () => {
      socket.write(Buffer.from([0x05, 0x01, 0x02])); // SOCKS5 + username/password auth
    });
    socket.on("data", (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      if (stage === 0) {
        if (recvBuf.length < 2) return;
        const ver = recvBuf[0];
        const method = recvBuf[1];
        recvBuf = recvBuf.subarray(2);
        if (ver !== 0x05 || method !== 0x02) {
          finish({ ok: false, status: "fail", tier: 4, httpCode: null, statusLabel: "Ошибка прокси", ttfbMs: null, tlsMs: null, totalMs: Math.round(performance.now() - startedAt), error: `SOCKS5 auth method rejected (${method})` });
          return;
        }
        stage = 1;
        socket.write(Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]));
      }
      if (stage === 1) {
        if (recvBuf.length < 2) return;
        const status = recvBuf[1];
        recvBuf = recvBuf.subarray(2);
        if (status !== 0x00) {
          finish({ ok: false, status: "fail", tier: 4, httpCode: null, statusLabel: "Ошибка прокси", ttfbMs: null, tlsMs: null, totalMs: Math.round(performance.now() - startedAt), error: `SOCKS5 auth failed (${status})` });
          return;
        }
        stage = 2;
        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]));
      }
      if (stage === 2) {
        if (recvBuf.length < 4) return;
        const rep = recvBuf[1];
        const ms = Math.max(1, Math.round(performance.now() - startedAt));
        if (rep === 0x00) {
          finish({ ok: true, status: "ok", tier: 0, httpCode: null, statusLabel: "TCP OK", ttfbMs: ms, tlsMs: null, totalMs: ms, bytes: 0, error: null });
        } else {
          finish({ ok: false, status: "fail", tier: 4, httpCode: null, statusLabel: socksErrLabel(rep), ttfbMs: null, tlsMs: null, totalMs: ms, error: `SOCKS5 CONNECT failed (REP=${rep})` });
        }
      }
    });
    socket.once("error", (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      finish({ ok: false, status: "fail", tier: 4, httpCode: null, statusLabel: classifyCurlFailure(msg, 7), ttfbMs: null, tlsMs: null, totalMs: Math.round(performance.now() - startedAt), error: msg.slice(0, 180) });
    });
    socket.once("end", () => {
      finish({ ok: false, status: "fail", tier: 4, httpCode: null, statusLabel: "Сброс соединения", ttfbMs: null, tlsMs: null, totalMs: Math.round(performance.now() - startedAt), error: "Connection closed by proxy" });
    });
  });
}

export async function probeResourceThroughOutbound(parsedTarget, { outboundTag = "direct", testProxyPort = null, timeoutSec = 8, signal = null } = {}) {
  if (parsedTarget.mode === "tcp") {
    return runTcpProbe(parsedTarget.host, parsedTarget.port, { outboundTag, testProxyPort, timeoutSec, signal });
  }
  let res = await runSingleHttpProbe(parsedTarget.url, {
    outboundTag,
    testProxyPort,
    timeoutSec,
    insecure: parsedTarget.insecure,
    signal
  });
  if (!res.aborted && res.status === "fail" && parsedTarget.fallbackUrl && !signal?.aborted) {
    const fb = await runSingleHttpProbe(parsedTarget.fallbackUrl, {
      outboundTag,
      testProxyPort,
      timeoutSec,
      insecure: false,
      signal
    });
    if (!fb.aborted && (fb.status !== "fail" || fb.httpCode)) {
      res = fb;
    }
  }
  return res;
}

export function compareResourceProbeResults(a, b) {
  const ta = Number.isFinite(a?.tier) ? a.tier : 5;
  const tb = Number.isFinite(b?.tier) ? b.tier : 5;
  if (ta !== tb) return ta - tb;
  const la = Number.isFinite(a?.ttfbMs) ? a.ttfbMs : (Number.isFinite(a?.totalMs) ? a.totalMs : 1e9);
  const lb = Number.isFinite(b?.ttfbMs) ? b.ttfbMs : (Number.isFinite(b?.totalMs) ? b.totalMs : 1e9);
  if (la !== lb) return la - lb;
  return String(a?.name || "").localeCompare(String(b?.name || ""), "ru");
}
