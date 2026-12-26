import { DurableObject } from "cloudflare:workers";

import { EVENT_TYPE, SHARD_COUNT, STATUS } from "../constants.js";
import { badRequest, json } from "../lib/http.js";
import { clamp, MAX_RATE_LIMIT_TTL_MS, MIN_RATE_LIMIT_TTL_MS } from "../lib/rate_limit.js";
import { isValidHex2, shardUpperBound } from "../lib/shard.js";

const CURSOR_FLUSH_EVERY = 64;
const CURSOR_FLUSH_INTERVAL_MS = 1000;
const REFILL_INTERVAL_MS = 300_000;
const REFILL_ERROR_RETRY_MS = 30_000;
const MAX_POOL_SIZE = 2000;
const MAX_REFILL_PAGES = 12;
const KEY_ID = /^[0-9a-f]{64}$/;
const REFILL_CURSOR = "refill_cursor_eligible_v2";

export class KeyShardV2 extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);

    this.cfg = this._loadConfig(env);
    this.ring = [];
    this.byId = new Map();
    this.overrides = new Map();
    this.coolPersist = new Map(); // key_id -> { until_ms, streak, last_429_at }
    this.coolEphemeral = new Map(); // key_id -> until_ms
    this.coolEphemeralSetAt = new Map(); // key_id -> when the current ephemeral deadline was established
    this.promotions = new Map(); // key_id -> observed_at of the accepted UNKNOWN -> ACTIVE promotion
    this.cursorSeq = 0;
    this.cursorDirtyCount = 0;
    this.cursorLastFlush = 0;
    this.refillInFlight = null;
    this.nextRefillAt = 0;
    this.membershipRevision = 0;
    this.shard = null;
    this.lower = null;
    this.upper = null;

    ctx.blockConcurrencyWhile(async () => {
      this._ensureSchema();
      this._loadFromSQL();
      await this._scheduleAlarm(Date.now() + REFILL_INTERVAL_MS + Math.floor(Math.random() * 60_000));
    });
  }

  get sql() {
    return this.ctx.storage.sql;
  }

  _loadConfig(env) {
    const minIntervalMs = Math.ceil(60_000 / Math.max(parseInt(env.DEFAULT_RPM || "3", 10) || 3, 1));
    const expectedGlobalRps = Math.max(1, parseFloat(env.EXPECTED_GLOBAL_RPS || "2000") || 2000);
    const safety = Math.max(1, parseFloat(env.SAFETY || "2.0") || 2.0);
    const target = Math.ceil((expectedGlobalRps / SHARD_COUNT) * (minIntervalMs / 1000) * safety);
    const cap = clamp(parseInt(env.MAX_POOL_SIZE || "2000", 10) || 2000, 1, MAX_POOL_SIZE);
    return {
      cap,
      minIntervalMs,
      target: Math.max(clamp(target, 200, cap), clamp(parseInt(env.MIN_POOL_SIZE || "200", 10) || 200, 1, cap)),
      refillBatch: clamp(parseInt(env.REFILL_BATCH || "200", 10) || 200, 1, cap),
      initialFill: clamp(parseInt(env.INITIAL_FILL || "200", 10) || 200, 1, cap),
      initialFillTimeoutMs: Math.max(1, parseInt(env.INITIAL_FILL_TIMEOUT_MS || "3000", 10) || 3000),
      streakDecayMs: 5 * 60_000,
      unknownMaxStreak: 6,
      activeMaxStreak: 3,
      unknownCapMs: 30 * 60_000,
      activeCapMs: 10 * 60_000,
    };
  }

  _ensureSchema() {
    // Reuse the existing ring and key IDs. The extra table protects a shard
    // against old refill pages and queue outages after local invalidation.
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
      const version = this._getMetaInt("schema_version") ?? 0;
      if (version < 1) {
        this.sql.exec(`CREATE TABLE IF NOT EXISTS ring (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          key_id TEXT UNIQUE NOT NULL,
          key_plain TEXT NOT NULL,
          pool TEXT NOT NULL CHECK(pool IN ('active', 'unknown'))
        )`);
        this.sql.exec(`CREATE TABLE IF NOT EXISTS cooldown (
          key_id TEXT PRIMARY KEY,
          until_ms INTEGER NOT NULL,
          streak INTEGER NOT NULL DEFAULT 0,
          last_429_at INTEGER NOT NULL
        )`);
        this.sql.exec("CREATE INDEX IF NOT EXISTS idx_cooldown_until ON cooldown(until_ms)");
        this.sql.exec("CREATE INDEX IF NOT EXISTS idx_ring_pool_seq ON ring(pool, seq)");
      }
      if (version < 2) {
        this.sql.exec(`CREATE TABLE IF NOT EXISTS key_override (
          key_id TEXT PRIMARY KEY, changed_at INTEGER NOT NULL, blocked INTEGER NOT NULL
        )`);
        this._setMeta("schema_version", 2);
      }
      if (version < 3) {
        // Accepted promotion timestamps order later retirement reports the
        // same way the queue consumer orders them against D1 last_checked.
        this.sql.exec(`CREATE TABLE IF NOT EXISTS key_promotion (
          key_id TEXT PRIMARY KEY, promoted_at INTEGER NOT NULL
        )`);
        this._setMeta("schema_version", 3);
      }
    });
  }

  _loadFromSQL() {
    const now = Date.now();
    for (const row of this.sql.exec("SELECT key_id, until_ms, streak, last_429_at FROM cooldown WHERE until_ms > ?", now)) {
      this.coolPersist.set(row.key_id, {
        until_ms: row.until_ms,
        streak: row.streak || 0,
        last_429_at: row.last_429_at || 0,
      });
    }
    for (const row of this.sql.exec("SELECT key_id, changed_at, blocked FROM key_override")) {
      this.overrides.set(row.key_id, row);
    }
    for (const row of this.sql.exec("SELECT key_id, promoted_at FROM key_promotion")) {
      this.promotions.set(row.key_id, row.promoted_at);
    }
    this._reloadRing();
    this.cursorSeq = this._getMetaInt("cursor_seq") ?? this._getMetaInt("cursor_active_seq") ?? 0;
    this.nextRefillAt = this._getMetaInt("refill_after_ms") ?? 0;
    this.cursorLastFlush = now;

    const shard = this._getMeta("shard");
    if (isValidHex2(shard)) this._setShard(shard);
  }

  _reloadRing() {
    // Old versions could hold up to one cap per status. Keep existing rows
    // eligible; apply the new total cap only to future additions.
    this.ring = this.sql.exec("SELECT seq, key_id, key_plain, pool FROM ring ORDER BY seq").toArray();
    this.byId = new Map(this.ring.map(row => [row.key_id, row]));
  }

  _getMeta(key) {
    return this.sql.exec("SELECT value FROM meta WHERE key=?", key).toArray()[0]?.value ?? null;
  }

  _getMetaInt(key) {
    const value = this._getMeta(key);
    return value == null ? null : Number.parseInt(value, 10) || 0;
  }

  _setMeta(key, value) {
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, String(value));
  }

  _setShard(shard) {
    this.shard = shard;
    this.lower = shard;
    this.upper = shardUpperBound(shard);
  }

  _checkpointCursor(now) {
    this._setMeta("cursor_seq", this.cursorSeq);
    this.cursorLastFlush = now;
    this.cursorDirtyCount = 0;
  }

  _lease(now) {
    const ring = this.ring;
    if (!ring.length) return null;

    // The cursor is a boundary, even if the last leased row was removed.
    let low = 0;
    let high = ring.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (ring[mid].seq <= this.cursorSeq) low = mid + 1;
      else high = mid;
    }
    for (let i = 0; i < ring.length; i++) {
      const entry = ring[(low + i) % ring.length];
      const id = entry.key_id;
      if (this.overrides.get(id)?.blocked ||
          (this.coolPersist.get(id)?.until_ms || 0) > now ||
          (this.coolEphemeral.get(id) || 0) > now) continue;
      this.cursorSeq = entry.seq;
      this._setEphemeralCooldown(id, now + this.cfg.minIntervalMs, now);
      if (++this.cursorDirtyCount >= CURSOR_FLUSH_EVERY ||
          now - this.cursorLastFlush >= CURSOR_FLUSH_INTERVAL_MS) this._checkpointCursor(now);
      return { key_id: id, key_plain: entry.key_plain, pool: entry.pool, leased_at: now };
    }
    return null;
  }

  _handleRateLimit(keyId, pool, baseTtlMs, nowMs) {
    const existing = this.coolPersist.get(keyId) || { until_ms: 0, streak: 0, last_429_at: 0 };
    let streak = existing.streak || 0;
    if (nowMs - (existing.last_429_at || 0) > this.cfg.streakDecayMs) streak = 0;

    const isUnknown = pool === "unknown";
    const maxStreak = isUnknown ? this.cfg.unknownMaxStreak : this.cfg.activeMaxStreak;
    const backoffCapMs = isUnknown ? this.cfg.unknownCapMs : this.cfg.activeCapMs;
    streak = Math.min(streak, maxStreak);

    const clampedBase = clamp(baseTtlMs, MIN_RATE_LIMIT_TTL_MS, MAX_RATE_LIMIT_TTL_MS);
    const effectiveCap = Math.max(clampedBase, backoffCapMs);
    let ttlMs = Math.min(clampedBase * Math.pow(2, streak), effectiveCap);
    ttlMs += Math.floor(ttlMs * 0.1 * Math.random());
    ttlMs = clamp(ttlMs, MIN_RATE_LIMIT_TTL_MS, MAX_RATE_LIMIT_TTL_MS);

    const entry = {
      until_ms: nowMs + ttlMs,
      streak: Math.min(streak + 1, maxStreak),
      last_429_at: nowMs,
    };
    this.coolPersist.set(keyId, entry);
    this.sql.exec(
      "INSERT OR REPLACE INTO cooldown (key_id, until_ms, streak, last_429_at) VALUES (?, ?, ?, ?)",
      keyId, entry.until_ms, entry.streak, entry.last_429_at,
    );
    return entry;
  }

  _scheduleRefillNoEarlierThan(at) {
    this.nextRefillAt = at;
    this._setMeta("refill_after_ms", at);
  }

  _fill(minTotal) {
    if (!this.shard || this.ring.length >= minTotal || Date.now() < this.nextRefillAt) return Promise.resolve();
    if (!this.refillInFlight) {
      this.refillInFlight = this._refillToAtLeast(minTotal)
        .catch(error => {
          this._scheduleRefillNoEarlierThan(Date.now() + REFILL_ERROR_RETRY_MS);
          throw error;
        })
        .finally(() => { this.refillInFlight = null; });
    }
    return this.refillInFlight;
  }

  async _initialFillTimeboxed() {
    let timer;
    try {
      await Promise.race([
        this._fill(this.cfg.initialFill),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("initial_fill_timeout")), this.cfg.initialFillTimeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async _refillToAtLeast(target) {
    const start = this._getMeta(REFILL_CURSOR) ?? this.lower;
    let cursorKey = start;
    let wrapped = false;
    let exhausted = false;
    const revision = this.membershipRevision;
    for (let page = 0; page < MAX_REFILL_PAGES && this.ring.length < target; page++) {
      // Merge two ordered streams using the existing (status, key_id) index;
      // one stable order irrespective of whether a key has been verified.
      const op = wrapped ? "<=" : "<";
      const range = `key_id > ? AND key_id ${op} ?`;
      const sql = `SELECT key_id, key_plain, status FROM keys WHERE status=? AND ${range}
        UNION ALL
        SELECT key_id, key_plain, status FROM keys WHERE status=? AND ${range}
        ORDER BY key_id LIMIT ?`;
      const end = wrapped ? start : this.upper;
      const out = await this.env.KEY_DB.prepare(sql)
        .bind(STATUS.ACTIVE, cursorKey, end, STATUS.UNKNOWN, cursorKey, end, this.cfg.refillBatch).all();
      if (revision !== this.membershipRevision) return; // A concurrent admin/report changed membership.
      const rows = out.results || [];
      if (!rows.length) {
        if (wrapped || start === this.lower) {
          exhausted = true;
          break;
        }
        wrapped = true;
        cursorKey = this.lower;
        continue;
      }

      const added = [];
      this.ctx.storage.transactionSync(() => {
        for (const row of rows) {
          if (this.ring.length + added.length >= target) break;
          // Only advance past rows we actually considered, not the unread tail.
          cursorKey = row.key_id;
          if (this.byId.has(row.key_id) || this.overrides.get(row.key_id)?.blocked) continue;
          const pool = row.status === STATUS.ACTIVE ? "active" : "unknown";
          const entry = this.sql.exec(
            "INSERT INTO ring (key_id, key_plain, pool) VALUES (?, ?, ?) RETURNING seq, key_id, key_plain, pool",
            row.key_id, row.key_plain, pool,
          ).one();
          added.push(entry);
        }
        this._setMeta(REFILL_CURSOR, cursorKey);
      });
      this.ring.push(...added);
      for (const entry of added) this.byId.set(entry.key_id, entry);
    }

    if (this.ring.length < target) {
      this._scheduleRefillNoEarlierThan(Date.now() + (exhausted ? REFILL_INTERVAL_MS : REFILL_ERROR_RETRY_MS));
    }
  }

  async _scheduleAlarm(at) {
    const current = await this.ctx.storage.getAlarm();
    if (current == null || at < current) await this.ctx.storage.setAlarm(at);
  }

  async _wakeForRefill() {
    if (this.ring.length < this.cfg.target) {
      await this._scheduleAlarm(Math.max(this.nextRefillAt, Date.now() + 1000));
    }
  }

  async alarm() {
    const now = Date.now();
    this.sql.exec("DELETE FROM cooldown WHERE until_ms <= ?", now);
    for (const [keyId, entry] of this.coolPersist) {
      if (entry.until_ms <= now) this.coolPersist.delete(keyId);
    }
    for (const [keyId, until] of this.coolEphemeral) {
      if (until <= now) this.coolEphemeral.delete(keyId);
    }
    if (this.cursorDirtyCount > 0) this._checkpointCursor(now);
    try {
      await this._fill(this.cfg.target);
    } catch {
      console.error("Key inventory refresh failed", this.shard);
    } finally {
      const next = this.ring.length < this.cfg.target && this.nextRefillAt > now
        ? this.nextRefillAt
        : Date.now() + REFILL_INTERVAL_MS + Math.floor(Math.random() * 60_000);
      await this._scheduleAlarm(next);
    }
  }

  _setEphemeralCooldown(keyId, untilMs, setAt) {
    const existing = this.coolEphemeral.get(keyId) || 0;
    if (untilMs < existing) return; // Never shorten an outstanding ephemeral cooldown.
    this.coolEphemeral.set(keyId, untilMs);
    this.coolEphemeralSetAt.set(keyId, setAt);
  }

  _clearCooldownsBefore(keyId, changedAt) {
    // A delayed admin sync must not erase cooldowns established after the
    // admin change it carries (e.g. a 429 received after D1 committed it).
    const persisted = this.coolPersist.get(keyId);
    if (persisted && (persisted.last_429_at || 0) > changedAt) return;
    const ephemeralUntil = this.coolEphemeral.get(keyId) || 0;
    const keepEphemeral = ephemeralUntil > Date.now() && (this.coolEphemeralSetAt.get(keyId) || 0) > changedAt;
    this.sql.exec("DELETE FROM cooldown WHERE key_id=?", keyId);
    this.coolPersist.delete(keyId);
    if (!keepEphemeral) {
      this.coolEphemeral.delete(keyId);
      this.coolEphemeralSetAt.delete(keyId);
    }
  }

  _writeOverride(keyId, changedAt, blocked) {
    this.sql.exec(
      "INSERT OR REPLACE INTO key_override (key_id, changed_at, blocked) VALUES (?, ?, ?)",
      keyId, changedAt, blocked ? 1 : 0,
    );
    if (blocked) this.sql.exec("DELETE FROM ring WHERE key_id=?", keyId);
  }

  _applyOverrides(rows, blocked) {
    const applied = [];
    this.ctx.storage.transactionSync(() => {
      for (const { key_id: id, changed_at: at } of rows) {
        if (!KEY_ID.test(id) || !id.startsWith(this.shard) || !Number.isSafeInteger(at) || at <= 0) continue;
        const old = this.overrides.get(id);
        if (old && (old.changed_at > at || (old.changed_at === at && Boolean(old.blocked) === blocked))) continue;
        this._writeOverride(id, at, blocked);
        applied.push({ key_id: id, changed_at: at, blocked: blocked ? 1 : 0 });
      }
      if (applied.length) this._setMeta("refill_after_ms", 0);
    });
    if (!applied.length) return 0;
    this.membershipRevision++;
    this.nextRefillAt = 0;
    for (const row of applied) {
      this.overrides.set(row.key_id, row);
      if (row.blocked) {
        this.sql.exec("DELETE FROM cooldown WHERE key_id=?", row.key_id);
        this.coolPersist.delete(row.key_id);
        this.coolEphemeral.delete(row.key_id);
        this.coolEphemeralSetAt.delete(row.key_id);
      } else {
        this._clearCooldownsBefore(row.key_id, row.changed_at);
      }
    }
    if (blocked) this._reloadRing();
    return applied.length;
  }

  async _report(req) {
    const data = await req.json().catch(() => null);
    if (!data || typeof data.key_id !== "string" || !Number.isSafeInteger(data.observed_at) ||
        data.observed_at <= 0 || data.observed_at > Date.now()) return badRequest("Invalid report");
    const keyId = data.key_id;
    const entry = this.byId.get(keyId);
    if (!entry || (this.overrides.get(keyId)?.changed_at ?? 0) >= data.observed_at) return json({ ok: true });

    let event;
    if (data.outcome === "PROMOTE_OK") {
      if (entry.pool === "unknown") {
        this.sql.exec("UPDATE ring SET pool='active' WHERE key_id=?", keyId);
        entry.pool = "active"; // Same sequence; do not add a second slot.
        const promotedAt = Math.max(this.promotions.get(keyId) || 0, data.observed_at);
        this.promotions.set(keyId, promotedAt);
        this.sql.exec("INSERT OR REPLACE INTO key_promotion (key_id, promoted_at) VALUES (?, ?)", keyId, promotedAt);
        event = { type: EVENT_TYPE.PROMOTE_ACTIVE };
      }
    } else if (data.outcome === "RATE_LIMIT") {
      const ttlMs = typeof data.ttl_ms === "number" && Number.isFinite(data.ttl_ms) ? data.ttl_ms : 60_000;
      const cd = this._handleRateLimit(keyId, entry.pool, ttlMs, Date.now());
      return json({ ok: true, until_ms: cd.until_ms });
    } else if (data.outcome === "ERROR") {
      const rawTtl = typeof data.ttl_ms === "number" && Number.isFinite(data.ttl_ms)
        ? data.ttl_ms
        : 30_000 + Math.floor(Math.random() * 90_000);
      const ttlMs = clamp(rawTtl, MIN_RATE_LIMIT_TTL_MS, 300_000);
      const now = Date.now();
      // Keep the later deadline so a short error backoff never cuts short the
      // RPM minimum interval recorded when the key was leased.
      this._setEphemeralCooldown(keyId, now + ttlMs, now);
      return json({ ok: true });
    } else if (data.outcome === "QUOTA" || data.outcome === "INVALID") {
      // D1 accepts a retirement only when last_checked < observed_at. An
      // accepted promotion wrote last_checked = promoted_at, so a retirement
      // observed at or before that promotion is stale here as well.
      if ((this.promotions.get(keyId) || 0) >= data.observed_at) return json({ ok: true });
      if (this._applyOverrides([{ key_id: keyId, changed_at: data.observed_at }], true)) {
        const quota = data.outcome === "QUOTA";
        const fallback = quota ? "insufficient_quota" : "unknown_auth_error";
        const lastError = typeof data.error_code === "string" && data.error_code ? data.error_code : fallback;
        event = { type: quota ? EVENT_TYPE.MARK_QUOTA : EVENT_TYPE.MARK_INVALID, last_error: lastError };
        await this._wakeForRefill();
      }
    } else {
      return badRequest("Unknown outcome");
    }

    if (event) {
      try {
        await this.env.KEY_EVENTS.send({ ...event, key_id: keyId, observed_at: data.observed_at });
      } catch {
        // Retain the local override even if the dashboard's D1 state is stale.
        console.error("Could not publish key status change", this.shard);
      }
    }
    return json({ ok: true });
  }

  async fetch(req) {
    const { pathname } = new URL(req.url);
    const shard = (req.headers.get("x-shard") || "").toLowerCase();
    if (!isValidHex2(shard) || (this.shard && this.shard !== shard)) return badRequest("Invalid shard");
    if (!this.shard) {
      this._setShard(shard);
      this._setMeta("shard", shard);
    }

    if (req.method === "POST" && pathname === "/lease") {
      if (this.ring.length === 0) {
        try { await this._initialFillTimeboxed(); }
        catch { /* scheduled refill can recover */ }
      }
      const lease = this._lease(Date.now());
      if (lease) return json(lease);
      await this._wakeForRefill();
      return json({ reason: "pool_empty_or_unavailable" }, { status: 503 });
    }
    if (req.method === "POST" && pathname === "/report") return this._report(req);

    if (req.method === "POST" && pathname === "/admin/status") {
      const data = await req.json().catch(() => null);
      if (!Array.isArray(data?.rows) || typeof data.blocked !== "boolean") return badRequest("Invalid status update");
      const applied = this._applyOverrides(data.rows, data.blocked);
      if (applied) await this._wakeForRefill();
      return json({ ok: true, applied });
    }
    return json({ reason: "not_found" }, { status: 404 });
  }
}
