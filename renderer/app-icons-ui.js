/**
 * Zero-flicker real Windows App Icon rendering and live DOM patching for KORD.
 *
 * Renders extracted `data:image/...` icons inside `.tile` elements with
 * automatic fallback to KORD monograms if an icon is absent or fails to decode.
 */

let errorListenerInstalled = false;

function defaultEsc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  }[ch]));
}

function defaultAppMark(app) {
  if (!app || typeof app !== "object") return "AP";
  if (app.id === "chrome") return "Ch";
  if (app.id === "discord") return "Ds";
  if (app.id === "telegram") return "Tg";
  return String(app.name || "AP").replace(/[^A-Za-zА-Яа-я0-9]/g, "").slice(0, 2).toUpperCase() || "AP";
}

function isValidIconDataUrl(src) {
  return typeof src === "string" && src.startsWith("data:image/") && src.length > 24;
}

function lookupAppById(appsById, appId) {
  if (!appsById || !appId) return null;
  if (appsById instanceof Map) return appsById.get(appId) || null;
  if (Array.isArray(appsById)) return appsById.find((a) => a && a.id === appId) || null;
  if (typeof appsById === "object") return appsById[appId] || null;
  return null;
}

function installGlobalImageErrorFallback() {
  if (errorListenerInstalled || typeof document === "undefined") return;
  errorListenerInstalled = true;

  // Capture-phase listener catches `error` on <img> (image error events do not bubble).
  document.addEventListener(
    "error",
    (ev) => {
      const target = ev.target;
      if (!(target instanceof HTMLImageElement) || !target.classList.contains("app-icon-img")) {
        return;
      }
      target.hidden = true;
      const tile = target.closest(".tile");
      if (!tile) return;
      tile.classList.remove("has-icon");
      const fallback = tile.querySelector(".tile-fallback");
      if (fallback) {
        fallback.hidden = false;
      }
    },
    true
  );
}

/**
 * Return HTML for an app's `.tile` icon container (Map card or Inspector header).
 *
 * @param {object} app
 * @param {Record<string, string>|null|undefined} appIcons
 * @param {(v: any) => string} [esc]
 * @param {(app: object) => string} [appMark]
 * @returns {string}
 */
export function appTileHtml(app, appIcons, esc = defaultEsc, appMark = defaultAppMark) {
  const id = app && app.id != null ? String(app.id) : "";
  const markFn = typeof appMark === "function" ? appMark : defaultAppMark;
  const mark = markFn(app);
  const src = id && appIcons && typeof appIcons === "object" ? appIcons[id] : "";

  if (isValidIconDataUrl(src)) {
    return `<span class="tile has-icon" data-icon-app="${esc(id)}">` +
      `<img class="app-icon-img" src="${esc(src)}" alt="" draggable="false" />` +
      `<span class="tile-fallback" hidden>${esc(mark)}</span>` +
      `</span>`;
  }

  return `<span class="tile" data-icon-app="${esc(id)}">${esc(mark)}</span>`;
}

/**
 * Smoothly patch every `.tile[data-icon-app]` currently in the DOM
 * without triggering a full Map or Inspector re-render.
 *
 * @param {Record<string, string>|null|undefined} appIcons
 * @param {Map|Array|Record<string, object>|null} [appsById]
 * @param {(app: object) => string} [appMark]
 * @param {ParentNode} [root]
 * @returns {number} Number of tile elements updated
 */
export function patchAppIconsInDom(
  appIcons,
  appsById = null,
  appMark = defaultAppMark,
  root = typeof document !== "undefined" ? document : null
) {
  if (!root || typeof root.querySelectorAll !== "function") return 0;
  const markFn = typeof appMark === "function" ? appMark : defaultAppMark;
  const tiles = root.querySelectorAll(".tile[data-icon-app]");
  let updated = 0;

  for (const tile of tiles) {
    const appId = tile.getAttribute("data-icon-app") || "";
    if (!appId) continue;

    const src = appIcons && typeof appIcons === "object" ? appIcons[appId] : "";
    const app = lookupAppById(appsById, appId);
    const existingImg = tile.querySelector("img.app-icon-img");
    const existingFallback = tile.querySelector(".tile-fallback");
    const fallbackText = app
      ? markFn(app)
      : (existingFallback?.textContent || tile.textContent || "");

    if (isValidIconDataUrl(src)) {
      if (existingImg && existingImg.getAttribute("src") === src && !existingImg.hidden) {
        if (!tile.classList.contains("has-icon")) {
          tile.classList.add("has-icon");
        }
        if (existingFallback && !existingFallback.hidden) {
          existingFallback.hidden = true;
        }
        continue;
      }

      if (existingImg && existingFallback) {
        existingImg.hidden = false;
        existingImg.setAttribute("src", src);
        existingFallback.textContent = fallbackText;
        existingFallback.hidden = true;
        tile.classList.add("has-icon");
      } else {
        const img = document.createElement("img");
        img.className = "app-icon-img";
        img.alt = "";
        img.draggable = false;
        img.src = src;

        const fb = document.createElement("span");
        fb.className = "tile-fallback";
        fb.hidden = true;
        fb.textContent = fallbackText;

        tile.textContent = "";
        tile.append(img, fb);
        tile.classList.add("has-icon");
      }
      updated += 1;
    } else if (existingImg || tile.classList.contains("has-icon")) {
      tile.classList.remove("has-icon");
      tile.textContent = fallbackText;
      updated += 1;
    }
  }

  return updated;
}

/**
 * Initialize live app icon caching, IPC subscription, DOM patching,
 * and automatic decode-error fallback.
 *
 * @param {{
 *   api: object,
 *   state: object,
 *   getAppsById?: (() => Map|Array|Record<string, object>)|Map|Array|Record<string, object>,
 *   appMark?: (app: object) => string
 * }} params
 * @returns {{ unsubscribe: () => void, refresh: () => Promise<void> }}
 */
export function initAppIcons({
  api,
  state,
  getAppsById = null,
  appMark = defaultAppMark
} = {}) {
  if (state && (!state.appIcons || typeof state.appIcons !== "object")) {
    state.appIcons = {};
  }

  installGlobalImageErrorFallback();

  const resolveApps = () => (typeof getAppsById === "function" ? getAppsById() : getAppsById);

  const mergeAndPatch = (incoming) => {
    if (!incoming || typeof incoming !== "object") return;
    const store = state ? (state.appIcons || (state.appIcons = {})) : {};
    let changed = false;

    for (const [appId, dataUrl] of Object.entries(incoming)) {
      if (!appId) continue;
      if (isValidIconDataUrl(dataUrl)) {
        if (store[appId] !== dataUrl) {
          store[appId] = dataUrl;
          changed = true;
        }
      } else if (dataUrl === null || dataUrl === "") {
        if (Object.prototype.hasOwnProperty.call(store, appId)) {
          delete store[appId];
          changed = true;
        }
      }
    }

    if (changed) {
      patchAppIconsInDom(store, resolveApps(), appMark, document);
    }
  };

  let unsubscribeFn = null;
  if (typeof api?.onAppIconsUpdated === "function") {
    const maybeUnsub = api.onAppIconsUpdated((payload) => {
      const icons = payload && typeof payload === "object" && "icons" in payload
        ? payload.icons
        : payload;
      mergeAndPatch(icons);
    });
    if (typeof maybeUnsub === "function") {
      unsubscribeFn = maybeUnsub;
    }
  }

  const refresh = async () => {
    if (typeof api?.getAppIcons !== "function") return;
    try {
      const res = await api.getAppIcons();
      const icons = res && typeof res === "object" && "icons" in res ? res.icons : res;
      if (icons && typeof icons === "object") {
        mergeAndPatch(icons);
        // Ensure any currently mounted tiles get patched even if state already held icons
        patchAppIconsInDom(state?.appIcons || icons, resolveApps(), appMark, document);
      }
    } catch {
      // Non-fatal: monograms stay visible if icon fetch fails
    }
  };

  void refresh();

  return {
    unsubscribe() {
      if (typeof unsubscribeFn === "function") {
        unsubscribeFn();
        unsubscribeFn = null;
      }
    },
    refresh
  };
}
