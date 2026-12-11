#!/usr/bin/env node
/**
 * Reproducible KORD resource benchmark & telemetry monitor (zero external deps).
 *
 * Launches an isolated KORD instance (never touches production Kord.exe / sing-box.exe
 * or Windows System Proxy) and measures steady-state CPU, GPU, RAM, child-process spawns,
 * IPC poll counts, active CSS animations, and Chromium CDP Performance metrics across:
 *   - A1: focused_map_split        (Focused window, Map tab, Proxy mode active cables, Split mode)
 *   - A2: focused_global_inspector (Focused window, Map tab, Global mode + Inspector open on running app)
 *   - B:  unfocused_window         (Visible non-minimized background window, document.hidden === false)
 *   - C:  tray_hidden              (Window hidden to system tray, Proxy mode running in background)
 *
 * Usage:
 *   node scripts/bench-kord.mjs --label baseline --duration 30
 *   node scripts/bench-kord.mjs --label after --duration 30 --compare .tmp-verify-kord/bench/baseline.json
 */

import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import crypto from "node:crypto";
import net from "node:net";
import os from "node:os";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const BENCH_ROOT = join(REPO_ROOT, ".tmp-verify-kord", "bench");
const RUNS_DIR = join(REPO_ROOT, ".tmp-verify-kord", "runs");
const LOGICAL_CPUS = os.cpus().length || 1;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const eq = token.indexOf("=");
    if (eq > 2) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
    } else {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
  }
  return flags;
}

function getFreeTcpPort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

async function allocateDistinctPorts(count) {
  const ports = new Set();
  const forbidden = new Set([10800, 10801, 9095, 10808, 10818]);
  while (ports.size < count) {
    const p = await getFreeTcpPort();
    if (p && !forbidden.has(p)) ports.add(p);
  }
  return [...ports];
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function resolveElectronBinary() {
  const req = createRequire(join(REPO_ROOT, "package.json"));
  const electronPath = req("electron");
  if (typeof electronPath !== "string" || !existsSync(electronPath)) {
    throw new Error(`Local Electron binary not found from ${REPO_ROOT}`);
  }
  return electronPath;
}

class WsJsonRpcClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect(timeoutMs = 5000) {
    return new Promise((resolveConn, rejectConn) => {
      const ws = new WebSocket(this.wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        rejectConn(new Error(`WebSocket timeout: ${this.wsUrl}`));
      }, timeoutMs);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        this.ws = ws;
        resolveConn(this);
      });
      ws.addEventListener("error", (ev) => {
        clearTimeout(timer);
        rejectConn(new Error(`WebSocket error: ${ev?.message || "connection failed"}`));
      });
      ws.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id && this.pending.has(msg.id)) {
            const { resolve: res, reject: rej } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) {
              rej(new Error(`RPC ${msg.error.code || ""}: ${msg.error.message || JSON.stringify(msg.error)}`));
            } else {
              res(msg.result);
            }
          }
        } catch { /* ignore */ }
      });
      ws.addEventListener("close", () => {
        for (const [, { reject: rej }] of this.pending) {
          rej(new Error("WebSocket closed"));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("WebSocket is not open"));
    }
    const id = this.nextId++;
    return new Promise((resolveCmd, rejectCmd) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCmd(new Error(`RPC timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolveCmd(v); },
        reject: (e) => { clearTimeout(timer); rejectCmd(e); }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson(expression, awaitPromise = true) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise,
      includeCommandLineAPI: true
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval failed";
      throw new Error(desc);
    }
    return res.result?.value;
  }

  close() {
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
  }
}

async function fetchJsonTargets(port, timeoutMs = 2000) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} on port ${port}`);
  return res.json();
}

async function connectRendererCdp(cdpPort) {
  const targets = await fetchJsonTargets(cdpPort, 3000);
  const target =
    targets.find((t) => t.type === "page" && /renderer[\\/]+index\.html/i.test(t.url || "")) ||
    targets.find((t) => t.type === "page" && String(t.title || "").includes("KORD")) ||
    targets.find((t) => t.type === "page");
  if (!target?.webSocketDebuggerUrl) {
    throw new Error(`No KORD renderer CDP target on port ${cdpPort}`);
  }
  const client = new WsJsonRpcClient(target.webSocketDebuggerUrl);
  await client.connect();
  await client.send("Performance.enable");
  return client;
}

async function connectMainInspector(inspectPort) {
  const targets = await fetchJsonTargets(inspectPort, 3000);
  const target = targets.find((t) => t.webSocketDebuggerUrl);
  if (!target?.webSocketDebuggerUrl) {
    throw new Error(`No Node inspector target on port ${inspectPort}`);
  }
  const client = new WsJsonRpcClient(target.webSocketDebuggerUrl);
  await client.connect();
  return client;
}

function buildSeedConfig({ routerPort, testProxyPort, clashApiPort }) {
  // Deterministic synthetic config with RFC 5737 TEST-NET VPN nodes and real always-running Windows processes
  return {
    version: 2,
    routerPort,
    testProxyPort,
    clashApiPort,
    routingMode: "split",
    globalSlotId: "slot-bench-de",
    defaultTarget: "direct",
    autostart: {
      startMinimized: false,
      startupMode: "monitor"
    },
    sources: [
      {
        id: "src-bench-1",
        name: "Bench VPN EU",
        kind: "single",
        url: "",
        lastUpdatedAt: Date.now(),
        servers: [
          {
            id: "srv-de-1",
            name: "Bench-DE",
            protocol: "vless",
            security: "none",
            transport: "tcp",
            server: "198.51.100.10",
            port: 443,
            rawUri: "vless://11111111-1111-1111-1111-111111111111@198.51.100.10:443?security=none&type=tcp#Bench-DE",
            outbounds: [
              {
                type: "vless",
                server: "198.51.100.10",
                server_port: 443,
                uuid: "11111111-1111-1111-1111-111111111111"
              }
            ]
          },
          {
            id: "srv-nl-1",
            name: "Bench-NL",
            protocol: "vless",
            security: "none",
            transport: "tcp",
            server: "198.51.100.20",
            port: 443,
            rawUri: "vless://22222222-2222-2222-2222-222222222222@198.51.100.20:443?security=none&type=tcp#Bench-NL",
            outbounds: [
              {
                type: "vless",
                server: "198.51.100.20",
                server_port: 443,
                uuid: "22222222-2222-2222-2222-222222222222"
              }
            ]
          }
        ]
      }
    ],
    slots: [
      {
        id: "slot-bench-de",
        sourceId: "src-bench-1",
        name: "Bench-DE",
        color: "#f08a4b",
        isCopy: false,
        selectedServerId: "srv-de-1"
      },
      {
        id: "slot-bench-nl",
        sourceId: "src-bench-1",
        name: "Bench-NL",
        color: "#4fb3d9",
        isCopy: true,
        selectedServerId: "srv-nl-1"
      }
    ],
    apps: [
      {
        id: "bench-explorer",
        name: "Windows Shell",
        kind: "app",
        processes: ["explorer.exe"],
        target: "slot:slot-bench-de"
      },
      {
        id: "bench-node",
        name: "Node Runtime",
        kind: "app",
        processes: ["node.exe"],
        target: "slot:slot-bench-de"
      },
      {
        id: "bench-electron",
        name: "Electron Host",
        kind: "app",
        processes: ["electron.exe"],
        target: "slot:slot-bench-nl"
      },
      {
        id: "chrome",
        name: "Chrome",
        kind: "app",
        processes: ["chrome.exe"],
        target: "slot:slot-bench-de"
      },
      {
        id: "discord",
        name: "Discord",
        kind: "app",
        processes: ["Discord.exe", "Update.exe"],
        target: "slot:slot-bench-nl"
      },
      {
        id: "telegram",
        name: "Telegram",
        kind: "app",
        processes: ["Telegram.exe"],
        target: "direct"
      }
    ]
  };
}

/**
 * Installs lightweight read-only instrumentation in the isolated KORD main process
 * via Node inspector to count exact child_process spawns & IPC snapshot/inspect calls.
 */
async function installMainProcessInstrumentation(mainInspector) {
  const res = await mainInspector.evalJson(`(() => {
    const req = process.mainModule?.require || globalThis.require;
    if (!req) return { ok: false, error: "require not available in main inspector" };
    const cp = req("node:child_process");
    const path = req("node:path");
    const electron = req("electron");

    if (!globalThis.__kordBench) {
      const state = {
        spawnsByExe: Object.create(null),
        totalSpawns: 0,
        ipcByChannel: Object.create(null),
        startedAt: Date.now()
      };
      globalThis.__kordBench = state;

      const origSpawn = cp.ChildProcess.prototype.spawn;
      cp.ChildProcess.prototype.spawn = function(options) {
        try {
          const rawFile = options?.file || "";
          const exe = path.basename(String(rawFile)).toLowerCase() || "(unknown)";
          state.spawnsByExe[exe] = (state.spawnsByExe[exe] || 0) + 1;
          state.totalSpawns += 1;
        } catch {}
        return origSpawn.apply(this, arguments);
      };

      const handlers = electron.ipcMain?._invokeHandlers;
      if (handlers && typeof handlers.get === "function") {
        for (const ch of ["app:snapshot", "proc:inspect", "app:init", "apps:getIcons"]) {
          const orig = handlers.get(ch);
          if (typeof orig === "function") {
            handlers.set(ch, function(...args) {
              state.ipcByChannel[ch] = (state.ipcByChannel[ch] || 0) + 1;
              return orig.apply(this, args);
            });
          }
        }
      }
    }

    const win = electron.BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w !== globalThis.__kordBenchDecoy);
    return {
      ok: true,
      hasWindow: Boolean(win),
      ipcHooked: Boolean(electron.ipcMain?._invokeHandlers)
    };
  })()`);
  if (!res?.ok) {
    throw new Error(`Failed to instrument main process: ${JSON.stringify(res)}`);
  }
  return res;
}

async function resetMainBenchCounters(mainInspector) {
  return mainInspector.evalJson(`(() => {
    const s = globalThis.__kordBench;
    if (!s) return false;
    s.spawnsByExe = Object.create(null);
    s.totalSpawns = 0;
    s.ipcByChannel = Object.create(null);
    s.startedAt = Date.now();
    return true;
  })()`);
}

async function readMainBenchCounters(mainInspector) {
  return mainInspector.evalJson(`(() => {
    const s = globalThis.__kordBench;
    const req = process.mainModule?.require || globalThis.require;
    const electron = req("electron");
    const win = electron.BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w !== globalThis.__kordBenchDecoy);
    return {
      spawnsByExe: s ? { ...s.spawnsByExe } : {},
      totalSpawns: s ? s.totalSpawns : 0,
      ipcByChannel: s ? { ...s.ipcByChannel } : {},
      windowState: win && !win.isDestroyed() ? {
        isVisible: win.isVisible(),
        isFocused: win.isFocused(),
        isMinimized: win.isMinimized(),
        bounds: win.getBounds()
      } : null
    };
  })()`);
}

async function getProcessTreeSnapshot(rootPid) {
  const psScript = `
$root = ${rootPid}
$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine, KernelModeTime, UserModeTime, WorkingSetSize, PrivatePageCount
$byParent = @{}
$byId = @{}
foreach ($p in $all) {
  $byId[[int]$p.ProcessId] = $p
  $ppid = [int]$p.ParentProcessId
  if (-not $byParent.ContainsKey($ppid)) { $byParent[$ppid] = New-Object System.Collections.ArrayList }
  [void]$byParent[$ppid].Add($p)
}
$result = New-Object System.Collections.ArrayList
$queue = New-Object System.Collections.Queue
if ($byId.ContainsKey($root)) {
  $queue.Enqueue($byId[$root])
}
$seen = @{}
while ($queue.Count -gt 0) {
  $cur = $queue.Dequeue()
  $cid = [int]$cur.ProcessId
  if ($seen.ContainsKey($cid)) { continue }
  $seen[$cid] = $true
  [void]$result.Add([PSCustomObject]@{
    pid = $cid
    ppid = [int]$cur.ParentProcessId
    name = [string]$cur.Name
    cmd = [string]$cur.CommandLine
    kernelTicks = [double]$cur.KernelModeTime
    userTicks = [double]$cur.UserModeTime
    workingSetBytes = [double]$cur.WorkingSetSize
    privateBytes = [double]$cur.PrivatePageCount
  })
  if ($byParent.ContainsKey($cid)) {
    foreach ($ch in $byParent[$cid]) {
      $queue.Enqueue($ch)
    }
  }
}
@($result) | ConvertTo-Json -Depth 3 -Compress
`;
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript],
    { maxBuffer: 4 * 1024 * 1024, timeout: 10000, windowsHide: true }
  );
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function classifyProcessRole(proc, rootPid) {
  const name = String(proc.name || "").toLowerCase();
  const cmd = String(proc.cmd || "");
  if (proc.pid === rootPid) return "main";
  if (name === "sing-box.exe") return "sing-box";
  const typeMatch = cmd.match(/--type=([a-zA-Z0-9_-]+)/);
  if (typeMatch) {
    const t = typeMatch[1].toLowerCase();
    if (t === "utility") {
      if (/network/i.test(cmd)) return "network";
      return "utility";
    }
    return t; // gpu-process, renderer, etc.
  }
  if (/crashpad/i.test(cmd)) return "crashpad";
  return name.replace(/\.exe$/i, "") || "other";
}

/**
 * Runs a single PowerShell background sampler over the exact measurement window to
 * collect GPU Engine utilization (%) for our isolated Electron PIDs.
 */
function startGpuSampler(pidsToWatch, durationSec) {
  const pidList = pidsToWatch.filter((p) => Number.isInteger(p) && p > 0);
  const sampleCount = Math.max(3, Math.floor(durationSec));
  const psScript = `
$pids = @(${pidList.join(",")})
$samples = [Math]::Max(3, ${sampleCount})
$gpu3dSamples = New-Object System.Collections.ArrayList
$gpuSumSamples = New-Object System.Collections.ArrayList
$gpuMaxEngineSamples = New-Object System.Collections.ArrayList
$counterPaths = @()
foreach ($p in $pids) {
  $counterPaths += "\\GPU Engine(pid_$($p)_*)\\Utilization Percentage"
}
try {
  $res = Get-Counter -Counter $counterPaths -SampleInterval 1 -MaxSamples $samples -ErrorAction SilentlyContinue
  foreach ($s in $res) {
    $sumAll = 0.0
    $sum3d = 0.0
    $maxEng = 0.0
    foreach ($cs in $s.CounterSamples) {
      $v = [double]$cs.CookedValue
      if ([double]::IsNaN($v) -or [double]::IsInfinity($v)) { continue }
      $sumAll += $v
      if ($v -gt $maxEng) { $maxEng = $v }
      if ($cs.InstanceName -match "engtype_3D") { $sum3d += $v }
    }
    [void]$gpu3dSamples.Add([Math]::Round($sum3d, 3))
    [void]$gpuSumSamples.Add([Math]::Round($sumAll, 3))
    [void]$gpuMaxEngineSamples.Add([Math]::Round($maxEng, 3))
  }
} catch {}
[PSCustomObject]@{
  sampleCount = $gpuSumSamples.Count
  gpu3dSamples = @($gpu3dSamples)
  gpuSumSamples = @($gpuSumSamples)
  gpuMaxEngineSamples = @($gpuMaxEngineSamples)
} | ConvertTo-Json -Depth 3 -Compress
`;
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });

  const done = new Promise((resolveDone) => {
    child.once("close", () => {
      try {
        const trimmed = stdout.trim();
        const data = trimmed ? JSON.parse(trimmed) : { sampleCount: 0, gpu3dSamples: [], gpuSumSamples: [], gpuMaxEngineSamples: [] };
        resolveDone({ ok: true, ...data });
      } catch (err) {
        resolveDone({ ok: false, error: stderr.trim() || String(err), sampleCount: 0, gpu3dSamples: [], gpuSumSamples: [], gpuMaxEngineSamples: [] });
      }
    });
  });

  return { child, done };
}

function summarizeNumbers(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return { avg: 0, max: 0, p95: 0, count: 0 };
  const sorted = [...arr].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return {
    avg: Number((sum / sorted.length).toFixed(3)),
    max: Number(sorted[sorted.length - 1].toFixed(3)),
    p95: Number(sorted[p95Idx].toFixed(3)),
    count: sorted.length
  };
}

async function readCdpMetrics(cdp) {
  const { metrics } = await cdp.send("Performance.getMetrics");
  const map = {};
  for (const m of metrics || []) {
    map[m.name] = m.value;
  }
  return map;
}

async function readRendererDiagnostics(cdp) {
  return cdp.evalJson(`(() => {
    const anims = typeof document.getAnimations === "function" ? document.getAnimations() : [];
    const runningAnims = anims.filter((a) => a.playState === "running");
    const animNames = {};
    for (const a of runningAnims) {
      const n = a.animationName || a.id || "unnamed";
      animNames[n] = (animNames[n] || 0) + 1;
    }
    const flowPaths = document.querySelectorAll(".c-flow");
    let visibleFlowPaths = 0;
    for (const el of flowPaths) {
      if (getComputedStyle(el).display !== "none") visibleFlowPaths++;
    }
    return {
      hidden: document.hidden,
      visibilityState: document.visibilityState,
      hasFocus: document.hasFocus(),
      activeTab: document.querySelector(".tab.is-active")?.dataset?.view || "",
      engineMode: document.querySelector(".mode button.is-on")?.dataset?.mode || "",
      routingMode: document.querySelector(".rmode button.is-on")?.dataset?.rmode || "",
      inspectorOpen: Boolean(document.querySelector("#inspector")?.classList.contains("is-open")),
      inspectorTitle: document.querySelector("#inspector.is-open .i-title")?.textContent?.trim() || null,
      totalAnimations: anims.length,
      runningAnimations: runningAnims.length,
      runningAnimNames: animNames,
      totalCables: document.querySelectorAll("#cables .cable").length,
      visibleFlowPaths
    };
  })()`);
}

/**
 * Opens an inert blank BrowserWindow in the isolated Electron instance to deterministically
 * move OS foreground focus off KORD's mainWindow (triggering genuine blur / WM_KILLFOCUS)
 * while keeping KORD open, visible, non-minimized, and document.hidden === false.
 * Returns the decoy renderer OS PID so it can be excluded from KORD's process metrics.
 */
async function openInertFocusDecoy(mainInspector, bounds) {
  const x = Math.max(40, (bounds?.x || 100) + 60);
  const y = Math.max(40, (bounds?.y || 100) + 60);
  const w = Math.max(500, Math.min(900, (bounds?.width || 1200) - 160));
  const h = Math.max(360, Math.min(600, (bounds?.height || 800) - 160));
  const res = await mainInspector.evalJson(`(async () => {
    const req = process.mainModule?.require || globalThis.require;
    const { BrowserWindow } = req("electron");
    if (globalThis.__kordBenchDecoy && !globalThis.__kordBenchDecoy.isDestroyed()) {
      globalThis.__kordBenchDecoy.destroy();
    }
    const decoy = new BrowserWindow({
      x: ${x},
      y: ${y},
      width: ${w},
      height: ${h},
      show: true,
      backgroundColor: "#1e2226",
      title: "KORD Benchmark Decoy Window",
      autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false }
    });
    globalThis.__kordBenchDecoy = decoy;
    await decoy.loadURL("about:blank");
    decoy.focus();
    const decoyRendererPid = decoy.webContents.getOSProcessId();
    return { ok: true, decoyRendererPid };
  })()`);
  return {
    decoyRendererPid: res?.decoyRendererPid || 0,
    close: async () => {
      await mainInspector.evalJson(`(() => {
        if (globalThis.__kordBenchDecoy && !globalThis.__kordBenchDecoy.isDestroyed()) {
          globalThis.__kordBenchDecoy.destroy();
        }
        globalThis.__kordBenchDecoy = null;
        return true;
      })()`).catch(() => {});
    }
  };
}

async function focusKordWindow(mainInspector) {
  await mainInspector.evalJson(`(() => {
    const req = process.mainModule?.require || globalThis.require;
    const electron = req("electron");
    const win = electron.BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w !== globalThis.__kordBenchDecoy);
    if (!win || win.isDestroyed()) return false;
    if (win.isMinimized()) win.restore();
    win.show();
    win.setAlwaysOnTop(true);
    win.focus();
    win.moveTop();
    win.setAlwaysOnTop(false);
    return true;
  })()`);
}

async function clickUiElement(cdp, selector) {
  const pos = await cdp.evalJson(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: "center", inline: "center" });
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  if (!pos) throw new Error(`UI element not found/visible: ${selector}`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pos.x, y: pos.y, button: "left" });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pos.x, y: pos.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pos.x, y: pos.y, button: "left", clickCount: 1 });
  await sleep(250);
}

async function measureScenario({ name, label, durationSec, rootPid, cdp, mainInspector, settleMs = 3000, excludePids = [] }) {
  console.log(`\n[bench] Preparing scenario "${name}" (${label}) — settling ${settleMs}ms...`);
  await sleep(settleMs);

  const diagStart = await readRendererDiagnostics(cdp);
  await resetMainBenchCounters(mainInspector);
  const procsStart = await getProcessTreeSnapshot(rootPid);
  const cdpStart = await readCdpMetrics(cdp);
  const tStart = Date.now();

  const excludeSet = new Set(excludePids.filter((p) => Number.isInteger(p) && p > 0));
  const gpuPids = procsStart
    .filter((p) => {
      if (excludeSet.has(p.pid)) return false;
      const role = classifyProcessRole(p, rootPid);
      return role === "gpu-process" || role === "main" || role === "renderer";
    })
    .map((p) => p.pid);

  const gpuSampler = startGpuSampler(gpuPids, durationSec);

  // Wait for exact measurement window (gpuSampler runs in parallel for durationSec samples)
  const targetEnd = tStart + durationSec * 1000;
  const remaining = targetEnd - Date.now();
  if (remaining > 0) await sleep(remaining);

  const tEnd = Date.now();
  const wallSec = (tEnd - tStart) / 1000;
  const [procsEnd, cdpEnd, mainCounters, diagEnd, gpuRes] = await Promise.all([
    getProcessTreeSnapshot(rootPid),
    readCdpMetrics(cdp),
    readMainBenchCounters(mainInspector),
    readRendererDiagnostics(cdp),
    gpuSampler.done
  ]);

  const startByPid = new Map(procsStart.map((p) => [p.pid, p]));
  const roleStats = {};

  for (const pEnd of procsEnd) {
    if (excludeSet.has(pEnd.pid)) continue;
    const role = classifyProcessRole(pEnd, rootPid);
    const pStart = startByPid.get(pEnd.pid);
    const deltaKernelSec = pStart ? Math.max(0, (pEnd.kernelTicks - pStart.kernelTicks) / 1e7) : 0;
    const deltaUserSec = pStart ? Math.max(0, (pEnd.userTicks - pStart.userTicks) / 1e7) : 0;
    const cpuSec = deltaKernelSec + deltaUserSec;
    const wsMb = pEnd.workingSetBytes / (1024 * 1024);
    const privMb = pEnd.privateBytes / (1024 * 1024);

    if (!roleStats[role]) {
      roleStats[role] = {
        pids: [],
        cpuSec: 0,
        cpuPctOneCore: 0,
        cpuPctSystem: 0,
        workingSetMb: 0,
        privateMb: 0
      };
    }
    roleStats[role].pids.push(pEnd.pid);
    roleStats[role].cpuSec += cpuSec;
    roleStats[role].workingSetMb += wsMb;
    roleStats[role].privateMb += privMb;
  }

  let totalCpuSec = 0;
  let totalWsMb = 0;
  let totalPrivMb = 0;
  for (const role of Object.keys(roleStats)) {
    const s = roleStats[role];
    s.cpuSec = Number(s.cpuSec.toFixed(4));
    s.cpuPctOneCore = Number(((s.cpuSec / wallSec) * 100).toFixed(2));
    s.cpuPctSystem = Number(((s.cpuSec / (wallSec * LOGICAL_CPUS)) * 100).toFixed(2));
    s.workingSetMb = Number(s.workingSetMb.toFixed(1));
    s.privateMb = Number(s.privateMb.toFixed(1));
    totalCpuSec += s.cpuSec;
    totalWsMb += s.workingSetMb;
    totalPrivMb += s.privateMb;
  }

  const cdpDelta = {
    recalcStyleCount: Math.max(0, Math.round((cdpEnd.RecalcStyleCount || 0) - (cdpStart.RecalcStyleCount || 0))),
    layoutCount: Math.max(0, Math.round((cdpEnd.LayoutCount || 0) - (cdpStart.LayoutCount || 0))),
    recalcStyleDurationMs: Number((((cdpEnd.RecalcStyleDuration || 0) - (cdpStart.RecalcStyleDuration || 0)) * 1000).toFixed(2)),
    layoutDurationMs: Number((((cdpEnd.LayoutDuration || 0) - (cdpStart.LayoutDuration || 0)) * 1000).toFixed(2)),
    scriptDurationMs: Number((((cdpEnd.ScriptDuration || 0) - (cdpStart.ScriptDuration || 0)) * 1000).toFixed(2)),
    taskDurationMs: Number((((cdpEnd.TaskDuration || 0) - (cdpStart.TaskDuration || 0)) * 1000).toFixed(2)),
    jsHeapUsedMb: Number(((cdpEnd.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
    nodes: Math.round(cdpEnd.Nodes || 0),
    jsEventListeners: Math.round(cdpEnd.JSEventListeners || 0)
  };

  const perMinFactor = 60 / wallSec;
  const spawnsPerMin = {};
  for (const [exe, cnt] of Object.entries(mainCounters.spawnsByExe || {})) {
    spawnsPerMin[exe] = Number((cnt * perMinFactor).toFixed(1));
  }

  const ipcPerMin = {};
  for (const [ch, cnt] of Object.entries(mainCounters.ipcByChannel || {})) {
    ipcPerMin[ch] = Number((cnt * perMinFactor).toFixed(1));
  }

  const result = {
    name,
    label,
    wallSec: Number(wallSec.toFixed(2)),
    logicalCpus: LOGICAL_CPUS,
    stateStart: diagStart,
    stateEnd: diagEnd,
    windowStateEnd: mainCounters.windowState,
    processes: roleStats,
    totals: {
      cpuSec: Number(totalCpuSec.toFixed(4)),
      cpuPctOneCore: Number(((totalCpuSec / wallSec) * 100).toFixed(2)),
      cpuPctSystem: Number(((totalCpuSec / (wallSec * LOGICAL_CPUS)) * 100).toFixed(2)),
      workingSetMb: Number(totalWsMb.toFixed(1)),
      privateMb: Number(totalPrivMb.toFixed(1))
    },
    gpu: {
      sampleCount: gpuRes.sampleCount || 0,
      engine3dPct: summarizeNumbers(gpuRes.gpu3dSamples),
      engineSumPct: summarizeNumbers(gpuRes.gpuSumSamples),
      engineMaxPct: summarizeNumbers(gpuRes.gpuMaxEngineSamples)
    },
    spawns: {
      totalCount: mainCounters.totalSpawns,
      totalPerMin: Number((mainCounters.totalSpawns * perMinFactor).toFixed(1)),
      byExeCount: mainCounters.spawnsByExe,
      byExePerMin: spawnsPerMin
    },
    ipc: {
      byChannelCount: mainCounters.ipcByChannel,
      byChannelPerMin: ipcPerMin
    },
    cdp: cdpDelta
  };

  console.log(
    `[bench] ${name}: TotalCPU=${result.totals.cpuSec}s (${result.totals.cpuPctOneCore}% of 1 core), ` +
    `Main=${roleStats.main?.cpuSec || 0}s, GPUProc=${roleStats["gpu-process"]?.cpuSec || 0}s, ` +
    `Renderer=${roleStats.renderer?.cpuSec || 0}s, GPU3D=${result.gpu.engine3dPct.avg}%, ` +
    `Spawns=${result.spawns.totalPerMin}/min, RecalcStyle=${cdpDelta.recalcStyleCount}, ` +
    `Layout=${cdpDelta.layoutCount}, Script=${cdpDelta.scriptDurationMs}ms, Anims=${diagEnd.runningAnimations}`
  );
  return result;
}

function formatMarkdownReport(report, baselineReport = null) {
  const lines = [];
  lines.push(`# KORD Resource Benchmark — ${report.label}`);
  lines.push(`- Timestamp: \`${report.timestamp}\``);
  lines.push(`- Duration per scenario: \`${report.durationSec}s\`, Logical CPUs: \`${report.logicalCpus}\``);
  lines.push("");

  lines.push("## Summary by Scenario");
  lines.push("");
  lines.push("| Scenario | Total CPU (s / %1c) | Main CPU (s) | GPU Proc CPU (s) | Renderer CPU (s) | Utility/Net CPU (s) | sing-box CPU (s) | GPU 3D Avg (%) | GPU Sum Avg (%) | RAM WS / Priv (MB) | Spawns/min | RecalcStyle (cnt / ms) | Layout (cnt / ms) | Script (ms) | Task (ms) | JSHeap (MB) | Nodes | Anims |");
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");

  for (const s of report.scenarios) {
    const m = s.processes.main?.cpuSec ?? 0;
    const g = s.processes["gpu-process"]?.cpuSec ?? 0;
    const r = s.processes.renderer?.cpuSec ?? 0;
    const u = (s.processes.utility?.cpuSec ?? 0) + (s.processes.network?.cpuSec ?? 0);
    const sb = s.processes["sing-box"]?.cpuSec ?? 0;
    lines.push(
      `| ${s.name} | ${s.totals.cpuSec.toFixed(2)}s (${s.totals.cpuPctOneCore}%) | ${m.toFixed(2)}s | ${g.toFixed(2)}s | ${r.toFixed(2)}s | ${u.toFixed(2)}s | ${sb.toFixed(2)}s | ` +
      `${s.gpu.engine3dPct.avg.toFixed(2)}% | ${s.gpu.engineSumPct.avg.toFixed(2)}% | ${s.totals.workingSetMb.toFixed(0)} / ${s.totals.privateMb.toFixed(0)} | ` +
      `${s.spawns.totalPerMin} | ${s.cdp.recalcStyleCount} (${s.cdp.recalcStyleDurationMs.toFixed(0)}ms) | ${s.cdp.layoutCount} (${s.cdp.layoutDurationMs.toFixed(0)}ms) | ` +
      `${s.cdp.scriptDurationMs.toFixed(1)} | ${s.cdp.taskDurationMs.toFixed(1)} | ${s.cdp.jsHeapUsedMb.toFixed(1)} | ${s.cdp.nodes} | ${s.stateEnd.runningAnimations} |`
    );
  }

  lines.push("");
  lines.push("## Child Process Spawns (/min) & Window Verification");
  lines.push("");
  for (const s of report.scenarios) {
    const spawnsStr = Object.entries(s.spawns.byExePerMin || {})
      .map(([k, v]) => `${k}: ${v}/min (${s.spawns.byExeCount[k]})`)
      .join(", ") || "none";
    const ipcStr = Object.entries(s.ipc.byChannelPerMin || {})
      .map(([k, v]) => `${k}: ${v}/min (${s.ipc.byChannelCount[k]})`)
      .join(", ") || "none";
    lines.push(`- **${s.name}**: hidden=${s.stateEnd.hidden}, hasFocus=${s.stateEnd.hasFocus}, isVisible=${s.windowStateEnd?.isVisible}, isFocused=${s.windowStateEnd?.isFocused}, cables=${s.stateEnd.totalCables} (flow=${s.stateEnd.visibleFlowPaths}), anims=${JSON.stringify(s.stateEnd.runningAnimNames)}`);
    lines.push(`  - Spawns: ${spawnsStr}`);
    lines.push(`  - IPC: ${ipcStr}`);
  }

  if (baselineReport) {
    lines.push("");
    lines.push(`## Comparison: BEFORE (${baselineReport.label}) vs AFTER (${report.label})`);
    lines.push("");
    lines.push("| Scenario | Metric | BEFORE | AFTER | Delta |");
    lines.push("|---|---|---:|---:|---:|");
    const baseByName = new Map(baselineReport.scenarios.map((x) => [x.name, x]));
    const fmtDelta = (b, a, unit = "") => {
      const diff = a - b;
      const pct = b > 0 ? ((diff / b) * 100).toFixed(1) + "%" : (a === 0 ? "0%" : "n/a");
      const sign = diff > 0 ? "+" : "";
      return `${sign}${diff.toFixed(2)}${unit} (${sign}${pct})`;
    };
    for (const s of report.scenarios) {
      const b = baseByName.get(s.name);
      if (!b) continue;
      const rows = [
        ["Total CPU (s)", b.totals.cpuSec, s.totals.cpuSec, "s"],
        ["Main CPU (s)", b.processes.main?.cpuSec || 0, s.processes.main?.cpuSec || 0, "s"],
        ["GPU Proc CPU (s)", b.processes["gpu-process"]?.cpuSec || 0, s.processes["gpu-process"]?.cpuSec || 0, "s"],
        ["Renderer CPU (s)", b.processes.renderer?.cpuSec || 0, s.processes.renderer?.cpuSec || 0, "s"],
        ["GPU 3D Avg (%)", b.gpu.engine3dPct.avg, s.gpu.engine3dPct.avg, "%"],
        ["Spawns (/min)", b.spawns.totalPerMin, s.spawns.totalPerMin, ""],
        ["RecalcStyle", b.cdp.recalcStyleCount, s.cdp.recalcStyleCount, ""],
        ["Layout", b.cdp.layoutCount, s.cdp.layoutCount, ""],
        ["Script (ms)", b.cdp.scriptDurationMs, s.cdp.scriptDurationMs, "ms"],
        ["Task (ms)", b.cdp.taskDurationMs, s.cdp.taskDurationMs, "ms"],
        ["RAM WS (MB)", b.totals.workingSetMb, s.totals.workingSetMb, "MB"],
        ["RAM Priv (MB)", b.totals.privateMb, s.totals.privateMb, "MB"]
      ];
      for (const [mName, bv, av, unit] of rows) {
        lines.push(`| ${s.name} | ${mName} | ${bv.toFixed(2)}${unit} | ${av.toFixed(2)}${unit} | ${fmtDelta(bv, av, unit)} |`);
      }
    }
  }

  return lines.join("\n") + "\n";
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const label = String(flags.label || `bench-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, "-");
  const durationSec = Math.max(5, Number(flags.duration || 30));
  const settleMs = Math.max(1000, Number(flags.settle || 3000));
  const comparePath = typeof flags.compare === "string" ? resolve(REPO_ROOT, flags.compare) : null;

  const runId = `bench-${label}-${crypto.randomBytes(3).toString("hex")}`;
  const runDir = join(RUNS_DIR, runId);
  const dataDir = join(runDir, "data");
  const userDataDir = join(runDir, "user-data");
  await mkdir(dataDir, { recursive: true });
  await mkdir(userDataDir, { recursive: true });
  await mkdir(BENCH_ROOT, { recursive: true });

  const [cdpPort, inspectPort, routerPort, testProxyPort, clashApiPort] = await allocateDistinctPorts(5);
  const seedCfg = buildSeedConfig({ routerPort, testProxyPort, clashApiPort });
  await writeFile(join(dataDir, "router-config.json"), JSON.stringify(seedCfg, null, 2) + "\n", "utf8");

  const electronBin = resolveElectronBinary();
  const childEnv = { ...process.env };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  childEnv.KORD_DATA_DIR = dataDir;
  childEnv.KORD_USER_DATA_DIR = userDataDir;
  childEnv.KORD_DISABLE_SYSTEM_PROXY = "1";

  console.log(`[bench] Launching isolated KORD (runId=${runId}, cdp=${cdpPort}, inspect=${inspectPort}, router=${routerPort})...`);
  const child = spawn(
    electronBin,
    [
      `--inspect=${inspectPort}`,
      REPO_ROOT,
      `--remote-debugging-port=${cdpPort}`,
      "--remote-allow-origins=*"
    ],
    {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: "ignore",
      windowsHide: false
    }
  );

  let cdp = null;
  let mainInspector = null;
  let decoy = null;

  try {
    // Wait for renderer readiness
    const deadline = Date.now() + 25000;
    let ready = false;
    while (Date.now() < deadline) {
      if (!isPidAlive(child.pid)) throw new Error(`Isolated Electron PID ${child.pid} exited early`);
      try {
        cdp = await connectRendererCdp(cdpPort);
        const info = await cdp.evalJson(`(() => ({
          ready: document.readyState === "complete" && Boolean(window.proxyStudio) && document.querySelectorAll("#appsList .card").length >= 3,
          sbMode: document.querySelector("#sbMode")?.textContent?.trim() || ""
        }))()`);
        if (info?.ready && info.sbMode && !info.sbMode.includes("Загрузка")) {
          ready = true;
          break;
        }
        cdp.close();
        cdp = null;
      } catch {
        if (cdp) { cdp.close(); cdp = null; }
      }
      await sleep(300);
    }
    if (!ready) throw new Error("Timed out waiting for isolated KORD renderer");

    mainInspector = await connectMainInspector(inspectPort);
    await installMainProcessInstrumentation(mainInspector);

    // Enable Proxy mode via real UI radio button so sing-box runs & cables are active (with KORD_DISABLE_SYSTEM_PROXY=1!)
    console.log("[bench] Starting isolated Proxy mode via UI...");
    await clickUiElement(cdp, '.mode button[data-mode="proxy"]');
    const proxyDeadline = Date.now() + 12000;
    let proxyStarted = false;
    while (Date.now() < proxyDeadline) {
      const m = await cdp.evalJson(`document.querySelector('.mode button.is-on')?.dataset?.mode || ''`);
      if (m === "proxy") { proxyStarted = true; break; }
      await sleep(250);
    }
    if (!proxyStarted) {
      const errTxt = await cdp.evalJson(`document.querySelector('#errorBannerText')?.textContent?.trim() || ''`);
      throw new Error(`Proxy mode failed to start: ${errTxt}`);
    }

    const scenarios = [];

    // Scenario A1: Focused window, Map tab, Split mode, active cables
    await focusKordWindow(mainInspector);
    await clickUiElement(cdp, '.tab[data-view="map"]');
    await clickUiElement(cdp, '.rmode button[data-rmode="split"]');
    scenarios.push(await measureScenario({
      name: "A1_focused_map_split",
      label: "Focused — Map (Split, active cables)",
      durationSec,
      rootPid: child.pid,
      cdp,
      mainInspector,
      settleMs
    }));

    // Scenario A2: Focused window, Map tab, Global mode + Inspector open on a running app (Windows Shell / explorer.exe)
    await focusKordWindow(mainInspector);
    await clickUiElement(cdp, '.rmode button[data-rmode="global"]');
    await clickUiElement(cdp, '.card.app[data-app="bench-explorer"]');
    scenarios.push(await measureScenario({
      name: "A2_focused_global_inspector",
      label: "Focused — Map + Global Mode + App Inspector",
      durationSec,
      rootPid: child.pid,
      cdp,
      mainInspector,
      settleMs
    }));

    // Scenario B: Unfocused / Background window (visible, NOT minimized, NOT hidden to tray, document.hidden === false)
    const winStateBeforeB = await readMainBenchCounters(mainInspector);
    decoy = await openInertFocusDecoy(mainInspector, winStateBeforeB.windowState?.bounds);
    await sleep(300);
    const checkB = await readRendererDiagnostics(cdp);
    const checkBWin = await readMainBenchCounters(mainInspector);
    if (checkB.hidden || !checkBWin.windowState?.isVisible || checkBWin.windowState?.isFocused || checkB.hasFocus) {
      throw new Error(
        `Scenario B failed precondition (expected visible unfocused non-hidden window): ` +
        `hidden=${checkB.hidden}, hasFocus=${checkB.hasFocus}, isVisible=${checkBWin.windowState?.isVisible}, isFocused=${checkBWin.windowState?.isFocused}`
      );
    }
    scenarios.push(await measureScenario({
      name: "B_unfocused_window",
      label: "Unfocused — Open background window (document.hidden=false)",
      durationSec,
      rootPid: child.pid,
      cdp,
      mainInspector,
      settleMs,
      excludePids: decoy.decoyRendererPid ? [decoy.decoyRendererPid] : []
    }));
    await decoy.close();
    decoy = null;

    // Scenario C: Tray / Hidden (click window close button -> hides to tray)
    await focusKordWindow(mainInspector);
    await sleep(300);
    await clickUiElement(cdp, "#winClose");
    scenarios.push(await measureScenario({
      name: "C_tray_hidden",
      label: "Tray — Window hidden to system tray",
      durationSec,
      rootPid: child.pid,
      cdp,
      mainInspector,
      settleMs
    }));

    const report = {
      label,
      timestamp: new Date().toISOString(),
      durationSec,
      logicalCpus: LOGICAL_CPUS,
      runId,
      scenarios
    };

    let baselineReport = null;
    if (comparePath && existsSync(comparePath)) {
      baselineReport = JSON.parse(await readFile(comparePath, "utf8"));
    }

    const jsonPath = join(BENCH_ROOT, `${label}.json`);
    const mdPath = join(BENCH_ROOT, `${label}.md`);
    await writeFile(jsonPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    await writeFile(mdPath, formatMarkdownReport(report, baselineReport), "utf8");

    console.log(`\n[bench] Saved JSON: ${jsonPath}`);
    console.log(`[bench] Saved Markdown: ${mdPath}`);
  } finally {
    if (decoy) {
      await decoy.close().catch(() => {});
    }
    if (cdp) {
      try {
        await cdp.evalJson("window.proxyStudio?.quitApp?.()", false);
      } catch { /* ignore */ }
      cdp.close();
    }
    if (mainInspector) mainInspector.close();

    // Wait up to 5s for graceful exit, then kill ONLY our exact isolated PID tree
    const exitDeadline = Date.now() + 5000;
    while (Date.now() < exitDeadline && isPidAlive(child.pid)) {
      await sleep(200);
    }
    if (isPidAlive(child.pid)) {
      try {
        await execFileAsync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { timeout: 5000, windowsHide: true });
      } catch { /* ignore */ }
    }
    await sleep(300);
    await rm(runDir, { recursive: true, force: true }).catch(() => {});
    console.log(`[bench] Cleaned up isolated run ${runId} (PID ${child.pid}).`);
  }
}

main().catch((err) => {
  console.error("[bench] ERROR:", err);
  process.exitCode = 1;
});
