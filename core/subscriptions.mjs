import os from "node:os";
import crypto from "node:crypto";
import { decodeBase64Flexible, parseProxyUri, parseSubscriptionPayload } from "./vpn-parser.mjs";

export function generateDefaultHwid() {
  const seed = `${os.hostname()}|${os.userInfo().username}|ProxyRouterStudio`;
  return crypto.createHash("sha256").update(seed).digest("hex").slice(0, 16);
}

function parseProfileTitleHeader(raw) {
  if (!raw) return "";
  const val = String(raw).trim();
  if (/^base64:/i.test(val)) {
    try {
      return decodeBase64Flexible(val.slice(7)).trim();
    } catch {
      return val;
    }
  }
  return val;
}

function parseSubscriptionUserinfo(raw) {
  if (!raw) return null;
  const out = { upload: 0, download: 0, total: 0, expire: 0 };
  for (const part of String(raw).split(";")) {
    const [k, v] = part.split("=").map((s) => s.trim());
    if (!k || !v) continue;
    const n = Number(v);
    if (!Number.isFinite(n)) continue;
    if (k === "upload") out.upload = n;
    else if (k === "download") out.download = n;
    else if (k === "total") out.total = n;
    else if (k === "expire") out.expire = n;
  }
  return out;
}

function buildFetchHeaders(ua, hwid) {
  const headers = {
    "User-Agent": ua,
    "Accept": "*/*"
  };
  if (hwid) {
    headers["x-hwid"] = hwid;
    headers["x-device-os"] = "Windows";
    headers["x-ver-os"] = os.release();
    headers["x-device-model"] = "PC";
  }
  return headers;
}

/**
 * Fetches & parses a VPN subscription URL with smart User-Agent fallback
 * (supports Remnawave/Happ Xray JSON arrays with HWID, sing-box JSON, and standard base64/plain URI lists).
 */
export async function fetchSubscription(url, { hwid = "", userAgentMode = "auto", timeoutMs = 12000 } = {}) {
  const cleanUrl = String(url || "").trim();
  if (!/^https?:\/\//i.test(cleanUrl)) {
    throw new Error("Некорректный URL подписки (нужен http:// или https://)");
  }

  const uaCandidates = userAgentMode === "v2rayn"
    ? ["v2rayN/7.0"]
    : userAgentMode === "singbox"
      ? ["sing-box 1.14.0"]
      : userAgentMode === "happ"
        ? ["Happ/2.0.0"]
        : ["Happ/2.0.0", "v2rayN/7.0", "sing-box 1.14.0"];

  let bestResult = null;
  let lastError = null;

  for (const ua of uaCandidates) {
    try {
      const res = await fetch(cleanUrl, {
        headers: buildFetchHeaders(ua, hwid),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!res.ok) {
        lastError = new Error(`HTTP ${res.status} (${ua})`);
        continue;
      }
      const text = await res.text();
      const parsed = parseSubscriptionPayload(text);
      const title = parseProfileTitleHeader(res.headers.get("profile-title"));
      const userinfo = parseSubscriptionUserinfo(res.headers.get("subscription-userinfo"));
      const updateHours = Number(res.headers.get("profile-update-interval")) || 6;

      const result = {
        ok: true,
        url: cleanUrl,
        usedUserAgent: ua,
        format: parsed.format,
        title,
        userinfo,
        updateHours,
        servers: parsed.servers,
        notices: parsed.notices,
        warning: parsed.notices.length && parsed.servers.length === 0
          ? parsed.notices.join(" · ")
          : ""
      };

      if (parsed.servers.length > 0) {
        return result;
      }
      if (!bestResult || (result.notices.length > 0 && bestResult.notices.length === 0)) {
        bestResult = result;
      }
    } catch (err) {
      lastError = err;
    }
  }

  if (bestResult) return bestResult;
  throw lastError || new Error("Не удалось загрузить подписку");
}

/**
 * Parses arbitrary user input from the "Import VPN" box:
 * - Subscription URL (https://...) -> fetches subscription
 * - One or more proxy URIs (vless://, vmess://, trojan://, ss://, hy2://, tuic://, socks://, http://)
 * - Base64-encoded URI block or raw Xray/Sing-Box JSON
 */
export async function importVpnInput(rawInput, { name = "", hwid = "", userAgentMode = "auto" } = {}) {
  const input = String(rawInput || "").trim();
  if (!input) throw new Error("Вставьте ссылку подписки или конфиг (vless://, hy2://, ...)");

  // Single HTTP(S) subscription URL (not a proxy URI with credentials/hash unless explicitly sub)
  const isSingleHttpSub =
    /^https?:\/\/[^\s]+$/i.test(input) &&
    !input.includes("@") &&
    !input.includes("#");

  if (isSingleHttpSub) {
    const sub = await fetchSubscription(input, { hwid, userAgentMode });
    return {
      kind: "subscription",
      name: name.trim() || sub.title || new URL(input).hostname,
      url: input,
      userAgentMode,
      meta: {
        title: sub.title,
        upload: sub.userinfo?.upload || 0,
        download: sub.userinfo?.download || 0,
        total: sub.userinfo?.total || 0,
        expire: sub.userinfo?.expire || 0,
        warning: sub.warning || ""
      },
      updateIntervalHours: sub.updateHours || 6,
      lastUpdatedAt: Date.now(),
      servers: sub.servers
    };
  }

  // Try parsing as single proxy URI first
  const singleLine = !input.includes("\n") && /^[a-z0-9+.-]+:\/\//i.test(input);
  if (singleLine) {
    const srv = parseProxyUri(input, 0);
    if (!srv || srv.outbounds.length === 0) {
      throw new Error(
        srv?.unsupportedTransport
          ? `Транспорт "${srv.unsupportedTransport}" пока не поддерживается напрямую в sing-box`
          : "Не удалось разобрать ссылку прокси"
      );
    }
    return {
      kind: "single",
      name: name.trim() || srv.name,
      rawUri: input,
      meta: { title: srv.name, upload: 0, download: 0, total: 0, expire: 0, warning: "" },
      lastUpdatedAt: Date.now(),
      servers: [srv]
    };
  }

  // Multi-line URIs / base64 / JSON payload
  const parsed = parseSubscriptionPayload(input);
  if (parsed.servers.length === 0) {
    throw new Error("Не найдено поддерживаемых серверов (VLESS, VMess, Trojan, SS, Hysteria2, TUIC)");
  }
  return {
    kind: parsed.servers.length === 1 ? "single" : "manual-group",
    name: name.trim() || (parsed.servers.length === 1 ? parsed.servers[0].name : `Импорт (${parsed.servers.length})`),
    rawUri: parsed.servers.length === 1 ? (parsed.servers[0].rawUri || "") : "",
    meta: { title: "", upload: 0, download: 0, total: 0, expire: 0, warning: "" },
    lastUpdatedAt: Date.now(),
    servers: parsed.servers
  };
}
