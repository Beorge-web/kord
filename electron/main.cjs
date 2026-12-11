const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Tray } = require("electron");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const { existsSync, readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

const ROOT = join(__dirname, "..");
const RENDERER_DIR = join(ROOT, "renderer");
const ASSETS_DIR = join(ROOT, "assets");

// Keep legacy userData path so saved settings/cache stay intact across rename to KORD
app.setName("Kord");
const customUserDataDir = process.env.KORD_USER_DATA_DIR && process.env.KORD_USER_DATA_DIR.trim();
app.setPath(
  "userData",
  customUserDataDir ? resolve(customUserDataDir) : join(app.getPath("appData"), "ProxyRouterStudioApp")
);

let mainWindow = null;
let tray = null;
let isQuitting = false;
let isAdmin = false;
let currentConfig = null;
let router = null;
let storeMod = null;
let telemetryMod = null;
let singboxMod = null;
let activeResourceProbe = null;
let nextResourceProbeRunId = 0;
let autostartMod = null;
let subscriptionsMod = null;
let v2raynImportMod = null;
let appIconsMod = null;
let appIconManager = null;
const serverPingsBySource = {};
const startedMinimized = process.argv.includes("--minimized");

function getStandaloneExePath() {
  if (app.isPackaged) return process.execPath;
  const kordExe = join(ROOT, "release", "Kord-win32-x64", "Kord.exe");
  if (existsSync(kordExe)) return kordExe;
  const legacyExe = join(ROOT, "release", "Proxy Router Studio-win32-x64", "Proxy Router Studio.exe");
  return existsSync(legacyExe) ? legacyExe : kordExe;
}

// Single instance lock
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

const iconCache = new Map();

function loadAssetIcon(filename) {
  if (iconCache.has(filename)) return iconCache.get(filename);
  try {
    const buf = readFileSync(join(ASSETS_DIR, filename));
    const img = nativeImage.createFromBuffer(buf);
    iconCache.set(filename, img);
    return img;
  } catch {
    return nativeImage.createEmpty();
  }
}

function makeAppIcon() {
  return loadAssetIcon("icon.png");
}

function makeTrayIcon(mode = "monitor") {
  const file = mode === "tun" ? "tray-tun.png" : mode === "proxy" ? "tray-proxy.png" : "tray-monitor.png";
  return loadAssetIcon(file);
}

function updateTray() {
  if (!tray || !router) return;
  const st = router.getStatus();
  const engineLabel = st.mode === "tun" ? "TUN" : st.mode === "proxy" ? "Proxy" : "Выкл";
  const routingMode = currentConfig?.routingMode === "global" ? "global" : "split";
  const routingLabel = routingMode === "global" ? "Глобально" : "По правилам (Split)";
  tray.setImage(makeTrayIcon(st.mode));
  tray.setToolTip(`KORD — ${engineLabel} · ${routingLabel}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Движок: ${engineLabel} · ${routingLabel}`, enabled: false },
    { type: "separator" },
    { label: "Открыть окно", click: () => { mainWindow?.show(); mainWindow?.focus(); } },
    { type: "separator" },
    {
      label: "Движок: Выкл (мониторинг)",
      type: "radio",
      checked: st.mode === "monitor",
      click: async () => { await router.stop(); updateTray(); notifyRendererState(); }
    },
    {
      label: `Движок: Proxy (127.0.0.1:${currentConfig?.routerPort || 10800})`,
      type: "radio",
      checked: st.mode === "proxy",
      click: async () => {
        try { await router.start(currentConfig, "proxy"); } catch { /* handled */ }
        updateTray(); notifyRendererState();
      }
    },
    {
      label: isAdmin ? "Движок: TUN (игры + приложения)" : "Движок: TUN (нужны права админа)",
      type: "radio",
      checked: st.mode === "tun",
      enabled: isAdmin,
      click: async () => {
        try { await router.start(currentConfig, "tun"); } catch { /* handled */ }
        updateTray(); notifyRendererState();
      }
    },
    { type: "separator" },
    {
      label: "Режим: По правилам (Split)",
      type: "radio",
      checked: routingMode === "split",
      click: async () => {
        await enqueueConfigOp(async () => {
          if (currentConfig.routingMode === "split") return;
          const prevConfig = currentConfig;
          currentConfig = await storeMod.saveConfig({ ...currentConfig, routingMode: "split" });
          try { await router.applyConfigChange(prevConfig, currentConfig); } catch { /* handled */ }
          updateTray(); notifyRendererState();
        });
      }
    },
    {
      label: "Режим: Глобально",
      type: "radio",
      checked: routingMode === "global",
      click: async () => {
        await enqueueConfigOp(async () => {
          if (currentConfig.routingMode === "global") return;
          const prevConfig = currentConfig;
          currentConfig = await storeMod.saveConfig({ ...currentConfig, routingMode: "global" });
          try { await router.applyConfigChange(prevConfig, currentConfig); } catch { /* handled */ }
          updateTray(); notifyRendererState();
        });
      }
    },
    { type: "separator" },
    {
      label: "Выход (с откатом System Proxy)",
      click: async () => {
        isQuitting = true;
        await router.stop();
        app.quit();
      }
    }
  ]));
}

let lastSentWindowActivityKey = "";

function getWindowActivity() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { visible: false, focused: false };
  }
  return {
    visible: Boolean(mainWindow.isVisible() && !mainWindow.isMinimized()),
    focused: Boolean(mainWindow.isFocused())
  };
}

function notifyRendererWindowActivity(force = false) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const st = getWindowActivity();
  const key = `${st.visible ? 1 : 0}:${st.focused ? 1 : 0}`;
  if (!force && key === lastSentWindowActivityKey) return;
  lastSentWindowActivityKey = key;
  mainWindow.webContents.send("window-activity", st);
}

function notifyRendererState() {
  if (mainWindow && !mainWindow.isDestroyed() && router) {
    mainWindow.webContents.send("router-state", router.getStatus());
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 820,
    minWidth: 1080,
    minHeight: 660,
    show: !startedMinimized,
    frame: false,
    backgroundColor: "#121516",
    title: "KORD",
    icon: makeAppIcon(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(join(RENDERER_DIR, "index.html"));

  for (const ev of ["focus", "blur", "show", "hide", "minimize", "restore"]) {
    mainWindow.on(ev, () => notifyRendererWindowActivity());
  }
  mainWindow.webContents.on("did-finish-load", () => notifyRendererWindowActivity(true));

  mainWindow.on("close", (event) => {
    if (!isQuitting && tray) {
      event.preventDefault();
      mainWindow.hide();
      notifyRendererWindowActivity();
    }
  });
}

async function runStartupBootstrap() {
  try {
    const auto = currentConfig?.autostart;
    if (!auto) return;
    const hasConfiguredSlot = (currentConfig.slots || []).some((sl) => {
      const src = (currentConfig.sources || []).find((s) => s.id === sl.sourceId);
      return Boolean((src?.servers || []).some((srv) => !srv.disabled));
    });
    if (!hasConfiguredSlot) return;

    const desired = auto.startupMode || "monitor";
    if (desired === "proxy" || (desired === "tun" && isAdmin)) {
      if (router.getStatus().mode === "monitor") {
        router.appendLog(`Автозапуск режима: ${desired}`);
        try {
          await router.start(currentConfig, desired);
        } catch (firstErr) {
          if (desired === "tun" && firstErr?.code === "SINGBOX_START_TIMEOUT" && router.getStatus().mode === "monitor") {
            router.appendLog("TUN не успел открыться с первой попытки — повторный запуск...");
            await new Promise((r) => setTimeout(r, 1500));
            if (router.getStatus().mode === "monitor") {
              await router.start(currentConfig, desired);
            }
          } else {
            throw firstErr;
          }
        }
        updateTray();
        notifyRendererState();
      }
    } else if (desired === "tun" && !isAdmin) {
      router.appendLog("Авторежим TUN пропущен: приложение запущено без прав администратора.");
      await router.restoreSystemProxy(currentConfig.routerPort);
      telemetryMod?.invalidateSystemProxyCache?.();
    } else {
      await router.restoreSystemProxy(currentConfig.routerPort);
      telemetryMod?.invalidateSystemProxyCache?.();
    }
  } catch (err) {
    router.appendLog(`Ошибка автостарта: ${err instanceof Error ? err.message : String(err)}`);
    updateTray();
    notifyRendererState();
  }
}

let configOpChain = Promise.resolve();
function enqueueConfigOp(fn) {
  const run = configOpChain.then(fn, fn);
  configOpChain = run.catch(() => {});
  return run;
}

async function applyRouterConfigChange(prevConfig) {
  try {
    const res = await router.applyConfigChange(prevConfig, currentConfig);
    return { error: null, live: Boolean(res?.live), reloaded: Boolean(res?.reloaded), closed: Number(res?.closed) || 0 };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err), live: false, reloaded: false, closed: 0 };
  }
}

async function reloadRouterIfActive() {
  if (router.getStatus().mode === "monitor") return null;
  try {
    await router.reloadIfActive(currentConfig);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function repointDeletedSlotTargets(config, deletedSlotIds) {
  const removedTargets = new Set([...deletedSlotIds].map((id) => `slot:${id}`));
  const nextApps = (config.apps || []).map((a) => {
    const target = removedTargets.has(a.target) ? "direct" : a.target;
    const portRoutes = Array.isArray(a.portRoutes)
      ? a.portRoutes.map((pr) => ({
          ...pr,
          target: removedTargets.has(pr.target) ? "direct" : pr.target
        }))
      : undefined;
    return { ...a, target, ...(portRoutes ? { portRoutes } : {}) };
  });
  const nextDefault = removedTargets.has(config.defaultTarget) ? "direct" : config.defaultTarget;
  const nextGlobalSlotId = deletedSlotIds.has(config.globalSlotId) ? "" : config.globalSlotId;
  return { apps: nextApps, defaultTarget: nextDefault, globalSlotId: nextGlobalSlotId };
}

function extractRunningNamesFromSnapshot(snapshot) {
  const names = new Set();
  if (Array.isArray(snapshot?.runningUserApps)) {
    for (const n of snapshot.runningUserApps) {
      if (typeof n === "string" && n) names.add(n.toLowerCase());
    }
  }
  if (Array.isArray(snapshot?.apps)) {
    for (const a of snapshot.apps) {
      if (!a?.running) continue;
      const procs = Array.isArray(a.processes) ? a.processes : [];
      const anyKnown = procs.some((p) => {
        const lower = String(p || "").trim().toLowerCase();
        return lower && names.has(lower.includes(".") ? lower : `${lower}.exe`);
      });
      if (!anyKnown) {
        for (const p of procs) {
          const lower = String(p || "").trim().toLowerCase();
          if (lower) names.add(lower.includes(".") ? lower : `${lower}.exe`);
        }
      }
    }
  }
  return names;
}

app.whenReady().then(async () => {
  if (!gotTheLock) return;
  storeMod = await import("../core/store.mjs");
  telemetryMod = await import("../core/telemetry.mjs");
  singboxMod = await import("../core/singbox-engine.mjs");
  autostartMod = await import("../core/autostart.mjs");
  subscriptionsMod = await import("../core/subscriptions.mjs");
  v2raynImportMod = await import("../core/v2rayn-import.mjs");
  appIconsMod = await import("../core/app-icons.mjs");
  appIconManager = appIconsMod.createAppIconManager({
    getFileIcon: (exePath) => app.getFileIcon(exePath, { size: "normal" }),
    onUpdated: (icons) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("apps-icons-updated", { icons });
      }
    }
  });
  router = new singboxMod.SingBoxController({
    onChange: () => {
      telemetryMod?.invalidateSystemProxyCache?.();
      updateTray();
      notifyRendererState();
    }
  });

  currentConfig = await storeMod.loadConfig();
  isAdmin = await telemetryMod.checkIsAdmin();
  createWindow();

  const trayImg = makeTrayIcon("monitor");
  if (!trayImg.isEmpty()) {
    tray = new Tray(trayImg);
    tray.on("click", () => {
      if (!mainWindow) return;
      if (mainWindow.isVisible()) mainWindow.hide();
      else { mainWindow.show(); mainWindow.focus(); }
    });
    updateTray();
  }

  // Auto-enable configured router mode asynchronously when VPN slots are configured
  void runStartupBootstrap();

  ipcMain.handle("app:init", async () => {
    currentConfig = await storeMod.loadConfig();
    const snapshot = await telemetryMod.collectWindowsSnapshot(currentConfig, { serverPingsBySource, forceSystemProxy: true });
    void appIconManager.ensureIcons(currentConfig?.apps || [], {
      runningNames: extractRunningNamesFromSnapshot(snapshot),
      snapshotApps: snapshot?.apps
    });
    return { isAdmin, config: currentConfig, router: router.getStatus(), snapshot, windowActivity: getWindowActivity() };
  });

  ipcMain.handle("app:snapshot", async () => {
    const [snapshot, liveConnections] = await Promise.all([
      telemetryMod.collectWindowsSnapshot(currentConfig, { serverPingsBySource }),
      router.getLiveConnections()
    ]);
    if (appIconManager.hasUncachedRunningApps(snapshot?.apps || [])) {
      void appIconManager.ensureIcons(currentConfig?.apps || [], {
        runningNames: extractRunningNamesFromSnapshot(snapshot),
        snapshotApps: snapshot?.apps
      });
    }
    return { isAdmin, config: currentConfig, router: router.getStatus(), snapshot, liveConnections };
  });

  ipcMain.handle("apps:getIcons", async () => {
    const apps = currentConfig?.apps || [];
    const icons = appIconManager.getCachedIcons(apps);
    void appIconManager.ensureIcons(apps);
    return { icons };
  });

  ipcMain.handle("config:save", async (_evt, nextConfig) => {
    return enqueueConfigOp(async () => {
      const prevConfig = currentConfig;
      currentConfig = await storeMod.saveConfig(nextConfig);
      const applied = await applyRouterConfigChange(prevConfig);
      updateTray();
      void appIconManager.ensureIcons(currentConfig?.apps || []);
      if (applied.error) {
        return { config: currentConfig, router: router.getStatus(), error: applied.error };
      }
      return {
        config: currentConfig,
        router: router.getStatus(),
        live: applied.live,
        reloaded: applied.reloaded,
        closed: applied.closed
      };
    });
  });

  ipcMain.handle("router:setMode", async (_evt, mode) => {
    if (mode === "tun" && !isAdmin) {
      return { ok: false, needsAdmin: true, error: "Для Game TUN нужны права администратора." };
    }
    try {
      const st = await router.start(currentConfig, mode);
      telemetryMod?.invalidateSystemProxyCache?.();
      updateTray();
      return { ok: true, router: st };
    } catch (err) {
      telemetryMod?.invalidateSystemProxyCache?.();
      updateTray();
      return { ok: false, error: err instanceof Error ? err.message : String(err), router: router.getStatus() };
    }
  });

  ipcMain.handle("router:clearError", () => {
    router.clearLastError();
    return { ok: true, router: router.getStatus() };
  });

  ipcMain.handle("router:validate", async (_evt, mode) => {
    return singboxMod.validateSingBoxConfig(currentConfig, mode || "proxy");
  });

  ipcMain.handle("router:resetAppConns", async (_evt, processes) => {
    const closed = await router.resetAppConnections(processes);
    return { closed };
  });

  // --- Built-in VPN / Subscription management ---

  ipcMain.handle("vpn:import", async (_evt, payload) => {
    return enqueueConfigOp(async () => {
      try {
        const { input, name = "", customHwid = "", userAgentMode = "auto" } = payload || {};
        const imported = await subscriptionsMod.importVpnInput(input, {
          name,
          hwid: (customHwid && customHwid.trim()) || currentConfig.hwid,
          userAgentMode
        });
        const shortId = crypto.randomBytes(4).toString("hex");
        const sourceId = `src-${shortId}`;
        const slotId = `slot-${shortId}`;

        const newSource = {
          ...imported,
          id: sourceId,
          customHwid: typeof customHwid === "string" ? customHwid.trim() : "",
          userAgentMode: userAgentMode || imported.userAgentMode || "auto"
        };

        const usedColors = new Set((currentConfig.slots || []).map((s) => s.color));
        const color =
          storeMod.SLOT_COLORS.find((c) => !usedColors.has(c)) ||
          storeMod.SLOT_COLORS[(currentConfig.slots || []).length % storeMod.SLOT_COLORS.length];

        const newSlot = {
          id: slotId,
          sourceId,
          name: newSource.name,
          color,
          isCopy: false,
          selectedServerId: newSource.servers[0]?.id || "__auto__",
          routing: storeMod.createDefaultSlotRouting(),
          fallback: storeMod.createDefaultSlotFallback()
        };

        currentConfig = await storeMod.saveConfig({
          ...currentConfig,
          sources: [...(currentConfig.sources || []), newSource],
          slots: [...(currentConfig.slots || []), newSlot],
          globalSlotId: currentConfig.globalSlotId || slotId
        });

        const savedSlot = (currentConfig.slots || []).find((s) => s.id === slotId) || newSlot;
        const savedSource = (currentConfig.sources || []).find((s) => s.id === sourceId) || newSource;
        const reloadErr = await reloadRouterIfActive();
        updateTray();
        return {
          ok: true,
          sourceId,
          slotId,
          source: savedSource,
          slot: savedSlot,
          config: currentConfig,
          router: router.getStatus(),
          ...(reloadErr ? { warning: reloadErr } : {})
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
  });

  ipcMain.handle("vpn:refreshSource", async (_evt, sourceId) => {
    return enqueueConfigOp(async () => {
      try {
        const src = (currentConfig.sources || []).find((s) => s.id === sourceId);
        if (!src) return { ok: false, error: "Источник VPN не найден" };
        if (src.kind !== "subscription" || !src.url) {
          return { ok: false, error: "Обновлять можно только URL-подписки" };
        }

        const sub = await subscriptionsMod.fetchSubscription(src.url, {
          hwid: src.customHwid || currentConfig.hwid,
          userAgentMode: src.userAgentMode || "auto"
        });

        const prevDisabled = (src.servers || []).filter((srv) => srv.disabled);
        const fullServerSig = (srv) => {
          const obSummary = (srv.outbounds || [])
            .map((o) => `${o?.type || ""}|${o?.server || ""}|${o?.server_port || ""}|${o?.uuid || o?.password || ""}|${o?.transport?.type || ""}|${o?.transport?.path || ""}|${o?.tls?.server_name || ""}`)
            .join(";");
          return [
            String(srv.name || "").trim().toLowerCase(),
            String(srv.protocol || "").trim().toLowerCase(),
            String(srv.security || "").trim().toLowerCase(),
            String(srv.transport || "").trim().toLowerCase(),
            String(srv.server || "").trim().toLowerCase(),
            Number(srv.port) || 443,
            obSummary
          ].join("|");
        };

        const consumedOld = new Set();
        const isDisabledNew = new Array((sub.servers || []).length).fill(false);

        // Pass 1: exact 1-to-1 match by id or rawUri
        (sub.servers || []).forEach((srv, idx) => {
          const matchIdx = prevDisabled.findIndex((old, oi) =>
            !consumedOld.has(oi) && (old.id === srv.id || (srv.rawUri && old.rawUri && old.rawUri === srv.rawUri))
          );
          if (matchIdx >= 0) {
            consumedOld.add(matchIdx);
            isDisabledNew[idx] = true;
          }
        });

        // Pass 2: 1-to-1 fallback match by full protocol/host/port/outbound signature
        const prevSigs = prevDisabled.map(fullServerSig);
        (sub.servers || []).forEach((srv, idx) => {
          if (isDisabledNew[idx]) return;
          const sig = fullServerSig(srv);
          const matchIdx = prevDisabled.findIndex((_old, oi) => !consumedOld.has(oi) && prevSigs[oi] === sig);
          if (matchIdx >= 0) {
            consumedOld.add(matchIdx);
            isDisabledNew[idx] = true;
          }
        });

        const mergedServers = (sub.servers || []).map((srv, idx) =>
          isDisabledNew[idx] ? { ...srv, disabled: true } : srv
        );

        const nextSources = (currentConfig.sources || []).map((s) => {
          if (s.id !== sourceId) return s;
          return {
            ...s,
            servers: mergedServers,
            updateIntervalHours: sub.updateHours || s.updateIntervalHours || 6,
            lastUpdatedAt: Date.now(),
            meta: {
              title: sub.title || s.meta?.title || "",
              upload: sub.userinfo?.upload || 0,
              download: sub.userinfo?.download || 0,
              total: sub.userinfo?.total || 0,
              expire: sub.userinfo?.expire || 0,
              warning: sub.warning || ""
            }
          };
        });

        const enabledServers = mergedServers.filter((s) => !s.disabled);
        const validEnabledIds = new Set(enabledServers.map((s) => s.id));
        const nextSlots = (currentConfig.slots || []).map((sl) => {
          if (sl.sourceId !== sourceId) return sl;
          if (sl.selectedServerId === "__auto__") return sl;
          if (validEnabledIds.has(sl.selectedServerId)) return sl;
          return { ...sl, selectedServerId: enabledServers[0]?.id || "__auto__" };
        });

        currentConfig = await storeMod.saveConfig({
          ...currentConfig,
          sources: nextSources,
          slots: nextSlots
        });

        await reloadRouterIfActive();
        updateTray();
        return {
          ok: true,
          config: currentConfig,
          router: router.getStatus(),
          serverCount: sub.servers.length,
          warning: sub.warning || ""
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
  });

  ipcMain.handle("vpn:pingSource", async (_evt, sourceId) => {
    try {
      const pings = await router.pingSourceServers(currentConfig, sourceId);
      serverPingsBySource[sourceId] = pings;
      return { ok: true, pings };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), pings: {} };
    }
  });

  ipcMain.handle("vpn:setServersDisabled", async (_evt, { changes = [] } = {}) => {
    return enqueueConfigOp(async () => {
      try {
        const list = Array.isArray(changes) ? changes : [];
        if (list.length === 0) {
          return { ok: true, changedCount: 0, disabledDelta: 0, enabledDelta: 0, switchedNotes: [], noActiveLeft: false, config: currentConfig, router: router.getStatus() };
        }

        const next = structuredClone(currentConfig);
        let changedCount = 0;
        let disabledDelta = 0;
        let enabledDelta = 0;
        let lastSrvName = "";
        let lastNextDisabled = false;
        const touchedSources = new Set();

        for (const ch of list) {
          if (!ch || typeof ch !== "object") continue;
          const src = (next.sources || []).find((s) => s.id === ch.sourceId);
          if (!src) continue;
          const srv = (src.servers || []).find((x) => x.id === ch.serverId);
          if (!srv) continue;
          const nextDisabled = Boolean(ch.disabled);
          if (Boolean(srv.disabled) === nextDisabled) continue;
          if (nextDisabled) {
            srv.disabled = true;
            disabledDelta += 1;
          } else {
            delete srv.disabled;
            enabledDelta += 1;
          }
          changedCount += 1;
          lastSrvName = srv.name || srv.id;
          lastNextDisabled = nextDisabled;
          touchedSources.add(src.id);
        }

        if (changedCount === 0) {
          return { ok: true, changedCount: 0, disabledDelta: 0, enabledDelta: 0, switchedNotes: [], noActiveLeft: false, config: currentConfig, router: router.getStatus() };
        }

        const switchedNotes = [];
        let noActiveLeft = false;
        for (const sourceId of touchedSources) {
          const src = (next.sources || []).find((s) => s.id === sourceId);
          if (!src) continue;
          const enabledList = (src.servers || []).filter((x) => !x.disabled);
          if (enabledList.length === 0) noActiveLeft = true;
          for (const sl of next.slots || []) {
            if (sl.sourceId !== sourceId) continue;
            if (sl.selectedServerId === "__auto__") continue;
            if (enabledList.length > 0 && !enabledList.some((x) => x.id === sl.selectedServerId)) {
              sl.selectedServerId = enabledList[0].id;
              switchedNotes.push(`${sl.name} → ${enabledList[0].name}`);
            }
          }
        }

        currentConfig = await storeMod.saveConfig(next);
        const err = await reloadRouterIfActive();
        updateTray();
        return {
          ok: !err,
          ...(err ? { error: err } : {}),
          changedCount,
          disabledDelta,
          enabledDelta,
          lastSrvName,
          lastNextDisabled,
          switchedNotes,
          noActiveLeft,
          config: currentConfig,
          router: router.getStatus()
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          config: currentConfig,
          router: router.getStatus()
        };
      }
    });
  });

  ipcMain.handle("vpn:switchSlotServer", async (_evt, { slotId, serverId } = {}) => {
    return enqueueConfigOp(async () => {
      try {
        const existing = (currentConfig.slots || []).find((s) => s.id === slotId);
        if (!existing) return { ok: false, error: "VPN-слот не найден", config: currentConfig, router: router.getStatus() };
        const slotSrc = (currentConfig.sources || []).find((s) => s.id === existing.sourceId);
        if (serverId !== "__auto__") {
          const targetSrv = (slotSrc?.servers || []).find((s) => s.id === serverId);
          if (targetSrv?.disabled) {
            return { ok: false, error: "Этот сервер отключён — сначала включите его в Подписках", config: currentConfig, router: router.getStatus() };
          }
        }

        const candidateConfig = storeMod.normalizeConfig({
          ...currentConfig,
          slots: (currentConfig.slots || []).map((sl) =>
            sl.id === slotId ? { ...sl, selectedServerId: serverId } : sl
          )
        });

        const isRunning = router.getStatus().mode !== "monitor";
        let live = false;
        if (isRunning) {
          const liveRes = await router.switchSlotServerLive(candidateConfig, slotId, serverId);
          live = Boolean(liveRes.live);
          if (!live) {
            return {
              ok: false,
              live: false,
              error: "Не удалось переключить сервер на лету (Clash API не ответил) — действующее подключение сохранено",
              config: currentConfig,
              router: router.getStatus()
            };
          }
        }

        currentConfig = await storeMod.saveConfig(candidateConfig);
        updateTray();
        return {
          ok: true,
          live,
          config: currentConfig,
          router: router.getStatus()
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          config: currentConfig,
          router: router.getStatus()
        };
      }
    });
  });

  ipcMain.handle("vpn:updateSlotFallback", async (_evt, { slotId, fallback, patch } = {}) => {
    return enqueueConfigOp(async () => {
      try {
        const existing = (currentConfig.slots || []).find((s) => s.id === slotId);
        if (!existing) return { ok: false, error: "VPN-слот не найден", config: currentConfig, router: router.getStatus() };

        const mergedFallback = patch && typeof patch === "object"
          ? { ...(existing.fallback || storeMod.createDefaultSlotFallback()), ...patch }
          : fallback;

        const nextSlots = (currentConfig.slots || []).map((sl) =>
          sl.id === slotId ? { ...sl, fallback: mergedFallback } : sl
        );
        currentConfig = await storeMod.saveConfig({ ...currentConfig, slots: nextSlots });
        const upd = await router.updateFallbackConfig(currentConfig, slotId);
        updateTray();
        return {
          ok: Boolean(upd.ok),
          ...(upd.error ? { error: upd.error } : {}),
          config: currentConfig,
          router: upd.router || router.getStatus()
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          config: currentConfig,
          router: router.getStatus()
        };
      }
    });
  });

  ipcMain.handle("vpn:checkSlotFallbackNow", async (_evt, slotId) => {
    try {
      return await router.checkSlotFallbackNow(currentConfig, slotId);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), router: router.getStatus() };
    }
  });

  ipcMain.handle("vpn:suggestSlotFallback", async (_evt, payload) => {
    try {
      const slotId = typeof payload === "string" ? payload : payload?.slotId;
      const options = typeof payload === "object" && payload?.options ? payload.options : {};
      const res = await router.suggestSlotFallbackChain(currentConfig, slotId, options);
      if (res?.sourceId && res?.sourcePings) {
        serverPingsBySource[res.sourceId] = {
          ...(serverPingsBySource[res.sourceId] || {}),
          ...res.sourcePings
        };
      }
      return res;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle("vpn:restoreSlotFallback", async (_evt, slotId) => {
    try {
      return await router.restoreSlotFallbackPrimary(currentConfig, slotId);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), router: router.getStatus() };
    }
  });

  ipcMain.handle("vpn:duplicateSlot", async (_evt, slotId) => {
    return enqueueConfigOp(async () => {
      try {
        const orig = (currentConfig.slots || []).find((s) => s.id === slotId);
        if (!orig) return { ok: false, error: "VPN-слот не найден" };

        const copyId = `slot-${crypto.randomBytes(4).toString("hex")}`;
        const usedColors = new Set((currentConfig.slots || []).map((s) => s.color));
        const nextColor =
          storeMod.SLOT_COLORS.find((c) => !usedColors.has(c)) ||
          storeMod.SLOT_COLORS[(currentConfig.slots || []).length % storeMod.SLOT_COLORS.length];

        const copy = {
          ...structuredClone(orig),
          id: copyId,
          name: `${orig.name} (копия)`,
          color: nextColor,
          isCopy: true,
          localPort: undefined
        };

        currentConfig = await storeMod.saveConfig({
          ...currentConfig,
          slots: [...(currentConfig.slots || []), copy]
        });

        const savedCopy = (currentConfig.slots || []).find((s) => s.id === copy.id) || copy;
        await reloadRouterIfActive();
        updateTray();
        return {
          ok: true,
          slotId: savedCopy.id,
          slot: savedCopy,
          config: currentConfig,
          router: router.getStatus()
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
  });

  ipcMain.handle("vpn:deleteSlot", async (_evt, slotId) => {
    return enqueueConfigOp(async () => {
      try {
        const deletedIds = new Set([slotId]);
        const nextSlots = (currentConfig.slots || []).filter((s) => s.id !== slotId);
        const repointed = repointDeletedSlotTargets(currentConfig, deletedIds);

        currentConfig = await storeMod.saveConfig({
          ...currentConfig,
          slots: nextSlots,
          ...repointed
        });

        await reloadRouterIfActive();
        updateTray();
        return { ok: true, config: currentConfig, router: router.getStatus() };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
  });

  ipcMain.handle("vpn:deleteSource", async (_evt, sourceId) => {
    return enqueueConfigOp(async () => {
      try {
        const deletedSlotIds = new Set(
          (currentConfig.slots || []).filter((sl) => sl.sourceId === sourceId).map((sl) => sl.id)
        );
        const nextSources = (currentConfig.sources || []).filter((s) => s.id !== sourceId);
        const nextSlots = (currentConfig.slots || []).filter((sl) => sl.sourceId !== sourceId);
        const repointed = repointDeletedSlotTargets(currentConfig, deletedSlotIds);
        delete serverPingsBySource[sourceId];

        currentConfig = await storeMod.saveConfig({
          ...currentConfig,
          sources: nextSources,
          slots: nextSlots,
          ...repointed
        });

        await reloadRouterIfActive();
        updateTray();
        return { ok: true, config: currentConfig, router: router.getStatus() };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
  });

  // --- Rules, v2rayN importer & live probe ---

  ipcMain.handle("rules:importV2rayN", async (_ev, explicitPath) => {
    try {
      let dbPath = typeof explicitPath === "string" && explicitPath.trim() ? explicitPath.trim() : "";
      if (!dbPath) {
        const picked = await dialog.showOpenDialog(mainWindow || undefined, {
          title: "Выберите базу правил v2rayN (guiNDB.db)",
          properties: ["openFile"],
          filters: [
            { name: "v2rayN SQLite DB", extensions: ["db"] },
            { name: "Все файлы", extensions: ["*"] }
          ]
        });
        if (picked.canceled || !picked.filePaths?.[0]) {
          return { ok: true, canceled: true, importedCount: 0, config: currentConfig };
        }
        dbPath = picked.filePaths[0];
      }

      const res = v2raynImportMod.importRulesFromV2rayN(dbPath);
      if (!res.ok) return { ok: false, error: res.error };

      const existing = currentConfig.presets || [];
      const existingNames = new Set(existing.map((p) => String(p.name || "").trim().toLowerCase()));
      const existingIds = new Set(existing.map((p) => p.id));

      const toAdd = [];
      for (const p of res.presets || []) {
        const lowerName = String(p.name || "").trim().toLowerCase();
        if (!lowerName || existingNames.has(lowerName) || existingIds.has(p.id)) continue;
        existingNames.add(lowerName);
        existingIds.add(p.id);
        toAdd.push({
          id: p.id,
          name: p.name,
          globalDirect: false,
          domains: p.domains || [],
          ips: p.ips || [],
          processes: p.processes || [],
          ports: p.ports || [],
          protocols: p.protocols || [],
          network: p.network || ""
        });
      }

      if (toAdd.length > 0) {
        currentConfig = await storeMod.saveConfig({
          ...currentConfig,
          presets: [...existing, ...toAdd]
        });
      }

      return {
        ok: true,
        importedCount: toAdd.length,
        presets: currentConfig.presets,
        config: currentConfig
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle("rules:probe", async (_evt, payload) => {
    return singboxMod.evaluateProbe(currentConfig, payload || {});
  });

  ipcMain.handle("rules:cancelProbeConfigs", () => {
    if (activeResourceProbe) {
      try { activeResourceProbe.abortController.abort(); } catch { /* ignore */ }
    }
    return { ok: true };
  });

  ipcMain.handle("rules:probeConfigs", async (_evt, payload = {}) => {
    let parsedTarget;
    try {
      parsedTarget = telemetryMod.parseResourceProbeTarget(payload?.address || "");
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const scope = payload?.scope === "slots" ? "slots" : "all";
    const timeoutSec = Math.max(3, Math.min(20, Number(payload?.timeoutSec) || 8));

    if (activeResourceProbe) {
      try { activeResourceProbe.abortController.abort(); } catch { /* ignore */ }
    }

    const runId = ++nextResourceProbeRunId;
    const abortController = new AbortController();
    const { signal } = abortController;
    activeResourceProbe = { runId, abortController };

    const cfg = currentConfig;
    const candidates = [
      {
        id: "direct",
        kind: "direct",
        outboundTag: "direct",
        name: "Напрямую",
        subtitle: "Провайдер / без VPN",
        color: "#7bd389",
        sourceId: null,
        sourceName: null,
        serverId: null,
        slotId: null,
        slotIds: [],
        activeSlotIds: [],
        protocol: "",
        serverHost: ""
      }
    ];

    if (scope === "slots") {
      const sourcesById = new Map((cfg.sources || []).map((s) => [s.id, s]));
      for (const slot of cfg.slots || []) {
        const src = sourcesById.get(slot.sourceId);
        const enabledSrvs = (src?.servers || []).filter((s) => !s.disabled);
        if (!enabledSrvs.length) continue;
        const activeSrv = slot.selectedServerId === "__auto__"
          ? null
          : enabledSrvs.find((s) => s.id === slot.selectedServerId) || enabledSrvs[0];
        const activeLabel = slot.selectedServerId === "__auto__"
          ? "Авто (лучший)"
          : (activeSrv?.name || "—");
        candidates.push({
          id: `slot:${slot.id}`,
          kind: "slot",
          outboundTag: singboxMod.getSlotTag(slot.id),
          name: slot.name,
          subtitle: `${src.name} · ${activeLabel}`,
          color: slot.color || "#f08a4b",
          sourceId: src.id,
          sourceName: src.name,
          serverId: slot.selectedServerId,
          slotId: slot.id,
          slotIds: [slot.id],
          activeSlotIds: [slot.id],
          protocol: activeSrv?.protocol || "",
          serverHost: activeSrv?.server || ""
        });
      }
    } else {
      const slotsBySource = new Map();
      for (const slot of cfg.slots || []) {
        if (!slotsBySource.has(slot.sourceId)) slotsBySource.set(slot.sourceId, []);
        slotsBySource.get(slot.sourceId).push(slot);
      }
      for (const src of cfg.sources || []) {
        const srcSlots = slotsBySource.get(src.id) || [];
        for (const srv of src.servers || []) {
          if (srv.disabled) continue;
          if (!Array.isArray(srv.outbounds) || srv.outbounds.length === 0) continue;
          const activeSlotIds = srcSlots.filter((sl) => sl.selectedServerId === srv.id).map((sl) => sl.id);
          const primarySlot = srcSlots.find((sl) => sl.selectedServerId === srv.id) || srcSlots[0] || null;
          candidates.push({
            id: `node:${src.id}:${srv.id}`,
            kind: "server",
            outboundTag: singboxMod.getNodeTag(src.id, srv.id),
            name: srv.name,
            subtitle: [src.name, srv.protocol, srv.server].filter(Boolean).join(" · "),
            color: primarySlot?.color || "#f08a4b",
            sourceId: src.id,
            sourceName: src.name,
            serverId: srv.id,
            slotId: primarySlot?.id || null,
            slotIds: srcSlots.map((sl) => sl.id),
            activeSlotIds,
            protocol: srv.protocol || "",
            serverHost: srv.server || ""
          });
        }
      }
    }

    const emitProgress = (msg) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("rules:probeConfigsProgress", msg);
      }
    };

    const total = candidates.length;
    const resultsById = new Map(
      candidates.map((c) => [c.id, { ...c, status: "pending", tier: 5, statusLabel: "Ожидание…" }])
    );
    let done = 0;

    emitProgress({
      runId,
      phase: "start",
      target: parsedTarget,
      scope,
      total,
      done: 0,
      candidates: candidates.map((c) => resultsById.get(c.id))
    });

    const runQueue = async (testProxyPort) => {
      const queue = [...candidates];
      const concurrency = Math.min(6, queue.length);
      const worker = async () => {
        while (queue.length > 0 && !signal.aborted) {
          const item = queue.shift();
          if (!item) break;
          const probeRes = await telemetryMod.probeResourceThroughOutbound(parsedTarget, {
            outboundTag: item.outboundTag,
            testProxyPort,
            timeoutSec,
            signal
          });
          if (signal.aborted || probeRes.aborted) break;
          const completed = { ...item, ...probeRes, testedAt: Date.now() };
          resultsById.set(item.id, completed);
          done += 1;
          emitProgress({
            runId,
            phase: "item",
            target: parsedTarget,
            scope,
            total,
            done,
            item: completed
          });
        }
      };
      await Promise.all(Array.from({ length: concurrency }, worker));
    };

    try {
      const hasVpnCandidates = candidates.some((c) => c.outboundTag !== "direct");
      if (!hasVpnCandidates) {
        await runQueue(null);
      } else {
        const needsAutoUrltest = scope === "slots" && candidates.some((c) => {
          if (c.kind !== "slot" || c.serverId !== "__auto__") return false;
          const src = (cfg.sources || []).find((s) => s.id === c.sourceId);
          return (src?.servers || []).filter((s) => !s.disabled).length > 1;
        });
        await router.withTestRuntime(
          cfg,
          ({ testProxyPort }) => runQueue(testProxyPort),
          { skipAutoUrltest: !needsAutoUrltest, signal }
        );
      }

      const finalResults = [...resultsById.values()]
        .filter((r) => !signal.aborted || r.status !== "pending")
        .sort(telemetryMod.compareResourceProbeResults);

      const summary = {
        ok: true,
        runId,
        target: parsedTarget,
        scope,
        total,
        done,
        aborted: signal.aborted,
        results: finalResults
      };
      emitProgress({ ...summary, phase: "done" });
      return summary;
    } catch (err) {
      const aborted = signal.aborted;
      const finalResults = [...resultsById.values()]
        .filter((r) => r.status !== "pending")
        .sort(telemetryMod.compareResourceProbeResults);
      const errMsg = aborted ? "Проверка остановлена" : (err instanceof Error ? err.message : String(err));
      const payloadOut = {
        ok: aborted,
        runId,
        target: parsedTarget,
        scope,
        total,
        done,
        aborted,
        error: aborted ? null : errMsg,
        results: finalResults
      };
      emitProgress({ ...payloadOut, phase: "done" });
      return payloadOut;
    } finally {
      if (activeResourceProbe?.runId === runId) {
        activeResourceProbe = null;
      }
    }
  });

  // --- Live process inspector ---

  ipcMain.handle("proc:inspect", async (_evt, appDesc) => {
    const live = await router.getLiveConnections();
    return telemetryMod.inspectProcessConnections(appDesc, currentConfig, live, {
      forceFresh: Boolean(appDesc?.forceFresh)
    });
  });

  ipcMain.handle("proc:clearHistory", async (_evt, appId) => {
    telemetryMod.clearProcessInspectionHistory(appId);
    return { ok: true };
  });

  // --- Standalone Windows autostart ---

  ipcMain.handle("autostart:status", async () => {
    return autostartMod.getWindowsAutostartStatus(getStandaloneExePath());
  });

  ipcMain.handle("autostart:install", async (_evt, opts) => {
    const startMinimized = opts?.startMinimized ?? currentConfig?.autostart?.startMinimized ?? true;
    return autostartMod.installWindowsAutostart({
      exePath: getStandaloneExePath(),
      startMinimized,
      isAdmin
    });
  });

  ipcMain.handle("autostart:remove", async () => {
    return autostartMod.removeWindowsAutostart({ isAdmin });
  });

  // --- Live exit ping & Twitch tests ---

  ipcMain.handle("test:ping", async (_evt, target) => {
    if (target === "direct") {
      return telemetryMod.runPingTest("direct");
    }
    try {
      return await router.withTestRuntime(currentConfig, ({ testProxyPort }) =>
        telemetryMod.runPingTest(target, { testProxyPort })
      );
    } catch (err) {
      return {
        ping: {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          testedAt: Date.now()
        }
      };
    }
  });

  ipcMain.handle("test:twitch", async (_evt, target) => {
    if (target === "direct") {
      return telemetryMod.runTwitchTest("direct");
    }
    try {
      return await router.withTestRuntime(currentConfig, ({ testProxyPort }) =>
        telemetryMod.runTwitchTest(target, { testProxyPort })
      );
    } catch (err) {
      return {
        twitch: {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          testedAt: Date.now()
        }
      };
    }
  });

  ipcMain.handle("test:all", async () => {
    const snap = await telemetryMod.collectWindowsSnapshot(currentConfig, { serverPingsBySource });
    const onlineSlotTargets = snap.slots.filter((s) => s.online).map((s) => s.target);
    if (onlineSlotTargets.length === 0) {
      return { direct: await telemetryMod.runPingTest("direct") };
    }
    return router.withTestRuntime(currentConfig, async ({ testProxyPort }) => {
      const targets = ["direct", ...onlineSlotTargets];
      const entries = await Promise.all(
        targets.map(async (t) => [t, await telemetryMod.runPingTest(t, { testProxyPort })])
      );
      return Object.fromEntries(entries);
    });
  });

  // --- Window & OS helpers ---

  ipcMain.handle("app:readClipboard", () => {
    return clipboard.readText();
  });

  ipcMain.handle("app:relaunchAdmin", async () => {
    isQuitting = true;
    await router.stop();
    const exePath = process.execPath;
    const argsPart = app.isPackaged ? "" : `-ArgumentList '"${ROOT.replace(/"/g, '\\"')}"'`;
    spawn("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
      `Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue; Start-Process -FilePath '${exePath.replace(/'/g, "''")}' ${argsPart} -Verb RunAs`
    ], { detached: true, stdio: "ignore" }).unref();
    app.quit();
    return { ok: true };
  });

  ipcMain.handle("app:quit", async () => {
    isQuitting = true;
    await router.stop();
    app.quit();
  });

  ipcMain.handle("win:minimize", () => {
    mainWindow?.minimize();
  });

  ipcMain.handle("win:toggleMaximize", () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return mainWindow.isMaximized();
  });

  ipcMain.handle("win:close", () => {
    mainWindow?.close();
  });
});

app.on("before-quit", async () => {
  isQuitting = true;
  if (activeResourceProbe) {
    try { activeResourceProbe.abortController.abort(); } catch { /* ignore */ }
  }
  if (router) await router.stop();
});
