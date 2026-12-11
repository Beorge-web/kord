import crypto from "node:crypto";

/**
 * Normalizes/decodes base64 strings (standard & URL-safe, with or without padding).
 */
export function decodeBase64Flexible(str) {
  const clean = String(str || "").trim().replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  return Buffer.from(clean + pad, "base64").toString("utf8");
}

function safeDecodeURIComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function makeShortId(seed) {
  return crypto.createHash("sha1").update(String(seed)).digest("hex").slice(0, 8);
}

function normalizeFingerprint(fp) {
  const v = String(fp || "").trim().toLowerCase();
  if (!v) return "chrome";
  if (v === "random" || v === "randomized") return "randomized";
  const allowed = new Set([
    "chrome", "firefox", "safari", "ios", "android", "edge", "360", "qq", "random", "randomized"
  ]);
  return allowed.has(v) ? v : "chrome";
}

function normalizeAlpn(val) {
  if (!val) return undefined;
  const list = Array.isArray(val)
    ? val.map((x) => String(x).trim()).filter(Boolean)
    : String(val).split(",").map((x) => x.trim()).filter(Boolean);
  return list.length ? list : undefined;
}

function normalizeFlow(flow) {
  const v = String(flow || "").trim();
  if (!v) return undefined;
  if (v === "xtls-rprx-vision" || v === "xtls-rprx-vision-udp443") return "xtls-rprx-vision";
  return v;
}

/**
 * Parses a single proxy URI (vless://, vmess://, trojan://, ss://, hy2://, hysteria2://, tuic://, socks://, http://)
 * into a unified ServerEntry with compiled sing-box outbound(s).
 */
export function parseProxyUri(rawUri, fallbackIndex = 0) {
  const uri = String(rawUri || "").trim();
  if (!uri) return null;
  const schemeMatch = uri.match(/^([a-z0-9+.-]+):\/\//i);
  if (!schemeMatch) return null;
  const scheme = schemeMatch[1].toLowerCase();

  if (scheme === "vless") return parseVlessUri(uri, fallbackIndex);
  if (scheme === "vmess") return parseVmessUri(uri, fallbackIndex);
  if (scheme === "trojan") return parseTrojanUri(uri, fallbackIndex);
  if (scheme === "ss") return parseShadowsocksUri(uri, fallbackIndex);
  if (scheme === "hy2" || scheme === "hysteria2") return parseHysteria2Uri(uri, fallbackIndex);
  if (scheme === "tuic") return parseTuicUri(uri, fallbackIndex);
  if (scheme === "socks" || scheme === "socks5" || scheme === "socks5h") return parseSocksUri(uri, fallbackIndex);
  if (scheme === "http" || scheme === "https") return parseHttpUri(uri, fallbackIndex);
  return null;
}

function buildTransportFromParams(type, params, server) {
  const net = String(type || "tcp").toLowerCase();
  if (net === "tcp" || net === "raw" || net === "none" || !net) {
    const headerType = (params.get("headerType") || "").toLowerCase();
    if (headerType === "http") {
      const host = params.get("host");
      const path = params.get("path") || "/";
      return {
        type: "http",
        ...(host ? { host: host.split(",").map((h) => h.trim()).filter(Boolean) } : {}),
        path
      };
    }
    return undefined;
  }
  if (net === "ws" || net === "websocket") {
    const host = params.get("host") || params.get("sni") || server;
    const rawPath = params.get("path") || "/";
    let path = rawPath;
    let maxEarlyData;
    const edMatch = rawPath.match(/[?&]ed=(\d+)/);
    if (edMatch) {
      maxEarlyData = Number(edMatch[1]);
      path = rawPath.replace(/[?&]ed=\d+/, "") || "/";
    }
    return {
      type: "ws",
      path,
      ...(host ? { headers: { Host: host } } : {}),
      ...(maxEarlyData ? { max_early_data: maxEarlyData, early_data_header_name: "Sec-WebSocket-Protocol" } : {})
    };
  }
  if (net === "grpc") {
    return {
      type: "grpc",
      service_name: params.get("serviceName") || params.get("path") || ""
    };
  }
  if (net === "httpupgrade") {
    const host = params.get("host") || params.get("sni") || server;
    return {
      type: "httpupgrade",
      ...(host ? { host } : {}),
      path: params.get("path") || "/"
    };
  }
  if (net === "h2" || net === "http") {
    const host = params.get("host");
    return {
      type: "http",
      ...(host ? { host: host.split(",").map((h) => h.trim()).filter(Boolean) } : {}),
      path: params.get("path") || "/"
    };
  }
  if (net === "xhttp" || net === "splithttp") {
    return { __unsupported: "xhttp" };
  }
  return undefined;
}

function buildTlsFromParams(security, params, server) {
  const sec = String(security || "none").toLowerCase();
  if (sec !== "tls" && sec !== "reality") return undefined;

  const sni = params.get("sni") || params.get("peer") || params.get("host") || server;
  const alpn = normalizeAlpn(params.get("alpn"));
  const fp = params.get("fp");
  const insecure = params.get("allowInsecure") === "1" || params.get("insecure") === "1";

  const tls = {
    enabled: true,
    ...(sni ? { server_name: sni } : {}),
    ...(alpn ? { alpn } : {}),
    ...(insecure ? { insecure: true } : {})
  };

  if (fp || sec === "reality") {
    tls.utls = {
      enabled: true,
      fingerprint: normalizeFingerprint(fp || "chrome")
    };
  }

  if (sec === "reality") {
    const pbk = params.get("pbk") || "";
    const sid = params.get("sid") || "";
    tls.reality = {
      enabled: true,
      public_key: pbk,
      ...(sid ? { short_id: sid } : {})
    };
  }

  return tls;
}

function parseVlessUri(uri, idx) {
  const u = new URL(uri);
  const server = u.hostname.replace(/^\[|\]$/g, "");
  const port = Number(u.port) || 443;
  const uuid = safeDecodeURIComponent(u.username);
  if (!server || !uuid) return null;

  const params = u.searchParams;
  const net = (params.get("type") || "tcp").toLowerCase();
  const sec = (params.get("security") || "none").toLowerCase();
  const flow = normalizeFlow(params.get("flow"));
  const name = safeDecodeURIComponent(u.hash.slice(1)).trim() || `VLESS ${server}:${port}`;

  const transport = buildTransportFromParams(net, params, server);
  if (transport?.__unsupported) {
    return {
      id: `srv-${idx}-${makeShortId(uri)}`,
      name,
      protocol: "vless",
      security: sec,
      transport: net,
      server,
      port,
      unsupportedTransport: transport.__unsupported,
      rawUri: uri,
      outbounds: []
    };
  }

  const tls = buildTlsFromParams(sec, params, server);
  const outbound = {
    type: "vless",
    server,
    server_port: port,
    uuid,
    ...(flow ? { flow } : {}),
    ...(tls ? { tls } : {}),
    ...(transport ? { transport } : {})
  };

  return {
    id: `srv-${idx}-${makeShortId(uri)}`,
    name,
    protocol: "vless",
    security: sec,
    transport: net,
    server,
    port,
    rawUri: uri,
    outbounds: [outbound]
  };
}

function parseVmessUri(uri, idx) {
  const payload = uri.slice("vmess://".length);
  const json = JSON.parse(decodeBase64Flexible(payload));
  const server = String(json.add || "").trim();
  const port = Number(json.port) || 443;
  const uuid = String(json.id || "").trim();
  if (!server || !uuid) return null;

  const net = String(json.net || "tcp").toLowerCase();
  const sec = String(json.tls || "").toLowerCase() === "tls" ? "tls" : "none";
  const name = String(json.ps || "").trim() || `VMess ${server}:${port}`;

  const fakeParams = new URLSearchParams();
  if (json.host) fakeParams.set("host", String(json.host));
  if (json.path) fakeParams.set("path", String(json.path));
  if (json.sni) fakeParams.set("sni", String(json.sni));
  if (json.fp) fakeParams.set("fp", String(json.fp));
  if (json.alpn) fakeParams.set("alpn", String(json.alpn));
  if (json.type) fakeParams.set("headerType", String(json.type));

  const transport = buildTransportFromParams(net, fakeParams, server);
  const tls = buildTlsFromParams(sec, fakeParams, server);

  const outbound = {
    type: "vmess",
    server,
    server_port: port,
    uuid,
    security: String(json.scy || "auto"),
    alter_id: Number(json.aid) || 0,
    ...(tls ? { tls } : {}),
    ...(transport && !transport.__unsupported ? { transport } : {})
  };

  return {
    id: `srv-${idx}-${makeShortId(uri)}`,
    name,
    protocol: "vmess",
    security: sec,
    transport: net,
    server,
    port,
    rawUri: uri,
    outbounds: [outbound]
  };
}

function parseTrojanUri(uri, idx) {
  const u = new URL(uri);
  const server = u.hostname.replace(/^\[|\]$/g, "");
  const port = Number(u.port) || 443;
  const password = safeDecodeURIComponent(u.username);
  if (!server || !password) return null;

  const params = u.searchParams;
  const net = (params.get("type") || "tcp").toLowerCase();
  const sec = (params.get("security") || "tls").toLowerCase();
  const name = safeDecodeURIComponent(u.hash.slice(1)).trim() || `Trojan ${server}:${port}`;
  const transport = buildTransportFromParams(net, params, server);
  const tls = buildTlsFromParams(sec === "none" ? "tls" : sec, params, server);

  const outbound = {
    type: "trojan",
    server,
    server_port: port,
    password,
    ...(tls ? { tls } : {}),
    ...(transport && !transport.__unsupported ? { transport } : {})
  };

  return {
    id: `srv-${idx}-${makeShortId(uri)}`,
    name,
    protocol: "trojan",
    security: sec,
    transport: net,
    server,
    port,
    rawUri: uri,
    outbounds: [outbound]
  };
}

function parseShadowsocksUri(uri, idx) {
  const hashIdx = uri.indexOf("#");
  const name = hashIdx >= 0 ? safeDecodeURIComponent(uri.slice(hashIdx + 1)).trim() : "";
  const withoutHash = hashIdx >= 0 ? uri.slice(0, hashIdx) : uri;
  const body = withoutHash.slice("ss://".length);

  let method = "";
  let password = "";
  let server = "";
  let port = 0;

  const qIdx = body.indexOf("?");
  const mainPart = qIdx >= 0 ? body.slice(0, qIdx) : body;

  if (mainPart.includes("@")) {
    const atIdx = mainPart.lastIndexOf("@");
    const userInfo = mainPart.slice(0, atIdx);
    const hostPort = mainPart.slice(atIdx + 1);
    const decodedUser = userInfo.includes(":")
      ? safeDecodeURIComponent(userInfo)
      : decodeBase64Flexible(userInfo);
    const colonIdx = decodedUser.indexOf(":");
    if (colonIdx > 0) {
      method = decodedUser.slice(0, colonIdx);
      password = decodedUser.slice(colonIdx + 1);
    }
    const parsedHost = new URL(`http://${hostPort}`);
    server = parsedHost.hostname.replace(/^\[|\]$/g, "");
    port = Number(parsedHost.port);
  } else {
    const decoded = decodeBase64Flexible(mainPart);
    const atIdx = decoded.lastIndexOf("@");
    if (atIdx > 0) {
      const userInfo = decoded.slice(0, atIdx);
      const hostPort = decoded.slice(atIdx + 1);
      const colonIdx = userInfo.indexOf(":");
      if (colonIdx > 0) {
        method = userInfo.slice(0, colonIdx);
        password = userInfo.slice(colonIdx + 1);
      }
      const parsedHost = new URL(`http://${hostPort}`);
      server = parsedHost.hostname.replace(/^\[|\]$/g, "");
      port = Number(parsedHost.port);
    }
  }

  if (!server || !port || !method) return null;

  const outbound = {
    type: "shadowsocks",
    server,
    server_port: port,
    method,
    password
  };

  return {
    id: `srv-${idx}-${makeShortId(uri)}`,
    name: name || `SS ${server}:${port}`,
    protocol: "shadowsocks",
    security: "aead",
    transport: "tcp",
    server,
    port,
    rawUri: uri,
    outbounds: [outbound]
  };
}

function parseHysteria2Uri(uri, idx) {
  const normalized = uri.replace(/^hy2:\/\//i, "hysteria2://");
  const u = new URL(normalized);
  const server = u.hostname.replace(/^\[|\]$/g, "");
  const port = Number(u.port) || 443;
  const password = safeDecodeURIComponent(u.password ? `${u.username}:${u.password}` : u.username);
  if (!server || !password) return null;

  const params = u.searchParams;
  const sni = params.get("sni") || params.get("peer") || server;
  const insecure = params.get("insecure") === "1" || params.get("allowInsecure") === "1";
  const obfsType = params.get("obfs");
  const obfsPassword = params.get("obfs-password");
  const alpn = normalizeAlpn(params.get("alpn"));
  const name = safeDecodeURIComponent(u.hash.slice(1)).trim() || `Hysteria2 ${server}:${port}`;

  const outbound = {
    type: "hysteria2",
    server,
    server_port: port,
    password,
    ...(obfsType && obfsType !== "none" ? { obfs: { type: obfsType, password: obfsPassword || "" } } : {}),
    tls: {
      enabled: true,
      server_name: sni,
      ...(alpn ? { alpn } : {}),
      ...(insecure ? { insecure: true } : {})
    }
  };

  return {
    id: `srv-${idx}-${makeShortId(uri)}`,
    name,
    protocol: "hysteria2",
    security: "tls",
    transport: "quic",
    server,
    port,
    rawUri: uri,
    outbounds: [outbound]
  };
}

function parseTuicUri(uri, idx) {
  const u = new URL(uri);
  const server = u.hostname.replace(/^\[|\]$/g, "");
  const port = Number(u.port) || 443;
  const uuid = safeDecodeURIComponent(u.username);
  const password = safeDecodeURIComponent(u.password);
  if (!server || !uuid) return null;

  const params = u.searchParams;
  const sni = params.get("sni") || server;
  const alpn = normalizeAlpn(params.get("alpn")) || ["h3"];
  const insecure = params.get("allow_insecure") === "1" || params.get("insecure") === "1";
  const cc = params.get("congestion_control") || "bbr";
  const udpRelay = params.get("udp_relay_mode") || "native";
  const name = safeDecodeURIComponent(u.hash.slice(1)).trim() || `TUIC ${server}:${port}`;

  const outbound = {
    type: "tuic",
    server,
    server_port: port,
    uuid,
    password,
    congestion_control: cc,
    udp_relay_mode: udpRelay,
    tls: {
      enabled: true,
      server_name: sni,
      alpn,
      ...(insecure ? { insecure: true } : {})
    }
  };

  return {
    id: `srv-${idx}-${makeShortId(uri)}`,
    name,
    protocol: "tuic",
    security: "tls",
    transport: "quic",
    server,
    port,
    rawUri: uri,
    outbounds: [outbound]
  };
}

function parseSocksUri(uri, idx) {
  const u = new URL(uri);
  const server = u.hostname.replace(/^\[|\]$/g, "");
  const port = Number(u.port) || 1080;
  if (!server) return null;
  const name = safeDecodeURIComponent(u.hash.slice(1)).trim() || `SOCKS5 ${server}:${port}`;
  const outbound = {
    type: "socks",
    server,
    server_port: port,
    ...(u.username ? { username: safeDecodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: safeDecodeURIComponent(u.password) } : {})
  };
  return {
    id: `srv-${idx}-${makeShortId(uri)}`,
    name,
    protocol: "socks",
    security: "none",
    transport: "tcp",
    server,
    port,
    rawUri: uri,
    outbounds: [outbound]
  };
}

function parseHttpUri(uri, idx) {
  const u = new URL(uri);
  const server = u.hostname.replace(/^\[|\]$/g, "");
  const port = Number(u.port) || (u.protocol === "https:" ? 443 : 8080);
  if (!server) return null;
  const name = safeDecodeURIComponent(u.hash.slice(1)).trim() || `HTTP ${server}:${port}`;
  const outbound = {
    type: "http",
    server,
    server_port: port,
    ...(u.username ? { username: safeDecodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: safeDecodeURIComponent(u.password) } : {}),
    ...(u.protocol === "https:" ? { tls: { enabled: true, server_name: server } } : {})
  };
  return {
    id: `srv-${idx}-${makeShortId(uri)}`,
    name,
    protocol: "http",
    security: u.protocol === "https:" ? "tls" : "none",
    transport: "tcp",
    server,
    port,
    rawUri: uri,
    outbounds: [outbound]
  };
}

/**
 * Converts a single Xray-core JSON outbound (as returned by Happ / INCY / Remnawave JSON subscriptions)
 * into a native sing-box 1.14 outbound object. Returns null if unsupported (e.g. xhttp).
 */
export function xrayOutboundToSingBox(ob) {
  if (!ob || typeof ob !== "object") return null;
  const proto = String(ob.protocol || "").toLowerCase();
  if (["freedom", "blackhole", "dns", "direct", "block"].includes(proto)) return null;

  const ss = ob.streamSettings || {};
  const net = String(ss.network || "tcp").toLowerCase();
  const sec = String(ss.security || "none").toLowerCase();

  // Xray-only xhttp / splithttp transport is not natively supported in sing-box yet
  if (net === "xhttp" || net === "splithttp") return null;

  const buildXrayTls = (fallbackServer) => {
    if (sec === "reality") {
      const rs = ss.realitySettings || {};
      return {
        enabled: true,
        server_name: rs.serverName || fallbackServer,
        utls: {
          enabled: true,
          fingerprint: normalizeFingerprint(rs.fingerprint || "chrome")
        },
        reality: {
          enabled: true,
          public_key: rs.publicKey || "",
          ...(rs.shortId ? { short_id: rs.shortId } : {})
        }
      };
    }
    if (sec === "tls") {
      const ts = ss.tlsSettings || {};
      const alpn = normalizeAlpn(ts.alpn);
      return {
        enabled: true,
        server_name: ts.serverName || fallbackServer,
        ...(alpn ? { alpn } : {}),
        ...(ts.allowInsecure ? { insecure: true } : {}),
        ...(ts.fingerprint ? { utls: { enabled: true, fingerprint: normalizeFingerprint(ts.fingerprint) } } : {})
      };
    }
    return undefined;
  };

  const buildXrayTransport = (fallbackServer) => {
    if (net === "ws" || net === "websocket") {
      const ws = ss.wsSettings || {};
      const host = ws.host || ws.headers?.Host || ws.headers?.host || fallbackServer;
      return {
        type: "ws",
        path: ws.path || "/",
        ...(host ? { headers: { ...(ws.headers || {}), Host: host } } : {})
      };
    }
    if (net === "grpc") {
      const g = ss.grpcSettings || {};
      return {
        type: "grpc",
        service_name: g.serviceName || ""
      };
    }
    if (net === "httpupgrade") {
      const h = ss.httpupgradeSettings || {};
      return {
        type: "httpupgrade",
        ...(h.host ? { host: h.host } : {}),
        path: h.path || "/"
      };
    }
    return undefined;
  };

  if (proto === "vless") {
    const vnext = ob.settings?.vnext?.[0];
    const user = vnext?.users?.[0];
    if (!vnext?.address || !user?.id) return null;
    const flow = normalizeFlow(user.flow);
    const tls = buildXrayTls(vnext.address);
    const transport = buildXrayTransport(vnext.address);
    return {
      type: "vless",
      server: vnext.address,
      server_port: Number(vnext.port) || 443,
      uuid: user.id,
      ...(flow ? { flow } : {}),
      ...(tls ? { tls } : {}),
      ...(transport ? { transport } : {})
    };
  }

  if (proto === "vmess") {
    const vnext = ob.settings?.vnext?.[0];
    const user = vnext?.users?.[0];
    if (!vnext?.address || !user?.id) return null;
    const tls = buildXrayTls(vnext.address);
    const transport = buildXrayTransport(vnext.address);
    return {
      type: "vmess",
      server: vnext.address,
      server_port: Number(vnext.port) || 443,
      uuid: user.id,
      security: user.security || "auto",
      alter_id: Number(user.alterId) || 0,
      ...(tls ? { tls } : {}),
      ...(transport ? { transport } : {})
    };
  }

  if (proto === "trojan") {
    const srv = ob.settings?.servers?.[0];
    if (!srv?.address || !srv?.password) return null;
    const tls = buildXrayTls(srv.address) || { enabled: true, server_name: srv.address };
    const transport = buildXrayTransport(srv.address);
    return {
      type: "trojan",
      server: srv.address,
      server_port: Number(srv.port) || 443,
      password: srv.password,
      tls,
      ...(transport ? { transport } : {})
    };
  }

  if (proto === "shadowsocks") {
    const srv = ob.settings?.servers?.[0];
    if (!srv?.address || !srv?.method) return null;
    return {
      type: "shadowsocks",
      server: srv.address,
      server_port: Number(srv.port) || 443,
      method: srv.method,
      password: srv.password || ""
    };
  }

  if (proto === "hysteria" || proto === "hysteria2") {
    const s = ob.settings || {};
    const hs = ss.hysteriaSettings || {};
    const address = s.address || s.server;
    const port = Number(s.port || s.server_port) || 443;
    const password = hs.auth || s.auth || s.password || "";
    if (!address || !password) return null;
    const ts = ss.tlsSettings || {};
    const alpn = normalizeAlpn(ts.alpn);
    return {
      type: "hysteria2",
      server: address,
      server_port: port,
      password,
      tls: {
        enabled: true,
        server_name: ts.serverName || address,
        ...(alpn ? { alpn } : {}),
        ...(ts.allowInsecure ? { insecure: true } : {})
      }
    };
  }

  return null;
}

/**
 * Parses a full Xray JSON profile object (one element of a Remnawave/Happ JSON subscription array)
 * into a unified ServerEntry with 1 or more compiled sing-box outbounds.
 */
export function parseXrayProfileObject(item, idx = 0) {
  if (!item || typeof item !== "object" || !Array.isArray(item.outbounds)) return null;
  const name = String(item.remarks || item.name || `Сервер #${idx + 1}`).trim();

  const compiled = [];
  const rawProtocols = new Set();
  const rawSecurities = new Set();
  const rawTransports = new Set();
  let firstServer = "";
  let firstPort = 0;
  let skippedXhttp = 0;

  for (const ob of item.outbounds) {
    const p = String(ob?.protocol || "").toLowerCase();
    if (["freedom", "blackhole", "dns", "direct", "block"].includes(p)) continue;
    const net = String(ob?.streamSettings?.network || "tcp").toLowerCase();
    if (net === "xhttp" || net === "splithttp") {
      skippedXhttp++;
      continue;
    }
    const sb = xrayOutboundToSingBox(ob);
    if (sb) {
      compiled.push(sb);
      rawProtocols.add(sb.type);
      rawSecurities.add(sb.tls?.reality?.enabled ? "reality" : sb.tls?.enabled ? "tls" : "none");
      rawTransports.add(sb.transport?.type || (sb.type === "hysteria2" ? "quic" : "tcp"));
      if (!firstServer && sb.server) {
        firstServer = sb.server;
        firstPort = sb.server_port || 0;
      }
    }
  }

  // Detect informational placeholder items (like "Лимит устройств" pointing to 127.0.0.1 or security=none bogus node)
  const isNoticeOnly =
    compiled.length > 0 &&
    compiled.every((o) =>
      o.server === "127.0.0.1" ||
      o.server === "0.0.0.0" ||
      o.server === "localhost" ||
      /лимит устройств|включите поддержку hwid|зайдите в бот|откройте раздел|отвяжите/i.test(name)
    );

  if (compiled.length === 0 && skippedXhttp === 0) return null;

  const protoLabel = rawProtocols.size > 1
    ? "multi"
    : ([...rawProtocols][0] || (skippedXhttp > 0 ? "xhttp" : "proxy"));

  return {
    id: `srv-${idx}-${makeShortId(`${name}|${firstServer}|${firstPort}|${compiled.length}`)}`,
    name,
    protocol: protoLabel,
    security: [...rawSecurities][0] || "none",
    transport: [...rawTransports][0] || "tcp",
    server: firstServer,
    port: firstPort,
    isNotice: isNoticeOnly,
    outbounds: compiled
  };
}

/**
 * Parses a subscription payload (Xray JSON array, Sing-Box JSON object, base64 URI list, or plain URI list)
 * into `{ servers, notices, format }`.
 */
export function parseSubscriptionPayload(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return { servers: [], notices: [], format: "empty" };

  // 1. Try JSON first (Remnawave/Happ Xray JSON array OR Sing-Box JSON config)
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        const servers = [];
        const notices = [];
        parsed.forEach((item, idx) => {
          const entry = parseXrayProfileObject(item, idx);
          if (!entry) return;
          if (entry.isNotice) notices.push(entry.name);
          else if (entry.outbounds.length > 0) servers.push(entry);
        });
        return { servers, notices, format: "xray-json-array" };
      }
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.outbounds)) {
        // Single Xray JSON object vs Sing-Box JSON object
        const isSingBox = parsed.outbounds.some((o) => typeof o.type === "string");
        if (isSingBox) {
          const skipTypes = new Set(["direct", "block", "dns", "selector", "urltest"]);
          const servers = [];
          parsed.outbounds.forEach((ob, idx) => {
            if (!ob || skipTypes.has(ob.type) || !ob.server) return;
            const clean = { ...ob };
            delete clean.tag;
            servers.push({
              id: `srv-${idx}-${makeShortId(JSON.stringify(clean))}`,
              name: String(ob.tag || `${ob.type} ${ob.server}`).trim(),
              protocol: ob.type,
              security: ob.tls?.reality?.enabled ? "reality" : ob.tls?.enabled ? "tls" : "none",
              transport: ob.transport?.type || (ob.type === "hysteria2" ? "quic" : "tcp"),
              server: ob.server,
              port: ob.server_port || 443,
              outbounds: [clean]
            });
          });
          return { servers, notices: [], format: "singbox-json" };
        } else {
          const entry = parseXrayProfileObject(parsed, 0);
          return {
            servers: entry && !entry.isNotice && entry.outbounds.length ? [entry] : [],
            notices: entry?.isNotice ? [entry.name] : [],
            format: "xray-json"
          };
        }
      }
    } catch { /* fall through to URI parsing */ }
  }

  // 2. Base64-encoded URI list or plain URI list
  let decoded = text;
  const looksBase64 = /^[A-Za-z0-9+/=\r\n_-]+$/.test(text) && !text.includes("://");
  if (looksBase64) {
    try {
      const candidate = decodeBase64Flexible(text);
      if (candidate.includes("://")) decoded = candidate;
    } catch { /* keep raw */ }
  }

  const lines = decoded.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const servers = [];
  const notices = [];
  lines.forEach((line, idx) => {
    const entry = parseProxyUri(line, idx);
    if (!entry) return;
    const isNotice =
      entry.server === "127.0.0.1" ||
      entry.server === "0.0.0.0" ||
      /лимит устройств|включите поддержку hwid|зайдите в бот|откройте раздел|отвяжите/i.test(entry.name);
    if (isNotice) {
      notices.push(entry.name);
    } else if (entry.outbounds.length > 0) {
      servers.push(entry);
    }
  });

  return { servers, notices, format: looksBase64 ? "base64-uris" : "plain-uris" };
}
