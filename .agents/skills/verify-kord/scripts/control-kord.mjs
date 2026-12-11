#!/usr/bin/env node
/**
 * KORD verification control harness (zero external dependencies).
 * Launches an isolated Electron instance of KORD with Chrome DevTools Protocol (CDP),
 * runs read-only health checks, drives the real UI, inspects persisted config files,
 * and tears down only the instance it started while preserving proof artifacts.
 */

import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import crypto from "node:crypto";
import net from "node:net";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..", "..", "..", "..");
const VERIFY_ROOT = join(REPO_ROOT, ".tmp-verify-kord");
const RUNS_DIR = join(VERIFY_ROOT, "runs");
const ARTIFACTS_ROOT = join(VERIFY_ROOT, "artifacts");
const CURRENT_RUN_FILE = join(VERIFY_ROOT, "current-run.json");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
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
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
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
  while (ports.size < count) {
    const p = await getFreeTcpPort();
    if (p && ![10800, 10801, 9095, 10808, 10818].includes(p)) {
      ports.add(p);
    }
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

async function loadSession(runIdFlag) {
  let runId = typeof runIdFlag === "string" && runIdFlag.trim() ? runIdFlag.trim() : "";
  if (!runId) {
    if (!existsSync(CURRENT_RUN_FILE)) {
      throw new Error("No active verification run found. Run `launch` first or pass `--run-id <id>`.");
    }
    const cur = JSON.parse(await readFile(CURRENT_RUN_FILE, "utf8"));
    runId = cur.runId;
  }
  const sessionPath = join(RUNS_DIR, runId, "session.json");
  if (!existsSync(sessionPath)) {
    throw new Error(`Session file not found for run "${runId}" (${sessionPath}).`);
  }
  return JSON.parse(await readFile(sessionPath, "utf8"));
}

async function fetchCdpTargets(cdpPort, timeoutMs = 1500) {
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, {
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`CDP /json/list returned HTTP ${res.status}`);
  return res.json();
}

async function findKordTarget(cdpPort, timeoutMs = 1500) {
  const targets = await fetchCdpTargets(cdpPort, timeoutMs);
  return (
    targets.find((t) => t.type === "page" && /renderer[\\/]+index\.html/i.test(t.url || "")) ||
    targets.find((t) => t.type === "page" && String(t.title || "").includes("KORD")) ||
    targets.find((t) => t.type === "page") ||
    null
  );
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
  }

  on(method, fn) {
    if (!this.eventListeners.has(method)) this.eventListeners.set(method, new Set());
    this.eventListeners.get(method).add(fn);
  }

  async connect(timeoutMs = 5000) {
    return new Promise((resolveConn, rejectConn) => {
      const ws = new WebSocket(this.wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        rejectConn(new Error(`Timed out connecting to CDP WebSocket ${this.wsUrl}`));
      }, timeoutMs);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        this.ws = ws;
        resolveConn(this);
      });

      ws.addEventListener("error", (ev) => {
        clearTimeout(timer);
        rejectConn(new Error(`CDP WebSocket error: ${ev?.message || "connection failed"}`));
      });

      ws.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id && this.pending.has(msg.id)) {
            const { resolve: res, reject: rej } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) {
              rej(new Error(`CDP ${msg.error.code || ""}: ${msg.error.message || JSON.stringify(msg.error)}`));
            } else {
              res(msg.result);
            }
          } else if (msg.method && this.eventListeners.has(msg.method)) {
            for (const fn of this.eventListeners.get(msg.method)) {
              try { fn(msg.params || {}); } catch { /* ignore */ }
            }
          }
        } catch { /* ignore malformed events */ }
      });

      ws.addEventListener("close", () => {
        for (const [, { reject: rej }] of this.pending) {
          rej(new Error("CDP WebSocket closed"));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP WebSocket is not open"));
    }
    const id = this.nextId++;
    return new Promise((resolveCmd, rejectCmd) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCmd(new Error(`CDP command timed out: ${method}`));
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
      awaitPromise
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Evaluation failed";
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

async function withCdp(session, fn) {
  const target = await findKordTarget(session.cdpPort, 3000);
  if (!target?.webSocketDebuggerUrl) {
    throw new Error(`KORD renderer target not available on CDP port ${session.cdpPort}`);
  }
  const client = new CdpClient(target.webSocketDebuggerUrl);
  await client.connect();
  try {
    return await fn(client, target);
  } finally {
    client.close();
  }
}

function buildLocatorHelperScript() {
  return `
    function normText(s) {
      return String(s || "").replace(/\\s+/g, " ").trim();
    }
    function isVisible(el) {
      if (!el || !(el instanceof Element)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }
    function implicitRole(el) {
      const explicit = el.getAttribute("role");
      if (explicit) return explicit.toLowerCase();
      const tag = el.tagName.toLowerCase();
      if (tag === "button") return "button";
      if (tag === "a" && el.hasAttribute("href")) return "link";
      if (tag === "select") return "combobox";
      if (tag === "textarea") return "textbox";
      if (tag === "article") return "article";
      if (tag === "nav") return "navigation";
      if (tag === "aside") return "complementary";
      if (tag === "main") return "main";
      if (/^h[1-6]$/.test(tag)) return "heading";
      if (tag === "input") {
        const t = (el.getAttribute("type") || "text").toLowerCase();
        if (t === "checkbox") return "checkbox";
        if (t === "radio") return "radio";
        if (t === "search") return "searchbox";
        if (t === "submit" || t === "button") return "button";
        return "textbox";
      }
      return "";
    }
    function accessibleName(el) {
      const aria = el.getAttribute("aria-label");
      if (aria) return normText(aria);
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const parts = labelledBy.split(/\\s+/).map((id) => normText(document.getElementById(id)?.innerText || "")).filter(Boolean);
        if (parts.length) return parts.join(" ");
      }
      if (el.id) {
        const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl) return normText(lbl.innerText);
      }
      const wrapLabel = el.closest("label");
      if (wrapLabel && ["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName)) {
        const clone = wrapLabel.cloneNode(true);
        clone.querySelectorAll("input,select,textarea").forEach((n) => n.remove());
        const t = normText(clone.textContent);
        if (t) return t;
      }
      const txt = normText(el.innerText || el.textContent);
      if (txt) return txt;
      const ph = el.getAttribute("placeholder");
      if (ph) return normText(ph);
      const title = el.getAttribute("title");
      if (title) return normText(title);
      return "";
    }
    function resolveElements(spec) {
      const base = spec.selector
        ? [...document.querySelectorAll(spec.selector)]
        : [...document.querySelectorAll("*")];
      return base.filter((el) => {
        if (!spec.includeHidden && !isVisible(el)) return false;
        if (spec.role && implicitRole(el) !== spec.role.toLowerCase()) return false;
        if (spec.name) {
          const acc = accessibleName(el).toLowerCase();
          const want = spec.name.toLowerCase();
          if (spec.exact) {
            if (acc !== want) return false;
          } else if (!acc.includes(want)) {
            return false;
          }
        }
        if (spec.text) {
          const txt = normText(el.innerText || el.textContent).toLowerCase();
          if (!txt.includes(spec.text.toLowerCase())) return false;
        }
        return true;
      });
    }
    function pickElement(spec) {
      const list = resolveElements(spec);
      const idx = Number.isInteger(spec.index) ? spec.index : 0;
      if (!list.length) return { ok: false, error: "No visible element matched: " + JSON.stringify(spec) };
      // When matching by --name or --text without --selector, prefer the most specific (deepest / exact) element
      let chosen = list[idx];
      if (!spec.selector && spec.index === undefined) {
        const want = (spec.name || spec.text || "").toLowerCase();
        const exact = list.filter((el) => accessibleName(el).toLowerCase() === want);
        const pool = exact.length ? exact : list;
        chosen = pool[pool.length - 1];
      }
      if (!chosen) return { ok: false, error: "Element index out of range: " + idx };
      return { ok: true, el: chosen, matchCount: list.length };
    }
  `;
}

function resolveElectronBinary() {
  const req = createRequire(join(REPO_ROOT, "package.json"));
  const electronPath = req("electron");
  if (typeof electronPath !== "string" || !existsSync(electronPath)) {
    throw new Error(`Could not resolve local Electron binary from ${REPO_ROOT}. Run npm install first.`);
  }
  return electronPath;
}

async function cmdLaunch(flags) {
  const runId = (typeof flags["run-id"] === "string" && flags["run-id"].trim())
    ? flags["run-id"].trim().replace(/[^a-zA-Z0-9_-]/g, "-")
    : `run-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;

  const runDir = join(RUNS_DIR, runId);
  const dataDir = join(runDir, "data");
  const userDataDir = join(runDir, "user-data");
  const artifactsDir = join(ARTIFACTS_ROOT, runId);
  const logFile = join(runDir, "electron.log");

  await mkdir(dataDir, { recursive: true });
  await mkdir(userDataDir, { recursive: true });
  await mkdir(artifactsDir, { recursive: true });

  const [cdpPort, routerPort, testProxyPort, clashApiPort] = await allocateDistinctPorts(4);

  // Unless --empty-dir is explicitly passed, write minimal port & monitor-mode overrides without
  // version=2 so KORD's loadConfig() hydrates all defaults (apps, presets, hwid, singBoxPath) and saves v2 to disk.
  if (!flags["empty-dir"]) {
    const seedConfig = {
      routerPort,
      testProxyPort,
      clashApiPort,
      autostart: {
        startMinimized: false,
        startupMode: "monitor"
      }
    };
    await writeFile(join(dataDir, "router-config.json"), JSON.stringify(seedConfig, null, 2) + "\n", "utf8");
  }

  const electronBin = resolveElectronBinary();
  const childEnv = { ...process.env };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  childEnv.KORD_DATA_DIR = dataDir;
  childEnv.KORD_USER_DATA_DIR = userDataDir;
  childEnv.KORD_DISABLE_SYSTEM_PROXY = "1";

  const foreground = Boolean(flags.foreground);
  const child = spawn(
    electronBin,
    [
      REPO_ROOT,
      `--remote-debugging-port=${cdpPort}`,
      "--remote-allow-origins=*"
    ],
    {
      cwd: REPO_ROOT,
      env: childEnv,
      detached: !foreground,
      stdio: "ignore",
      windowsHide: false
    }
  );
  if (!foreground) child.unref();

  const session = {
    runId,
    pid: child.pid,
    cdpPort,
    routerPort: flags["empty-dir"] ? 10800 : routerPort,
    testProxyPort: flags["empty-dir"] ? 10801 : testProxyPort,
    clashApiPort: flags["empty-dir"] ? 9095 : clashApiPort,
    dataDir,
    userDataDir,
    artifactsDir,
    logFile,
    emptyDir: Boolean(flags["empty-dir"]),
    startedAt: new Date().toISOString()
  };

  await writeFile(join(runDir, "session.json"), JSON.stringify(session, null, 2) + "\n", "utf8");
  await writeFile(CURRENT_RUN_FILE, JSON.stringify({ runId }, null, 2) + "\n", "utf8");

  const deadline = Date.now() + Number(flags.timeout || 25000);
  let readyInfo = null;
  let lastErr = "";

  while (Date.now() < deadline) {
    if (!isPidAlive(child.pid)) {
      throw new Error(`Electron process (PID ${child.pid}) exited prematurely during launch.`);
    }
    try {
      const target = await findKordTarget(cdpPort, 1000);
      if (target?.webSocketDebuggerUrl) {
        readyInfo = await withCdp(session, async (cdp) => {
          return cdp.evalJson(`(() => {
            const sbMode = document.querySelector("#sbMode")?.textContent?.trim() || "";
            const appCards = document.querySelectorAll("#appsList .card").length;
            const slotCards = document.querySelectorAll("#slotsList .card").length;
            return {
              readyState: document.readyState,
              title: document.title,
              hasBridge: Boolean(window.proxyStudio),
              sbMode,
              appCards,
              slotCards,
              loaded: document.readyState === "complete" && Boolean(window.proxyStudio) && sbMode !== "" && !sbMode.includes("Загрузка") && appCards > 0
            };
          })()`);
        });
        if (readyInfo?.loaded) break;
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await sleep(300);
  }

  if (!readyInfo?.loaded) {
    await cmdCleanup({ "run-id": runId }).catch(() => {});
    throw new Error(`KORD did not reach ready state before timeout. Last check: ${lastErr || JSON.stringify(readyInfo)}`);
  }

  console.log(JSON.stringify({ ok: true, ...session, readyInfo }, null, 2));

  if (foreground) {
    await new Promise((resolveExit) => {
      child.once("exit", () => resolveExit());
    });
  }
}

async function cmdDoctor(flags) {
  const session = await loadSession(flags["run-id"]);
  const checks = {
    runId: session.runId,
    pid: session.pid,
    pidAlive: isPidAlive(session.pid),
    cdpPort: session.cdpPort,
    dataDir: session.dataDir,
    userDataDir: session.userDataDir,
    artifactsDir: session.artifactsDir,
    configFileExists: existsSync(join(session.dataDir, "router-config.json")),
    bundledSingBoxExists: existsSync(join(REPO_ROOT, "bin", "sing-box.exe")),
    cdpReachable: false,
    ui: null,
    configSummary: null,
    errors: []
  };

  if (!checks.pidAlive) {
    checks.errors.push(`Process PID ${session.pid} is not running.`);
  }

  if (checks.configFileExists) {
    try {
      const cfg = JSON.parse(await readFile(join(session.dataDir, "router-config.json"), "utf8"));
      checks.configSummary = {
        version: cfg.version,
        routerPort: cfg.routerPort,
        testProxyPort: cfg.testProxyPort,
        clashApiPort: cfg.clashApiPort,
        routingMode: cfg.routingMode,
        sourcesCount: (cfg.sources || []).length,
        slotsCount: (cfg.slots || []).length,
        appsCount: (cfg.apps || []).length,
        presetsCount: (cfg.presets || []).length
      };
      if (cfg.routerPort !== session.routerPort || cfg.clashApiPort !== session.clashApiPort) {
        checks.errors.push(
          `Port mismatch between session (${session.routerPort}/${session.clashApiPort}) and router-config.json (${cfg.routerPort}/${cfg.clashApiPort}).`
        );
      }
    } catch (err) {
      checks.errors.push(`Invalid router-config.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    checks.errors.push("router-config.json does not exist yet in KORD_DATA_DIR.");
  }

  if (checks.pidAlive) {
    try {
      checks.ui = await withCdp(session, async (cdp, target) => {
        const state = await cdp.evalJson(`(() => {
          const errEl = document.querySelector("#errorBanner");
          const activeTab = document.querySelector(".tab.is-active")?.dataset?.view || "";
          return {
            title: document.title,
            url: location.href,
            activeTab,
            hasBridge: Boolean(window.proxyStudio),
            sbMode: document.querySelector("#sbMode")?.textContent?.trim() || "",
            sbRouting: document.querySelector("#sbRouting")?.textContent?.trim() || "",
            sbDefault: document.querySelector("#sbDefault")?.textContent?.trim() || "",
            routerPortChip: document.querySelector("#btnCopyRouterPort")?.textContent?.trim() || "",
            errorVisible: Boolean(errEl && !errEl.hidden),
            errorText: errEl && !errEl.hidden ? (document.querySelector("#errorBannerText")?.textContent?.trim() || "") : ""
          };
        })()`);
        return { targetTitle: target.title, ...state };
      });
      checks.cdpReachable = true;
      if (checks.ui.title !== "KORD") {
        checks.errors.push(`Unexpected window title: "${checks.ui.title}"`);
      }
      if (!checks.ui.hasBridge) {
        checks.errors.push("Preload bridge window.proxyStudio is missing.");
      }
      if (checks.ui.errorVisible) {
        checks.errors.push(`Error banner visible: ${checks.ui.errorText}`);
      }
    } catch (err) {
      checks.errors.push(`CDP check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const healthy = checks.errors.length === 0;
  console.log(JSON.stringify({ ok: healthy, ...checks }, null, 2));
  if (!healthy) process.exitCode = 1;
}

function formatAxTree(nodes) {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const root = nodes.find((n) => !n.parentId) || nodes[0];
  if (!root) return "";
  const lines = [];

  function walk(nodeId, depth) {
    const node = byId.get(nodeId);
    if (!node) return;
    const role = node.role?.value || "";
    const name = node.name?.value ? String(node.name.value).replace(/\s+/g, " ").trim() : "";
    const val = node.value?.value !== undefined ? String(node.value.value).replace(/\s+/g, " ").trim() : "";
    const skipRoles = new Set(["none", "generic", "InlineTextBox", "StaticText"]);
    const interesting = !node.ignored && !skipRoles.has(role) && (name || val || ["RootWebArea", "tablist", "tab", "radiogroup", "radio", "button", "dialog", "textbox", "searchbox", "combobox", "checkbox", "main", "navigation", "complementary", "status", "table"].includes(role));

    if (interesting) {
      const props = [];
      for (const p of node.properties || []) {
        if (["selected", "checked", "pressed", "disabled", "expanded", "modal", "focused"].includes(p.name) && p.value?.value) {
          props.push(`${p.name}=${p.value.value}`);
        }
      }
      const indent = "  ".repeat(Math.min(depth, 12));
      const parts = [role];
      if (name) parts.push(`"${name}"`);
      if (val && val !== name) parts.push(`value="${val}"`);
      if (props.length) parts.push(`[${props.join(" ")}]`);
      lines.push(`${indent}- ${parts.join(" ")}`);
    }

    const nextDepth = interesting ? depth + 1 : depth;
    for (const cid of node.childIds || []) {
      walk(cid, nextDepth);
    }
  }

  walk(root.nodeId, 0);
  return lines.join("\n") + "\n";
}

function resolveArtifactPath(session, rawPath) {
  if (!rawPath) return "";
  if (rawPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rawPath)) {
    return rawPath;
  }
  return resolve(REPO_ROOT, rawPath);
}

async function cmdUi(subcmd, flags) {
  const session = await loadSession(flags["run-id"]);
  const locatorSpec = {
    role: typeof flags.role === "string" ? flags.role : "",
    name: typeof flags.name === "string" ? flags.name : "",
    selector: typeof flags.selector === "string" ? flags.selector : "",
    text: typeof flags.text === "string" ? flags.text : "",
    exact: Boolean(flags.exact),
    index: flags.index !== undefined ? Number(flags.index) : undefined
  };

  await withCdp(session, async (cdp) => {
    if (subcmd === "snapshot") {
      await cdp.send("Accessibility.enable");
      const { nodes } = await cdp.send("Accessibility.getFullAXTree");
      const text = formatAxTree(nodes || []);
      const outPath = flags.path ? resolveArtifactPath(session, String(flags.path)) : "";
      if (outPath) {
        await mkdir(dirname(outPath), { recursive: true });
        await writeFile(outPath, text, "utf8");
        console.log(JSON.stringify({ ok: true, path: outPath, lines: text.split("\n").length - 1 }, null, 2));
      } else {
        process.stdout.write(text);
      }
      return;
    }

    if (subcmd === "screenshot") {
      if (!flags.path) throw new Error("screenshot requires --path <file.png>");
      const outPath = resolveArtifactPath(session, String(flags.path));
      const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, Buffer.from(data, "base64"));
      console.log(JSON.stringify({ ok: true, path: outPath, bytes: Buffer.from(data, "base64").length }, null, 2));
      return;
    }

    if (subcmd === "state") {
      const info = await cdp.evalJson(`(() => {
        const openModal = document.querySelector(".overlay.open");
        const insp = document.querySelector("#inspector");
        const toastEl = document.querySelector("#toast");
        const errEl = document.querySelector("#errorBanner");
        return {
          title: document.title,
          activeTab: document.querySelector(".tab.is-active")?.dataset?.view || "",
          routingMode: document.querySelector(".rmode button.is-on")?.dataset?.rmode || "",
          engineMode: document.querySelector(".mode button.is-on")?.dataset?.mode || "",
          sbMode: document.querySelector("#sbMode")?.textContent?.trim() || "",
          sbRouting: document.querySelector("#sbRouting")?.textContent?.trim() || "",
          sbSysProxy: document.querySelector("#sbSysProxy")?.textContent?.trim() || "",
          sbDefault: document.querySelector("#sbDefault")?.textContent?.trim() || "",
          sbConns: document.querySelector("#sbConns")?.textContent?.trim() || "",
          counts: {
            apps: document.querySelector("#appsN")?.textContent?.trim() || "",
            slots: document.querySelector("#slotsN")?.textContent?.trim() || "",
            vpns: document.querySelector("#vpnsCount")?.textContent?.trim() || "",
            rules: document.querySelector("#rulesCount")?.textContent?.trim() || "",
            conns: document.querySelector("#connsCount")?.textContent?.trim() || ""
          },
          openModalId: openModal?.id || null,
          openModalTitle: openModal?.querySelector("h2")?.textContent?.trim() || null,
          inspectorOpen: Boolean(insp?.classList.contains("is-open")),
          inspectorTitle: insp?.classList.contains("is-open") ? (insp.querySelector(".i-title")?.textContent?.trim() || "") : null,
          toastVisible: Boolean(toastEl?.classList.contains("show")),
          toastText: toastEl?.querySelector("span")?.textContent?.trim() || "",
          errorVisible: Boolean(errEl && !errEl.hidden),
          errorText: errEl && !errEl.hidden ? (document.querySelector("#errorBannerText")?.textContent?.trim() || "") : "",
          probeVerdict: document.querySelector("#probeVerdict")?.innerText?.replace(/\\s+/g, " ").trim() || ""
        };
      })()`);
      console.log(JSON.stringify({ ok: true, state: info }, null, 2));
      return;
    }

    if (subcmd === "click") {
      const handleDialog = flags["accept-dialog"] ? "accept" : (flags["dismiss-dialog"] ? "dismiss" : null);
      const dialogs = [];
      if (handleDialog) {
        await cdp.send("Page.enable");
        cdp.on("Page.javascriptDialogOpening", (params) => {
          dialogs.push({ type: params.type, message: params.message, handled: handleDialog });
          void cdp.send("Page.handleJavaScriptDialog", { accept: handleDialog === "accept" }).catch(() => {});
        });
      }
      const targetInfo = await cdp.evalJson(`(() => {
        ${buildLocatorHelperScript()}
        const res = pickElement(${JSON.stringify(locatorSpec)});
        if (!res.ok) return res;
        const el = res.el;
        el.scrollIntoView({ block: "center", inline: "center" });
        const rect = el.getBoundingClientRect();
        return {
          ok: true,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          tag: el.tagName,
          id: el.id || "",
          name: accessibleName(el)
        };
      })()`);
      if (!targetInfo?.ok) throw new Error(targetInfo?.error || "Click target not found");
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: targetInfo.x, y: targetInfo.y, button: "left" });
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: targetInfo.x, y: targetInfo.y, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: targetInfo.x, y: targetInfo.y, button: "left", clickCount: 1 });
      await sleep(160);
      console.log(JSON.stringify({ ok: true, action: "click", target: targetInfo, ...(dialogs.length ? { dialogs } : {}) }, null, 2));
      return;
    }

    if (subcmd === "fill") {
      if (flags.value === undefined) throw new Error("fill requires --value <text>");
      const val = String(flags.value);
      const res = await cdp.evalJson(`(() => {
        ${buildLocatorHelperScript()}
        const picked = pickElement(${JSON.stringify(locatorSpec)});
        if (!picked.ok) return picked;
        const el = picked.el;
        el.scrollIntoView({ block: "center", inline: "center" });
        el.focus();
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, "value");
        if (desc?.set) desc.set.call(el, ${JSON.stringify(val)});
        else el.value = ${JSON.stringify(val)};
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, tag: el.tagName, id: el.id || "", name: accessibleName(el), valueLength: el.value.length };
      })()`);
      if (!res?.ok) throw new Error(res?.error || "Fill failed");
      await sleep(100);
      console.log(JSON.stringify({ ok: true, action: "fill", target: res }, null, 2));
      return;
    }

    if (subcmd === "select") {
      if (flags.value === undefined) throw new Error("select requires --value <optionValueOrLabel>");
      const want = String(flags.value);
      const res = await cdp.evalJson(`(() => {
        ${buildLocatorHelperScript()}
        const picked = pickElement(${JSON.stringify(locatorSpec)});
        if (!picked.ok) return picked;
        const el = picked.el;
        if (el.tagName !== "SELECT") return { ok: false, error: "Matched element is not a <select>: " + el.tagName };
        const opts = [...el.options];
        const match = opts.find((o) => o.value === ${JSON.stringify(want)}) ||
          opts.find((o) => o.textContent.trim().toLowerCase() === ${JSON.stringify(want.toLowerCase())}) ||
          opts.find((o) => o.textContent.trim().toLowerCase().includes(${JSON.stringify(want.toLowerCase())}));
        if (!match) return { ok: false, error: "Option not found: " + ${JSON.stringify(want)} };
        el.value = match.value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, id: el.id || "", selectedValue: match.value, selectedLabel: match.textContent.trim() };
      })()`);
      if (!res?.ok) throw new Error(res?.error || "Select failed");
      await sleep(120);
      console.log(JSON.stringify({ ok: true, action: "select", target: res }, null, 2));
      return;
    }

    if (subcmd === "press") {
      if (!flags.key) throw new Error("press requires --key <KeyName>");
      const key = String(flags.key);
      const keyMap = {
        Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
        Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
        Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }
      };
      const payload = keyMap[key] || { key, text: key.length === 1 ? key : undefined };
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...payload });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...payload });
      await sleep(100);
      console.log(JSON.stringify({ ok: true, action: "press", key }, null, 2));
      return;
    }

    if (subcmd === "wait") {
      const timeoutMs = Number(flags.timeout || 10000);
      const wantHidden = Boolean(flags.hidden);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const matched = await cdp.evalJson(`(() => {
          ${buildLocatorHelperScript()}
          const list = resolveElements(${JSON.stringify(locatorSpec)});
          return { count: list.length, sample: list[0] ? normText(list[0].innerText || list[0].textContent).slice(0, 120) : "" };
        })()`);
        if (wantHidden ? matched.count === 0 : matched.count > 0) {
          console.log(JSON.stringify({ ok: true, action: "wait", hidden: wantHidden, ...matched }, null, 2));
          return;
        }
        await sleep(150);
      }
      throw new Error(`Timed out waiting (${timeoutMs}ms) for ${JSON.stringify({ ...locatorSpec, hidden: wantHidden })}`);
    }

    throw new Error(`Unknown ui subcommand: ${subcmd}`);
  });
}

async function cmdInspectConfig(flags) {
  const session = await loadSession(flags["run-id"]);
  const configPath = join(session.dataDir, "router-config.json");
  const singboxPath = join(session.dataDir, "singbox-active.json");
  const config = existsSync(configPath) ? JSON.parse(await readFile(configPath, "utf8")) : null;
  let singboxSummary = null;
  if (existsSync(singboxPath)) {
    const sb = JSON.parse(await readFile(singboxPath, "utf8"));
    singboxSummary = {
      path: singboxPath,
      inbounds: (sb.inbounds || []).map((i) => ({ type: i.type, tag: i.tag, listen_port: i.listen_port })),
      outboundsCount: (sb.outbounds || []).length,
      outboundTags: (sb.outbounds || []).map((o) => o.tag),
      rulesCount: (sb.route?.rules || []).length,
      finalOutbound: sb.route?.final || ""
    };
  }
  console.log(JSON.stringify({ ok: true, configPath, config, singboxActive: singboxSummary }, null, 2));
}

async function cmdCleanup(flags) {
  const session = await loadSession(flags["run-id"]);
  let gracefulQuitSent = false;

  if (isPidAlive(session.pid)) {
    try {
      await withCdp(session, async (cdp) => {
        await cdp.evalJson("window.proxyStudio && window.proxyStudio.quitApp()", false);
      });
      gracefulQuitSent = true;
    } catch { /* fallback to PID termination below */ }

    const deadline = Date.now() + 4500;
    while (Date.now() < deadline && isPidAlive(session.pid)) {
      await sleep(150);
    }

    if (isPidAlive(session.pid)) {
      if (process.platform === "win32") {
        await execFileAsync("taskkill.exe", ["/PID", String(session.pid), "/T", "/F"], { timeout: 5000 }).catch(() => {});
      } else {
        try { process.kill(session.pid, "SIGTERM"); } catch { /* ignore */ }
      }
      await sleep(400);
    }
  }

  const stillAlive = isPidAlive(session.pid);
  const runDir = join(RUNS_DIR, session.runId);
  await rm(runDir, { recursive: true, force: true }).catch(() => {});

  if (existsSync(CURRENT_RUN_FILE)) {
    try {
      const cur = JSON.parse(await readFile(CURRENT_RUN_FILE, "utf8"));
      if (cur.runId === session.runId) {
        await rm(CURRENT_RUN_FILE, { force: true });
      }
    } catch { /* ignore */ }
  }

  let preservedArtifacts = [];
  if (existsSync(session.artifactsDir)) {
    const walk = async (dir, prefix = "") => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(join(dir, entry.name), rel);
        else preservedArtifacts.push(rel);
      }
    };
    await walk(session.artifactsDir);
  }

  console.log(JSON.stringify({
    ok: !stillAlive,
    runId: session.runId,
    pid: session.pid,
    gracefulQuitSent,
    processExited: !stillAlive,
    removedRunDir: runDir,
    artifactsDir: session.artifactsDir,
    preservedArtifacts
  }, null, 2));

  if (stillAlive) process.exitCode = 1;
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const [cmd, subcmd] = positionals;

  if (!cmd || cmd === "help" || flags.help) {
    console.log([
      "Usage: node .agents/skills/verify-kord/scripts/control-kord.mjs <command> [options]",
      "",
      "Commands:",
      "  launch [--run-id <id>] [--empty-dir] [--foreground] [--timeout <ms>]",
      "  doctor [--run-id <id>]",
      "  ui snapshot [--path <file>] [--run-id <id>]",
      "  ui screenshot --path <file.png> [--run-id <id>]",
      "  ui state [--run-id <id>]",
      "  ui click (--role <r> --name <n> | --selector <css> | --text <t>) [--exact] [--index <n>] [--accept-dialog|--dismiss-dialog]",
      "  ui fill (--role <r> --name <n> | --selector <css>) --value <text>",
      "  ui select (--role <r> --name <n> | --selector <css>) --value <opt>",
      "  ui press --key <Escape|Enter|Tab|...>",
      "  ui wait (--role <r> --name <n> | --selector <css> | --text <t>) [--hidden] [--timeout <ms>]",
      "  inspect-config [--run-id <id>]",
      "  cleanup [--run-id <id>]"
    ].join("\n"));
    return;
  }

  if (cmd === "launch") return cmdLaunch(flags);
  if (cmd === "doctor") return cmdDoctor(flags);
  if (cmd === "ui") return cmdUi(subcmd, flags);
  if (cmd === "inspect-config") return cmdInspectConfig(flags);
  if (cmd === "cleanup") return cmdCleanup(flags);

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }, null, 2));
  process.exit(1);
});
