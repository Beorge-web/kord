/**
 * High-visibility Global Routing Mode, PC-wide Slot Force Rules,
 * and Global Direct Presets UI helpers for KORD.
 *
 * Pure/DOM-safe ES module — handles both raw config slots (`slot.id`, `slot.color`)
 * and normalized Map view-model slots (`slot.slotId`, `slot.hex`, `slot.isDirect`).
 */

function defaultEsc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  }[ch]));
}

function pluralRu(n, one, few, many) {
  const m10 = Math.abs(Number(n) || 0) % 10;
  const m100 = Math.abs(Number(n) || 0) % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}

function countRuleListEntries(list) {
  if (!list || typeof list !== "object") return 0;
  return (Array.isArray(list.domains) ? list.domains.length : 0) +
    (Array.isArray(list.ips) ? list.ips.length : 0) +
    (Array.isArray(list.processes) ? list.processes.length : 0) +
    (Array.isArray(list.ports) ? list.ports.length : 0) +
    (Array.isArray(list.protocols) ? list.protocols.length : 0) +
    (list.network ? 1 : 0);
}

function toPresetsMap(presetsById) {
  if (!presetsById) return null;
  if (presetsById instanceof Map) return presetsById;
  const map = new Map();
  if (Array.isArray(presetsById)) {
    for (const preset of presetsById) {
      if (preset && typeof preset.id === "string" && preset.id) {
        map.set(preset.id, preset);
      }
    }
    return map;
  }
  if (typeof presetsById === "object") {
    for (const [key, val] of Object.entries(presetsById)) {
      if (val && typeof val === "object") {
        map.set(val.id || key, val);
      }
    }
    return map;
  }
  return null;
}

function getSlotRawId(slot) {
  if (!slot || typeof slot !== "object") return "";
  if (typeof slot.slotId === "string" && slot.slotId) return slot.slotId;
  if (typeof slot.id === "string") {
    return slot.id.startsWith("slot:") ? slot.id.slice(5) : slot.id;
  }
  return "";
}

function getSlotColor(slot) {
  if (!slot || typeof slot !== "object") return "#f08a4b";
  return slot.hex || slot.color || "#f08a4b";
}

function isDirectSlot(slot) {
  return Boolean(slot && (slot.isDirect || slot.id === "direct"));
}

/**
 * Compute exact breakdown of a VPN slot's PC-wide global force rules
 * (`slot.routing.forcePresetIds` and `slot.routing.forceList`).
 *
 * @param {object} slot - Raw config slot or view-model slot
 * @param {Map|Array|Record<string, object>|null} [presetsById]
 * @returns {{
 *   presetIds: string[],
 *   presetNames: string[],
 *   directEntries: number,
 *   presetEntries: number,
 *   effectiveEntries: number,
 *   total: number,
 *   active: boolean,
 *   badgeText: string,
 *   shortLabel: string
 * }}
 */
export function getSlotForceSummary(slot, presetsById = null) {
  const routing = slot?.routing;
  if (!routing || typeof routing !== "object" || isDirectSlot(slot)) {
    return {
      presetIds: [],
      presetNames: [],
      directEntries: 0,
      presetEntries: 0,
      effectiveEntries: 0,
      total: 0,
      active: false,
      badgeText: "",
      shortLabel: ""
    };
  }

  const presetsMap = toPresetsMap(presetsById);
  const rawIds = Array.isArray(routing.forcePresetIds) ? routing.forcePresetIds : [];
  const seen = new Set();
  const presetIds = [];
  const presetNames = [];
  let presetEntries = 0;

  for (const rawId of rawIds) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id || seen.has(id)) continue;
    if (presetsMap && !presetsMap.has(id)) continue;
    seen.add(id);
    presetIds.push(id);
    const preset = presetsMap?.get(id);
    if (preset) {
      if (preset.name) presetNames.push(String(preset.name));
      presetEntries += countRuleListEntries(preset);
    }
  }

  const directEntries = countRuleListEntries(routing.forceList);
  const total = presetIds.length + directEntries;
  const effectiveEntries = presetEntries + directEntries;
  const active = total > 0;

  let badgeText = "";
  let shortLabel = "";

  if (active) {
    if (presetIds.length > 0 && directEntries > 0) {
      badgeText = `${presetIds.length} прес. + ${directEntries}`;
      shortLabel = `Глоб. правила ПК · ${presetIds.length} прес. + ${directEntries}`;
    } else if (presetIds.length > 0) {
      const pWord = pluralRu(presetIds.length, "пресет", "пресета", "пресетов");
      badgeText = presetEntries > 0
        ? `${presetIds.length} ${pWord} (${presetEntries})`
        : `${presetIds.length} ${pWord}`;
      shortLabel = `Глоб. правила ПК · ${presetIds.length} прес.`;
    } else {
      const rWord = pluralRu(directEntries, "правило", "правила", "правил");
      badgeText = `${directEntries} ${rWord}`;
      shortLabel = `Глоб. правила ПК · ${directEntries}`;
    }
  }

  return {
    presetIds,
    presetNames,
    directEntries,
    presetEntries,
    effectiveEntries,
    total,
    active,
    badgeText,
    shortLabel
  };
}

/**
 * Compute app-wide overview of Global Mode, Global Direct Presets,
 * and all VPN slots with active PC-wide force rules.
 *
 * @param {object} config - KORD config object
 * @param {Array<object>|null} [slotsOverride] - Optional view-model slots list
 * @returns {{
 *   isGlobalMode: boolean,
 *   globalSlot: object|null,
 *   globalDirectPresets: Array<object>,
 *   forceSlots: Array<{ slot: object, summary: ReturnType<typeof getSlotForceSummary> }>
 * }}
 */
export function getGlobalRulesOverview(config, slotsOverride = null) {
  const presets = Array.isArray(config?.presets) ? config.presets : [];
  const presetsMap = toPresetsMap(presets);
  const rawSlots = Array.isArray(slotsOverride) && slotsOverride.length
    ? slotsOverride
    : (Array.isArray(config?.slots) ? config.slots : []);
  const vpnSlots = rawSlots.filter((s) => s && !isDirectSlot(s));

  const isGlobalMode = config?.routingMode === "global";
  const globalSlotId = typeof config?.globalSlotId === "string" ? config.globalSlotId : "";
  const globalSlot = isGlobalMode && globalSlotId
    ? (vpnSlots.find((s) => getSlotRawId(s) === globalSlotId) || null)
    : null;

  const globalDirectPresets = presets.filter((p) => Boolean(p?.globalDirect));

  const forceSlots = [];
  for (const slot of vpnSlots) {
    const summary = getSlotForceSummary(slot, presetsMap);
    if (summary.active) {
      forceSlots.push({ slot, summary });
    }
  }

  return {
    isGlobalMode,
    globalSlot,
    globalDirectPresets,
    forceSlots
  };
}

/**
 * Configure the app-wide `#globalBanner` directly below the titlebar
 * so Global Mode is unmistakable on every tab.
 *
 * @param {{
 *   bannerEl: HTMLElement|null,
 *   dotEl?: HTMLElement|null,
 *   slotEl?: HTMLElement|null,
 *   detailEl?: HTMLElement|null,
 *   config: object|null,
 *   slots?: Array<object>|null
 * }} params
 * @returns {{ active: boolean, globalSlot: object|null, globalDirectCount: number, detailText: string }}
 */
export function renderGlobalBannerState({
  bannerEl,
  dotEl = null,
  slotEl = null,
  detailEl = null,
  config,
  slots = null
} = {}) {
  const overview = getGlobalRulesOverview(config, slots);
  const { isGlobalMode, globalSlot, globalDirectPresets } = overview;

  if (!bannerEl) {
    return {
      active: Boolean(isGlobalMode && globalSlot),
      globalSlot,
      globalDirectCount: globalDirectPresets.length,
      detailText: ""
    };
  }

  if (isGlobalMode && globalSlot) {
    const color = getSlotColor(globalSlot);
    const gDirCount = globalDirectPresets.length;
    let detailText = "Весь трафик ПК идёт через этот VPN";
    if (gDirCount > 0) {
      detailText += ` · ${gDirCount} ${pluralRu(gDirCount, "глоб. пресет", "глоб. пресета", "глоб. пресетов")} напрямую`;
    }

    bannerEl.hidden = false;
    bannerEl.classList.add("is-global-active");
    bannerEl.style.setProperty("--c", color);
    if (dotEl) dotEl.style.background = color;
    if (slotEl) slotEl.textContent = globalSlot.name || "VPN";
    if (detailEl) detailEl.textContent = detailText;

    return {
      active: true,
      globalSlot,
      globalDirectCount: gDirCount,
      detailText
    };
  }

  bannerEl.hidden = true;
  bannerEl.classList.remove("is-global-active");
  bannerEl.style.removeProperty("--c");
  if (detailEl) detailEl.textContent = "";

  return {
    active: false,
    globalSlot: null,
    globalDirectCount: globalDirectPresets.length,
    detailText: ""
  };
}

/**
 * Render the compact amber alert strip at the top of `#board` in Split mode
 * whenever one or more VPN slots have PC-wide force rules active.
 *
 * @param {object} config
 * @param {Array<object>|null} [slots]
 * @param {(v: any) => string} [esc]
 * @returns {string}
 */
export function renderSplitForceNoticeHtml(config, slots = null, esc = defaultEsc) {
  const { isGlobalMode, forceSlots } = getGlobalRulesOverview(config, slots);
  if (isGlobalMode || forceSlots.length === 0) return "";

  const pillsHtml = forceSlots.map(({ slot, summary }) => {
    const rawId = getSlotRawId(slot);
    const color = getSlotColor(slot);
    const detailParts = [];
    if (summary.presetNames.length > 0) {
      detailParts.push(`Пресеты: ${summary.presetNames.join(", ")}`);
    } else if (summary.presetIds.length > 0) {
      detailParts.push(`Пресетов: ${summary.presetIds.length}`);
    }
    if (summary.directEntries > 0) {
      detailParts.push(`Своих правил: ${summary.directEntries}`);
    }
    const title = `Открыть глобальные правила ПК для «${slot.name || rawId}»${detailParts.length ? ` (${detailParts.join(" · ")})` : ""}`;

    return `<button type="button" class="fgs-pill" data-open-force-slot="${esc(rawId)}" style="--c:${esc(color)}" title="${esc(title)}">` +
      `<span class="fgs-dot" aria-hidden="true"></span>` +
      `<span class="fgs-slot-name">${esc(slot.name || rawId)}</span>` +
      `<span class="fgs-meta">${esc(summary.badgeText)}</span>` +
      `</button>`;
  }).join("");

  return `<div class="force-global-strip" role="status" aria-live="polite">` +
    `<span class="fgs-ico" aria-hidden="true">⚡</span>` +
    `<span class="fgs-label">Глобальные правила ПК включены для:</span>` +
    `<div class="fgs-pills">${pillsHtml}</div>` +
    `<span class="fgs-hint">— эти домены, IP и процессы идут в VPN для всех приложений</span>` +
    `</div>`;
}

/**
 * Render the top/inline global or force-rules ribbon inside a Map VPN `.slot-card`.
 *
 * @param {{
 *   isSlotGlobal: boolean,
 *   forceSummary?: ReturnType<typeof getSlotForceSummary>|null,
 *   isGlobalMode: boolean,
 *   slotId: string,
 *   esc?: (v: any) => string
 * }} params
 * @returns {string}
 */
const GLOBE_SVG = `<svg class="gr-svg-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M1.9 8h12.2"/><path d="M8 1.75a9.6 9.6 0 0 1 0 12.5a9.6 9.6 0 0 1 0-12.5"/></svg>`;

export function renderSlotGlobalRibbonHtml({
  isSlotGlobal = false,
  forceSummary = null,
  isGlobalMode = false,
  slotId = "",
  esc = defaultEsc
} = {}) {
  if (isSlotGlobal) {
    return `<div class="sl-global-ribbon">` +
      `<span class="sl-gr-dot" aria-hidden="true"></span>` +
      `<span class="sl-gr-label">Глобальный VPN</span>` +
      `<span class="sl-gr-meta">весь трафик ПК</span>` +
      `</div>`;
  }

  if (!isGlobalMode && forceSummary?.active) {
    const presetTip = forceSummary.presetNames?.length
      ? ` (${forceSummary.presetNames.join(", ")})`
      : "";
    const title = `Для этого VPN включены глобальные правила ПК${presetTip}`;
    return `<div class="sl-force-ribbon" title="${esc(title)}">` +
      GLOBE_SVG +
      `<span class="sl-fr-label">Глобальные правила ПК</span>` +
      `<span class="sl-fr-count">${esc(forceSummary.badgeText)}</span>` +
      `</div>`;
  }

  if (isGlobalMode && forceSummary?.active) {
    return `<div class="sl-force-ribbon is-shadowed" title="Глобальные правила ПК этого слота временно перекрыты активным глобальным режимом">` +
      GLOBE_SVG +
      `<span class="sl-fr-label">Глобальные правила ПК</span>` +
      `<span class="sl-fr-count">перекрыты Global · ${esc(String(forceSummary.total))}</span>` +
      `</div>`;
  }

  return "";
}

/**
 * Render the Global Direct Presets badge pill for the Direct card on the Map.
 *
 * @param {number} globalDirectCount
 * @param {(v: any) => string} [esc]
 * @returns {string}
 */
export function renderDirectGlobalBadgeHtml(globalDirectCount, esc = defaultEsc) {
  const count = Number(globalDirectCount) || 0;
  if (count <= 0) return "";
  return `<span class="sl-gdir-pill" title="Глобальные пресеты «Напрямую» действуют даже в глобальном режиме">` +
    `${GLOBE_SVG}<span>Глоб. напрямую: ${esc(String(count))}</span>` +
    `</span>`;
}

/**
 * Render the Global Mode override notice card for the top of the App Inspector.
 *
 * @param {object} config
 * @param {Array<object>|null} [slots]
 * @param {(v: any) => string} [esc]
 * @returns {string}
 */
export function renderAppInspectorGlobalNoticeHtml(config, slots = null, esc = defaultEsc) {
  const { isGlobalMode, globalSlot } = getGlobalRulesOverview(config, slots);
  if (!isGlobalMode) return "";

  const slotName = globalSlot?.name || "глобальный VPN";
  const color = getSlotColor(globalSlot);

  return `<div class="insp-global-warn" style="--c:${esc(color)}">` +
    `<div class="igw-head">` +
      `<span class="igw-dot" aria-hidden="true"></span>` +
      `<strong>Глобальный режим активен</strong>` +
    `</div>` +
    `<p class="igw-text">Весь трафик этого приложения сейчас идёт через глобальный VPN <b>«${esc(slotName)}»</b>. Настройки ниже применятся после возврата в Split.</p>` +
    `<button type="button" class="btn sm igw-btn" data-back-to-split>Вернуться в Split</button>` +
    `</div>`;
}

/**
 * Render compact high-contrast badges for `#rulesSlotsList` items.
 *
 * @param {{
 *   isSlotGlobal?: boolean,
 *   forceSummary?: ReturnType<typeof getSlotForceSummary>|null
 * }} params
 * @returns {string}
 */
export function renderRulesSidebarSlotBadgesHtml({
  isSlotGlobal = false,
  forceSummary = null
} = {}) {
  const parts = [];
  if (isSlotGlobal) {
    parts.push(`<span class="s-badge glob-vpn" title="Активный глобальный VPN для всего ПК">GLOBAL</span>`);
  }
  if (forceSummary?.active) {
    const tip = forceSummary.badgeText
      ? `Включены глобальные правила ПК (${forceSummary.badgeText})`
      : "Включены глобальные правила ПК";
    parts.push(`<span class="s-badge force-vpn" title="${defaultEsc(tip)}">ГЛОБ ПК · ${defaultEsc(String(forceSummary.total))}</span>`);
  }
  return parts.join("");
}
