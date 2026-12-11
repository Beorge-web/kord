const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("proxyStudio", {
  // Core state & config
  init: () => ipcRenderer.invoke("app:init"),
  snapshot: () => ipcRenderer.invoke("app:snapshot"),
  saveConfig: (config) => ipcRenderer.invoke("config:save", config),
  getAppIcons: () => ipcRenderer.invoke("apps:getIcons"),
  onAppIconsUpdated: (cb) => ipcRenderer.on("apps-icons-updated", (_e, payload) => cb(payload)),

  // Router engine control
  setRouterMode: (mode) => ipcRenderer.invoke("router:setMode", mode),
  clearRouterError: () => ipcRenderer.invoke("router:clearError"),
  validateConfig: (mode) => ipcRenderer.invoke("router:validate", mode),
  resetAppConnections: (processes) => ipcRenderer.invoke("router:resetAppConns", processes),

  // Built-in VPN / Subscription management (replaces v2rayN / INCY / Happ)
  importVpn: (payload) => ipcRenderer.invoke("vpn:import", payload),
  refreshSource: (sourceId) => ipcRenderer.invoke("vpn:refreshSource", sourceId),
  pingSource: (sourceId) => ipcRenderer.invoke("vpn:pingSource", sourceId),
  setServersDisabled: (changes) => ipcRenderer.invoke("vpn:setServersDisabled", { changes }),
  switchSlotServer: (slotId, serverId) => ipcRenderer.invoke("vpn:switchSlotServer", { slotId, serverId }),
  updateSlotFallback: (slotId, fallbackOrPatch, isPatch = false) =>
    ipcRenderer.invoke("vpn:updateSlotFallback", isPatch ? { slotId, patch: fallbackOrPatch } : { slotId, fallback: fallbackOrPatch }),
  suggestSlotFallback: (slotId, options = {}) => ipcRenderer.invoke("vpn:suggestSlotFallback", { slotId, options }),
  checkSlotFallbackNow: (slotId) => ipcRenderer.invoke("vpn:checkSlotFallbackNow", slotId),
  restoreSlotFallback: (slotId) => ipcRenderer.invoke("vpn:restoreSlotFallback", slotId),
  duplicateSlot: (slotId) => ipcRenderer.invoke("vpn:duplicateSlot", slotId),
  deleteSlot: (slotId) => ipcRenderer.invoke("vpn:deleteSlot", slotId),
  deleteSource: (sourceId) => ipcRenderer.invoke("vpn:deleteSource", sourceId),

  // Rules & v2rayN importer & live probe
  importV2rayNRules: (dbPath) => ipcRenderer.invoke("rules:importV2rayN", dbPath),
  probeRoute: (payload) => ipcRenderer.invoke("rules:probe", payload),
  probeConfigs: (payload) => ipcRenderer.invoke("rules:probeConfigs", payload),
  cancelProbeConfigs: () => ipcRenderer.invoke("rules:cancelProbeConfigs"),
  onProbeConfigsProgress: (cb) => ipcRenderer.on("rules:probeConfigsProgress", (_e, msg) => cb(msg)),

  // Live process inspector (per-app OS sockets)
  inspectProcess: (appDesc) => ipcRenderer.invoke("proc:inspect", appDesc),
  clearProcHistory: (appId) => ipcRenderer.invoke("proc:clearHistory", appId),

  // Live exit ping & Twitch tests (through built-in sing-box test-in!)
  testPing: (target) => ipcRenderer.invoke("test:ping", target),
  testTwitch: (target) => ipcRenderer.invoke("test:twitch", target),
  testAll: () => ipcRenderer.invoke("test:all"),

  // Windows autostart (standalone, no INCY/v2rayN deps)
  autostartStatus: () => ipcRenderer.invoke("autostart:status"),
  autostartInstall: (opts) => ipcRenderer.invoke("autostart:install", opts),
  autostartRemove: () => ipcRenderer.invoke("autostart:remove"),

  // Window & OS helpers
  readClipboardText: () => ipcRenderer.invoke("app:readClipboard"),
  relaunchAdmin: () => ipcRenderer.invoke("app:relaunchAdmin"),
  quitApp: () => ipcRenderer.invoke("app:quit"),
  winMinimize: () => ipcRenderer.invoke("win:minimize"),
  winToggleMaximize: () => ipcRenderer.invoke("win:toggleMaximize"),
  winClose: () => ipcRenderer.invoke("win:close"),
  onRouterState: (cb) => ipcRenderer.on("router-state", (_e, st) => cb(st)),
  onWindowActivity: (cb) => ipcRenderer.on("window-activity", (_e, st) => cb(st))
});
