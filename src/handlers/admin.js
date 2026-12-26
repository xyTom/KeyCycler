import { STATUS } from "../constants.js";
import { badRequest, json } from "../lib/http.js";
import { parseLines, splitBatches } from "../lib/batch.js";
import { sha256Hex } from "../lib/crypto.js";
import { extractShardFromKeyId } from "../lib/shard.js";
import { durableAdminStatus } from "../lib/durable.js";

export async function adminImportKeys(req, env) {
  if (req.method !== "POST") return badRequest("Use POST");

  const body = await req.text();
  const keys = parseLines(body, { maxLines: 10_000 });
  if (keys.length === 0) return badRequest("No keys provided");

  const valid = keys.filter(k => /^[!-~]{10,1024}$/.test(k));
  const unique = [...new Set(valid)];
  const rejected = keys.length - valid.length;
  const now = Date.now();
  const insertStmt = env.KEY_DB.prepare(
    "INSERT OR IGNORE INTO keys (key_id, key_plain, status, last_checked, last_error) VALUES (?, ?, ?, ?, ?)",
  );

  let inserted = 0;
  let skipped = keys.length - unique.length - rejected;

  // Hashing is CPU-expensive; keep batches small to stay within Worker limits.
  for (const chunk of splitBatches(unique, 500)) {
    const statements = [];
    const hashed = await Promise.all(chunk.map((k) => sha256Hex(k)));
    for (let i = 0; i < chunk.length; i++) {
      const keyPlain = chunk[i];
      const keyId = hashed[i];
      statements.push(insertStmt.bind(keyId, keyPlain, STATUS.UNKNOWN, now, null));
    }
    const results = await env.KEY_DB.batch(statements);
    for (const r of results) {
      const changes = r?.meta?.changes || 0;
      if (changes > 0) inserted += changes;
      else skipped += 1;
    }
  }

  return json({ received: keys.length, inserted, skipped, rejected });
}

export async function adminStats(_req, env) {
  const out = await env.KEY_DB.prepare("SELECT status, COUNT(*) AS cnt FROM keys GROUP BY status").all();
  const counts = {};
  let total = 0;
  for (const row of out.results || []) {
    counts[row.status] = row.cnt;
    total += row.cnt;
  }
  return json({ total, counts });
}

export async function adminEnableDisable(req, env, { status }) {
  if (req.method !== "POST") return badRequest("Use POST");
  const payload = await req.json().catch(() => null);
  if (!payload || typeof payload !== "object") return badRequest("Invalid JSON");

  const keysPlain = Array.isArray(payload.keys) ? payload.keys : null;
  const keyIdsIn = Array.isArray(payload.key_ids) ? payload.key_ids : null;

  if ((!keysPlain || keysPlain.length === 0) && (!keyIdsIn || keyIdsIn.length === 0)) {
    return badRequest("Provide `keys` or `key_ids`");
  }

  const input = (keyIdsIn?.length ? keyIdsIn : keysPlain) || [];
  if (input.length > 10_000 || !input.every(k => typeof k === "string")) return badRequest("Invalid key list");
  const normalized = [...new Set(input.map(k => k.trim()).filter(Boolean))];
  const fromIds = Boolean(keyIdsIn?.length);
  const keyIds = fromIds ? [...new Set(normalized.map(k => k.toLowerCase()))]
    : await Promise.all(normalized.map(k => sha256Hex(k)));
  if (keyIds.length === 0 || !keyIds.every(k => /^[0-9a-f]{64}$/.test(k))) return badRequest("Invalid key IDs");

  const now = Date.now();
  const stmt = env.KEY_DB.prepare(`UPDATE keys SET status=?,
    last_checked=MAX(COALESCE(last_checked, 0) + 1, ?), last_error=NULL
    WHERE key_id=? RETURNING key_id, last_checked`);
  let updated = 0;
  const byShard = new Map();
  for (const chunk of splitBatches(keyIds, 500)) {
    const results = await env.KEY_DB.batch(chunk.map(id => stmt.bind(status, now, id)));
    for (const res of results) {
      for (const row of res.results || []) {
        updated++;
        const shard = extractShardFromKeyId(row.key_id);
        if (!byShard.has(shard)) byShard.set(shard, []);
        byShard.get(shard).push({ key_id: row.key_id, changed_at: row.last_checked });
      }
    }
  }

  // The D1 catalog is committed first. A failed shard sync is visible to
  // the administrator instead of reporting a fully applied operation.
  const pendingShards = (await Promise.all([...byShard].map(async ([shard, rows]) => {
    try {
      await durableAdminStatus(env, shard, rows, status === STATUS.INVALID);
      return null;
    } catch {
      return shard;
    }
  }))).filter(Boolean);
  return json({ updated, status, ...(pendingShards.length ? { pending_shards: pendingShards } : {}) },
    { status: pendingShards.length ? 503 : 200 });
}
