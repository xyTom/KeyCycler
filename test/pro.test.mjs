import assert from "node:assert/strict";
import { test } from "node:test";
import { createD1, durableStorage, epoch, harness, KEY_ID } from "./fixture.mjs";

const SHARD = "shard-00";
const pool = (n, bindings = {}) => ({ MAX_POOL_SIZE: String(n), INITIAL_FILL: String(n), ...bindings });
const lease = (h, shard = SHARD) => h.doFetch(shard, "/lease");
async function take(h, count) {
  const results = [];
  for (let i = 0; i < count; i++) {
    h.clock.advance(21_000);
    const resp = await lease(h);
    assert.equal(resp.status, 200);
    results.push(await resp.json());
  }
  return results;
}
const admin = (h, action, keyIds) => h.fetch("/admin/keys/" + action, {
  method: "POST",
  headers: { authorization: "Bearer fixture-admin", "content-type": "application/json" },
  body: JSON.stringify({ key_ids: keyIds }),
});

test("one stable round across ACTIVE and UNKNOWN, promotion does not move a member", async () => {
  const d1 = createD1();
  d1.seed(5, { status: (i) => i === 1 ? "ACTIVE" : "UNKNOWN" });
  const h = await harness({ d1, bindings: pool(5) });
  const first = await take(h, 2);
  await h.doFetch(SHARD, "/report", {
    key_id: first[1].key_id, outcome: "PROMOTE_OK", observed_at: first[1].leased_at,
  });
  assert.equal(h.events.length, 1);
  const rest = await take(h, 8);
  assert.deepEqual([...first, ...rest].map(v => v.key_id), Array.from({ length: 10 }, (_, i) => KEY_ID(1 + i % 5)));
  assert.equal(rest[4].pool, "active");
  await h.drain();
  assert.equal(d1.db.prepare("SELECT status FROM keys WHERE key_id=?").get(KEY_ID(2)).status, "ACTIVE");
});

test("deleting the cursor row, then reloading, resumes from the next sequence", async () => {
  const d1 = createD1();
  d1.seed(3, { status: () => "ACTIVE" });
  const h = await harness({ d1, bindings: pool(3) });
  assert.deepEqual((await take(h, 2)).map(r => r.key_id), [KEY_ID(1), KEY_ID(2)]);
  h.clock.advance();
  assert.equal((await admin(h, "disable", [KEY_ID(2)])).status, 200);
  await h.alarm(SHARD);
  h.drop(SHARD);
  assert.deepEqual((await take(h, 2)).map(r => r.key_id), [KEY_ID(3), KEY_ID(1)]);
});

test("stop inside a D1 page without skipping its unconsumed rows", async () => {
  const d1 = createD1();
  d1.seed(8, { status: i => i % 2 ? "ACTIVE" : "UNKNOWN" });
  const h = await harness({ d1, bindings: pool(6, { INITIAL_FILL: "1", REFILL_BATCH: "4", MIN_POOL_SIZE: "6" }) });
  assert.equal((await take(h, 1))[0].key_id, KEY_ID(1));
  await h.alarm(SHARD);
  assert.deepEqual(h.local(SHARD).storage.db.prepare("SELECT key_id FROM ring ORDER BY seq").all().map(r => r.key_id),
    Array.from({ length: 6 }, (_, i) => KEY_ID(i + 1)));
  const reads = d1.stats.reads;
  assert.equal((await take(h, 6)).at(-1).key_id, KEY_ID(1));
  await h.alarm(SHARD);
  assert.equal(d1.stats.reads, reads);
});

test("empty inventory has bounded D1 reads and durable backoff", async () => {
  const h = await harness({ bindings: pool(3) });
  for (let i = 0; i < 20; i++) assert.equal((await lease(h)).status, 503);
  assert.equal(h.d1.stats.reads, 1);
  h.drop(SHARD);
  assert.equal((await lease(h)).status, 503);
  assert.equal(h.d1.stats.reads, 1);
  h.d1.seed(1);
  h.clock.advance(300_001);
  assert.equal((await lease(h)).status, 200);
  assert.ok(h.d1.stats.reads > 1);
});

test("cold concurrent leases share one D1 fill, then observe minimum intervals", async () => {
  const d1 = createD1();
  d1.seed(4);
  const h = await harness({ d1, bindings: pool(4) });
  const reps = await Promise.all(Array.from({ length: 5 }, () => lease(h)));
  assert.equal(reps.filter(r => r.status === 200).length, 4);
  assert.equal(reps.filter(r => r.status === 503).length, 1);
  assert.equal(d1.stats.reads, 1);
  const items = await Promise.all(reps.filter(r => r.ok).map(r => r.json()));
  assert.equal(new Set(items.map(r => r.key_id)).size, 4);
});

test("stale D1 page cannot resurrect an admin-disabled member", async () => {
  const d1 = createD1();
  d1.seed(2);
  const h = await harness({ d1, bindings: pool(2) });
  let notify, release;
  const read = new Promise(r => { notify = r; });
  const hold = new Promise(r => { release = r; });
  d1.binding.beforeRead = async () => { notify(); await hold; };
  const attempt = lease(h);
  await read;
  h.clock.advance();
  assert.equal((await admin(h, "disable", [KEY_ID(1)])).status, 200);
  d1.binding.beforeRead = null;
  release();
  assert.equal((await attempt).status, 503);
  assert.equal((await take(h, 1))[0].key_id, KEY_ID(2));
});

test("1,800 resident simulated credentials: two full rounds, zero steady D1 access", async () => {
  const d1 = createD1();
  d1.seed(1800, { status: i => i % 2 ? "ACTIVE" : "UNKNOWN" });
  const h = await harness({ d1, bindings: pool(1800) });
  const first = (await take(h, 1))[0];
  const before = { ...d1.stats };
  const rest = await take(h, 3599);
  const all = [first, ...rest].map(r => r.key_id);
  assert.equal(new Set(all.slice(0, 1800)).size, 1800);
  assert.deepEqual(all.slice(0, 1800), all.slice(1800));
  assert.deepEqual(d1.stats, before);
});

test("legacy ring/cooldown survives upgrade; unexpired legacy exclusions remain excluded", async () => {
  const storage = durableStorage();
  storage.db.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO meta VALUES ('schema_version','1'),('cursor_active_seq','1'),('shard','00');
    CREATE TABLE ring(seq INTEGER PRIMARY KEY AUTOINCREMENT,key_id TEXT UNIQUE,key_plain TEXT,pool TEXT);
    CREATE TABLE cooldown(key_id TEXT PRIMARY KEY,until_ms INTEGER,streak INTEGER,last_429_at INTEGER)`);
  [[1, "active"], [2, "unknown"], [3, "unknown"]].forEach(([i, mode]) => {
    storage.db.prepare("INSERT INTO ring (key_id,key_plain,pool) VALUES (?,?,?)").run(KEY_ID(i), "fixture-api-key-" + i, mode);
  });
  storage.db.prepare("INSERT INTO cooldown VALUES (?,?,?,?)").run(KEY_ID(2), epoch + 120_000, 1, epoch);
  const h = await harness({ namespaces: new Map([[SHARD, storage]]) });
  assert.equal((await take(h, 1))[0].key_id, KEY_ID(3));
  h.clock.advance(120_001);
  assert.deepEqual((await take(h, 2)).map(r => r.key_id), [KEY_ID(1), KEY_ID(2)]);
  assert.equal(h.d1.stats.reads, 0);
});

test("late or duplicate reports cannot undo an admin decision", async () => {
  const d1 = createD1();
  d1.seed(1);
  const h = await harness({ d1, bindings: pool(1) });
  const token = (await take(h, 1))[0];
  const event = { type: "PROMOTE_ACTIVE", key_id: token.key_id, observed_at: token.leased_at };
  h.clock.advance();
  await admin(h, "disable", [token.key_id]);
  await h.replay([event, { type: "PROMOTE_ACTIVE", key_id: token.key_id }]);
  assert.equal(d1.db.prepare("SELECT status FROM keys").get().status, "INVALID");
  h.clock.advance();
  await admin(h, "enable", [token.key_id]);
  assert.equal((await take(h, 1))[0].key_id, token.key_id);
  await h.doFetch(SHARD, "/report", {
    key_id: token.key_id, observed_at: token.leased_at, outcome: "INVALID", error_code: "invalid_api_key",
  });
  await h.replay([{ type: "MARK_INVALID", key_id: token.key_id, observed_at: token.leased_at,
    last_error: "invalid_api_key" }]);
  assert.equal(d1.db.prepare("SELECT status FROM keys").get().status, "ACTIVE");
  assert.equal((await take(h, 1))[0].key_id, token.key_id);
});

test("queue outage leaves an explicit invalid key retired across shard restarts", async () => {
  const d1 = createD1();
  d1.seed(1, { status: () => "ACTIVE" });
  const h = await harness({ d1, bindings: pool(1) });
  const token = (await take(h, 1))[0];
  h.control.holdEvents = true;
  h.clock.advance();
  assert.equal((await h.doFetch(SHARD, "/report", {
    key_id: token.key_id, observed_at: token.leased_at, outcome: "INVALID", error_code: "invalid_api_key",
  })).status, 200);
  assert.equal(d1.db.prepare("SELECT status FROM keys").get().status, "ACTIVE");
  h.drop(SHARD);
  assert.equal((await lease(h)).status, 503);
  h.clock.advance();
  assert.equal((await admin(h, "enable", [token.key_id])).status, 200);
  assert.equal((await take(h, 1))[0].key_id, token.key_id);
});

test("admin reports incomplete shard synchronization and accepts only existing IDs", async () => {
  const d1 = createD1();
  d1.seed(1);
  const h = await harness({ d1 });
  h.control.deny = (name, url) => name === SHARD && new URL(url).pathname === "/admin/status";
  const r = await admin(h, "disable", [KEY_ID(1), KEY_ID(9)]);
  assert.equal(r.status, 503);
  assert.deepEqual(await r.json(), { updated: 1, status: "INVALID", pending_shards: ["00"] });
  assert.equal(d1.db.prepare("SELECT status FROM keys").get().status, "INVALID");
});

test("import normalizes duplicates and rejects malformed lines without saving them", async () => {
  const h = await harness();
  const r = await h.fetch("/admin/keys/import", {
    method: "POST", headers: { authorization: "Bearer fixture-admin" },
    body: "fixture-credential-A\n  fixture-credential-A   \n#Comment\nno\nfixture space B\nfixture-credential-C",
  });
  assert.deepEqual(await r.json(), { received: 5, inserted: 2, skipped: 1, rejected: 2 });
  assert.equal(h.d1.db.prepare("SELECT COUNT(*) n FROM keys").get().n, 2);
});

test("proxy preserves body, query and stream; bounded preflight uses three different shards", async () => {
  const d1 = createD1();
  d1.seed(1, { shard: "02", status: () => "ACTIVE" });
  const h = await harness({ d1, responder: async (url, init) => {
    assert.equal(new URL(url).pathname, "/v1/local-fixture/local-fixture/openai/chat/completions");
    assert.equal(new URL(url).search, "?fixture=1");
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers.get("authorization"), "Bearer fixture-only-02-1");
    assert.equal(await new Response(init.body).text(), "body fixture");
    return new Response("data: ok\n\n", { headers: { "content-type": "text/event-stream" } });
  }});
  const response = await h.fetch("/v1/chat/completions?fixture=1", { method: "POST", body: "body fixture" });
  assert.equal(await response.text(), "data: ok\n\n");
  assert.deepEqual(h.trace.filter(x => x.path === "/lease").map(x => x.name), ["shard-00", "shard-01", "shard-02"]);
});

test("429 puts only the rate-limited key on cooldown and fails over to a healthy key", async () => {
  const d1 = createD1();
  d1.seed(2, { status: () => "ACTIVE" });
  const h = await harness({ d1, bindings: pool(2), responder: async (_url, init) => {
    const auth = init.headers.get("authorization");
    assert.equal(await new Response(init.body).text(), "payload-1");
    if (auth === "Bearer fixture-only-00-1") {
      return new Response("rate limited", { status: 429, headers: { "x-ratelimit-reset-requests": "2m3s" } });
    }
    return Response.json({ ok: true, used: auth });
  }});

  const resp = await h.fetch("/v1/chat/completions", { method: "POST", body: "payload-1" });
  assert.equal(resp.status, 200);
  assert.deepEqual(await resp.json(), { ok: true, used: "Bearer fixture-only-00-2" });
  assert.equal(h.calls.length, 2);

  // Key 1 stays in persisted cooldown (~123s) while key 2 continues serving after minInterval.
  const cd = h.local(SHARD).storage.db.prepare("SELECT until_ms, streak FROM cooldown WHERE key_id=?").get(KEY_ID(1));
  assert.ok(cd.until_ms >= epoch + 123_000 && cd.until_ms <= epoch + 136_000);
  assert.equal(cd.streak, 1);

  h.clock.advance(25_000);
  const nextLease = await lease(h);
  assert.equal(nextLease.status, 200);
  assert.equal((await nextLease.json()).key_id, KEY_ID(2));
});

test("429 exponential backoff increases streak on repeated rate limits", async () => {
  const d1 = createD1();
  d1.seed(1, { status: () => "ACTIVE" });
  const h = await harness({ d1, bindings: pool(1) });
  const k1 = (await take(h, 1))[0];
  const r1 = await (await h.doFetch(SHARD, "/report", {
    key_id: k1.key_id, outcome: "RATE_LIMIT", observed_at: k1.leased_at, ttl_ms: 60_000,
  })).json();
  assert.ok(r1.until_ms >= k1.leased_at + 60_000 && r1.until_ms <= k1.leased_at + 66_000);

  h.clock.advance(70_000);
  const k2 = (await take(h, 1))[0];
  const r2 = await (await h.doFetch(SHARD, "/report", {
    key_id: k2.key_id, outcome: "RATE_LIMIT", observed_at: k2.leased_at, ttl_ms: 60_000,
  })).json();
  // Streak 1 doubles 60s -> 120s (+ up to 10% jitter)
  assert.ok(r2.until_ms >= k2.leased_at + 120_000 && r2.until_ms <= k2.leased_at + 132_000);
});

test("Retry-After is clamped to 24h max (huge 10-year Retry-After does not lock key forever)", async () => {
  const d1 = createD1();
  d1.seed(1, { status: () => "ACTIVE" });
  const h = await harness({ d1, bindings: pool(1), responder: () => new Response(null, {
    status: 429, headers: { "retry-after": "315360000" },
  }) });
  const resp = await h.fetch();
  assert.equal(resp.status, 429);
  const cd = h.local(SHARD).storage.db.prepare("SELECT until_ms FROM cooldown WHERE key_id=?").get(KEY_ID(1));
  assert.equal(cd.until_ms, epoch + 86_400_000);
});

test("insufficient_quota on 429 or 403 retires the exhausted key and fails over to return 200", async () => {
  for (const status of [429, 403]) {
    const d1 = createD1();
    d1.seed(2, { status: () => "ACTIVE" });
    const h = await harness({ d1, bindings: pool(2), responder: (_url, init) => {
      if (init.headers.get("authorization") === "Bearer fixture-only-00-1") {
        return Response.json({ error: { code: "insufficient_quota" } }, { status });
      }
      return Response.json({ ok: true });
    }});
    const resp = await h.fetch();
    assert.equal(resp.status, 200);
    assert.equal(h.calls.length, 2);
    assert.equal(h.events[0]?.type, "MARK_QUOTA");
    await h.drain();
    assert.equal(d1.db.prepare("SELECT status FROM keys WHERE key_id=?").get(KEY_ID(1)).status, "QUOTA");
    assert.equal(d1.db.prepare("SELECT status FROM keys WHERE key_id=?").get(KEY_ID(2)).status, "ACTIVE");
  }
});

test("PR #2 rule: account_deactivated, invalid_api_key, and other 401/403 retire key as INVALID and fail over", async () => {
  for (const [status, code] of [[401, "invalid_api_key"], [401, "account_deactivated"], [403, "gateway_policy"]]) {
    const d1 = createD1();
    d1.seed(2, { status: () => "ACTIVE" });
    const h = await harness({ d1, bindings: pool(2), responder: (_url, init) => {
      if (init.headers.get("authorization") === "Bearer fixture-only-00-1") {
        return Response.json({ error: { code } }, { status });
      }
      return Response.json({ ok: true });
    }});
    const resp = await h.fetch();
    assert.equal(resp.status, 200);
    assert.equal(h.calls.length, 2);
    assert.equal(h.events[0]?.type, "MARK_INVALID");
    assert.equal(h.events[0]?.last_error, code);
    await h.drain();
    assert.equal(d1.db.prepare("SELECT status FROM keys WHERE key_id=?").get(KEY_ID(1)).status, "INVALID");
  }
});

test("transient 5xx and network errors fail over to another key; 400 returns immediately without retry", async () => {
  for (const err of [502, "network"]) {
    const d1 = createD1();
    d1.seed(2, { status: () => "ACTIVE" });
    const h = await harness({ d1, bindings: pool(2), responder: (_url, init) => {
      if (init.headers.get("authorization") === "Bearer fixture-only-00-1") {
        if (err === "network") throw Error("fixture only");
        return new Response("bad gateway", { status: 502 });
      }
      return Response.json({ ok: true });
    }});
    assert.equal((await h.fetch()).status, 200);
    assert.equal(h.calls.length, 2);
    assert.equal(h.events.length, 0);
  }

  const d1 = createD1();
  d1.seed(2, { status: () => "ACTIVE" });
  const h = await harness({ d1, bindings: pool(2), responder: () => new Response("bad req", { status: 400 }) });
  assert.equal((await h.fetch()).status, 400);
  assert.equal(h.calls.length, 1);
  assert.equal(h.events.length, 0);
});

test("oversized 401 error document is returned intact when no healthy keys remain and still retires key", async () => {
  const doc = JSON.stringify({ error: { code: "invalid_api_key", message: "x".repeat(20_000) } });
  const d1 = createD1();
  d1.seed(1, { status: () => "ACTIVE" });
  const h = await harness({ d1, bindings: pool(1), responder: () => new Response(doc, {
    status: 401, headers: { "content-type": "application/json" },
  }) });
  const resp = await h.fetch();
  assert.equal(resp.status, 401);
  assert.equal(await resp.text(), doc);
  assert.equal(h.events[0]?.type, "MARK_INVALID");
  assert.equal(h.events[0]?.last_error, "unknown_auth_error");
});

test("stale INVALID/QUOTA reports cannot block a key promoted by a newer lease", async () => {
  for (const outcome of ["INVALID", "QUOTA"]) {
    const d1 = createD1();
    d1.seed(1, { status: () => "UNKNOWN" });
    const h = await harness({ d1, bindings: pool(1) });
    const older = (await take(h, 1))[0];
    const newer = (await take(h, 1))[0];
    assert.equal(older.key_id, newer.key_id);
    assert.ok(newer.leased_at > older.leased_at);
    assert.equal((await h.doFetch(SHARD, "/report", {
      key_id: newer.key_id, outcome: "PROMOTE_OK", observed_at: newer.leased_at,
    })).status, 200);
    await h.drain();
    assert.equal(d1.db.prepare("SELECT status FROM keys").get().status, "ACTIVE");

    // The older lease fails later; D1 rejects it, and so must the shard.
    await h.doFetch(SHARD, "/report", {
      key_id: older.key_id, outcome, observed_at: older.leased_at, error_code: "invalid_api_key",
    });
    await h.drain();
    assert.equal(d1.db.prepare("SELECT status FROM keys").get().status, "ACTIVE");
    h.drop(SHARD); // The promotion timestamp is durable.
    assert.equal((await take(h, 1))[0].key_id, older.key_id);

    // A retirement observed after the promotion is still applied.
    const latest = (await take(h, 1))[0];
    await h.doFetch(SHARD, "/report", {
      key_id: latest.key_id, outcome, observed_at: latest.leased_at, error_code: "invalid_api_key",
    });
    await h.drain();
    assert.equal(d1.db.prepare("SELECT status FROM keys").get().status, outcome);
    h.clock.advance(21_000);
    assert.equal((await lease(h)).status, 503);
  }
});

test("delayed admin enable keeps an upstream cooldown established after its changed_at", async () => {
  const d1 = createD1();
  d1.seed(1, { status: () => "ACTIVE" });
  const h = await harness({ d1, bindings: pool(1) });
  const token = (await take(h, 1))[0];
  h.clock.advance(1_000);
  // D1 commits the enable, but the shard synchronization is delayed.
  h.control.deny = (name, url) => name === SHARD && new URL(url).pathname === "/admin/status";
  assert.equal((await admin(h, "enable", [token.key_id])).status, 503);
  h.control.deny = null;
  const changedAt = d1.db.prepare("SELECT last_checked FROM keys").get().last_checked;

  // A 429 lands after D1 committed the enable but before the shard sync arrives.
  h.clock.advance(1_000);
  await h.doFetch(SHARD, "/report", {
    key_id: token.key_id, outcome: "RATE_LIMIT", observed_at: token.leased_at, ttl_ms: 120_000,
  });
  const before = h.local(SHARD).storage.db.prepare("SELECT until_ms FROM cooldown WHERE key_id=?").get(token.key_id);
  assert.ok(before.until_ms > h.clock.now + 100_000);

  assert.equal((await h.doFetch(SHARD, "/admin/status", {
    rows: [{ key_id: token.key_id, changed_at: changedAt }], blocked: false,
  })).status, 200);
  const after = h.local(SHARD).storage.db.prepare("SELECT until_ms FROM cooldown WHERE key_id=?").get(token.key_id);
  assert.equal(after?.until_ms, before.until_ms);
  h.clock.advance(21_000);
  assert.equal((await lease(h)).status, 503);
  h.clock.advance(120_000);
  assert.equal((await lease(h)).status, 200);

  // An enable newer than the cooldown still clears it.
  const d2 = createD1();
  d2.seed(1, { status: () => "ACTIVE" });
  const h2 = await harness({ d1: d2, bindings: pool(1) });
  const t2 = (await take(h2, 1))[0];
  await h2.doFetch(SHARD, "/report", {
    key_id: t2.key_id, outcome: "RATE_LIMIT", observed_at: t2.leased_at, ttl_ms: 120_000,
  });
  h2.clock.advance(1_000);
  assert.equal((await admin(h2, "enable", [t2.key_id])).status, 200);
  h2.clock.advance(21_000);
  assert.equal((await lease(h2)).status, 200);
});

test("error backoff never shortens the configured RPM minimum interval", async () => {
  const d1 = createD1();
  d1.seed(1, { status: () => "ACTIVE" });
  const h = await harness({ d1, bindings: pool(1, { DEFAULT_RPM: "1" }) });
  const first = await lease(h);
  assert.equal(first.status, 200);
  const token = await first.json();
  await h.doFetch(SHARD, "/report", {
    key_id: token.key_id, outcome: "ERROR", observed_at: token.leased_at, ttl_ms: 30_000,
  });
  h.clock.advance(31_000);
  assert.equal((await lease(h)).status, 503); // 60s RPM interval still in force
  h.clock.advance(30_000);
  assert.equal((await lease(h)).status, 200);
});

test("5xx failover cancels the replaced upstream error body and returns the latest one", async () => {
  const d1 = createD1();
  d1.seed(3, { status: () => "ACTIVE" });
  const cancelled = [];
  const errorResponse = (label, status) => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(label)); },
    cancel() { cancelled.push(label); },
  }), { status });
  let n = 0;
  const h = await harness({ d1, bindings: pool(3), responder: () => {
    n++;
    return n < 3 ? errorResponse("err" + n, 502) : new Response("err3", { status: 503 });
  }});
  const resp = await h.fetch();
  assert.equal(h.calls.length, 3);
  assert.equal(resp.status, 503);
  assert.deepEqual(cancelled.sort(), ["err1", "err2"]);
  assert.equal(await resp.text(), "err3");

  const d2 = createD1();
  d2.seed(2, { status: () => "ACTIVE" });
  const cancelled2 = [];
  const h2 = await harness({ d1: d2, bindings: pool(2), responder: (_url, init) => {
    if (init.headers.get("authorization") === "Bearer fixture-only-00-1") {
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode("bad")); },
        cancel() { cancelled2.push("bad"); },
      }), { status: 502 });
    }
    return Response.json({ ok: true });
  }});
  const ok = await h2.fetch();
  assert.equal(ok.status, 200);
  assert.deepEqual(cancelled2, ["bad"]);
});

test("stalled JSON error body inspection times out and falls back to status handling", async () => {
  const d1 = createD1();
  d1.seed(2, { status: () => "ACTIVE" });
  let cloneCancelled = false;
  const h = await harness({ d1, bindings: pool(2), responder: (_url, init) => {
    if (init.headers.get("authorization") === "Bearer fixture-only-00-1") {
      const stream = new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"error":{"code":"insufficient')); },
        cancel() { cloneCancelled = true; },
      });
      return new Response(stream, { status: 429, headers: { "content-type": "application/json" } });
    }
    return Response.json({ ok: true });
  }});
  const started = Date.now();
  const resp = await h.fetch();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 10_000, "inspection should be bounded, took " + elapsed);
  assert.equal(resp.status, 200);
  assert.equal(h.calls.length, 2);
  assert.equal(cloneCancelled, true);
  // Fallback classification treats the 429 as a rate limit, not quota.
  assert.equal(h.events.length, 0);
  const cd = h.local(SHARD).storage.db.prepare("SELECT until_ms FROM cooldown WHERE key_id=?").get(KEY_ID(1));
  assert.ok(cd && cd.until_ms > epoch);
});
