import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

// Built-in boilerplate Chinese/geoip rules we skip during import so we only bring user's clean custom lists
const BOILERPLATE_RE = /^(阻断|绕过|代理|最终|Приватные|Блокировка рекламы|Торрент напрямую|Остальное|Everything else|direct-all|Google cn|api\.ip\.sb|Доступные только в России|Заблокированные|Дискорд|DNS в прокси)/i;

function dedupeClean(list) {
  const seen = new Set();
  const out = [];
  for (const raw of list || []) {
    const v = String(raw || "").trim().replace(/,$/, "");
    if (!v || v.startsWith("#")) continue;
    if (/^(geosite:|geoip:|ext:)/i.test(v)) continue;
    const key = v.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
}

/**
 * Reads user-defined custom routing rules from v2rayN's SQLite database (read-only). Never touches secrets or private profiles.
 */
export function importRulesFromV2rayN(dbPath) {
  if (!dbPath || typeof dbPath !== "string" || !existsSync(dbPath)) {
    return { ok: false, error: dbPath ? `База v2rayN не найдена: ${dbPath}` : "Не выбран файл базы v2rayN (guiNDB.db)", presets: [] };
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare("SELECT Id, Remarks, RuleSet FROM RoutingItem").all();
    const byName = new Map();

    for (const row of rows) {
      let arr = [];
      try {
        arr = JSON.parse(row.RuleSet || "[]");
      } catch {
        continue;
      }
      for (const r of arr) {
        const name = String(r.Remarks || "").trim();
        if (!name || BOILERPLATE_RE.test(name)) continue;

        const domains = dedupeClean(r.Domain);
        const ips = dedupeClean(r.Ip);
        const processes = dedupeClean(r.Process);
        const ports = r.Port
          ? String(r.Port).split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
          : [];
        const protocols = Array.isArray(r.Protocol) ? r.Protocol.filter(Boolean) : [];
        const network = r.Network && r.Network !== "tcp,udp" ? String(r.Network).toLowerCase() : "";

        if (domains.length === 0 && ips.length === 0 && processes.length === 0 && ports.length === 0) {
          continue;
        }

        const totalScore = domains.length + ips.length + processes.length + ports.length;
        const prev = byName.get(name.toLowerCase());
        if (!prev || totalScore > prev._score) {
          byName.set(name.toLowerCase(), {
            _score: totalScore,
            id: `preset-v2-${name.toLowerCase().replace(/[^a-z0-9а-яё]+/gi, "-").replace(/^-|-$/g, "").slice(0, 32)}`,
            name,
            suggestedAction: r.OutboundTag === "block" ? "block" : r.OutboundTag === "direct" ? "direct" : "proxy",
            domains,
            ips,
            processes,
            ports,
            protocols,
            network
          });
        }
      }
    }

    const presets = [...byName.values()].map(({ _score, ...rest }) => rest);
    return { ok: true, presets };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), presets: [] };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}
