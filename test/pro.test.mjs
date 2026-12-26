import assert from "node:assert/strict";
import { test } from "node:test";
import { createD1, durableStorage, epoch, harness, KEY_ID } from "./fixture.mjs";

const GATE = "proxy-shared-quota-v1";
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
  assert.equal(h.calls.length, 1);
  assert.equal(h.events.length, 0);
});

test("single upstream 429 is returned, monotonic pause applies to every shard and survives restart", async () => {
  const d1 = createD1();
  d1.seed(3);
  d1.seed(2, { shard: "01" });
  const namespaces = new Map();
  const h = await harness({ d1, namespaces, responder: () => new Response("original", {
    status: 429, headers: { "retry-after": "95", "x-ratelimit-reset-requests": "2m3s25ms" },
  }) });
  const r = await h.fetch();
  assert.equal(r.status, 429);
  assert.equal(r.headers.get("retry-after"), "95");
  assert.equal(await r.text(), "original");
  assert.equal(h.calls.length, 1);
  assert.equal(h.events.length, 0);
  assert.equal((await h.fetch()).status, 429);
  assert.equal(h.calls.length, 1);
  const expected = epoch + 123_025;
  assert.deepEqual(await (await h.doFetch(GATE, "/quota/pause", { until_ms: epoch + 1000 })).json(),
    { until_ms: expected });
  h.drop(GATE);
  assert.deepEqual(await (await h.doFetch(GATE, "/quota/pause")).json(), { until_ms: expected });
  const other = await harness({ d1, namespaces, start: epoch + 123_024, seedBytes: [1, 1] });
  const blocked = await other.fetch();
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("retry-after"), "1");
  assert.equal(other.calls.length, 0);
  const next = await harness({ d1, namespaces, start: epoch + 123_025, seedBytes: [1, 1] });
  assert.equal((await next.fetch()).status, 200);
  assert.equal(next.calls.length, 1);
});

test("gate-read failure is fail-closed and never calls the upstream", async () => {
  const d1 = createD1();
  d1.seed(1);
  const h = await harness({ d1 });
  h.control.deny = name => name === GATE;
  assert.equal((await h.fetch()).status, 503);
  assert.equal(h.calls.length, 0);
});

test("a quota-write failure still returns the upstream result and pauses the instance", async () => {
  const d1 = createD1();
  d1.seed(2);
  let checks = 0;
  const rejecting = await harness({ d1, responder: () => new Response("limited", { status: 429 }) });
  rejecting.control.deny = name => name === GATE && ++checks > 1;
  assert.equal(await (await rejecting.fetch()).text(), "limited");
  assert.equal((await rejecting.fetch()).status, 429);
  assert.equal(rejecting.calls.length, 1);
  assert.ok(rejecting.logs.some(line => line.includes("local guard")));
});

test("ordinary 403 does not retire the key; only explicit invalid credential does", async () => {
  for (const [code, type] of [["gateway_policy", null], ["invalid_api_key", "MARK_INVALID"]]) {
    const d1 = createD1();
    d1.seed(2);
    const h = await harness({ d1, responder: () => Response.json({ error: { code } }, { status: 403 }) });
    const r = await h.fetch();
    assert.equal(r.status, 403);
    assert.deepEqual(await r.json(), { error: { code } });
    assert.equal(h.calls.length, 1);
    assert.equal(h.events[0]?.type ?? null, type);
  }
});

test("quota exhaustion stops the shared pool even if surfaced as 403", async () => {
  const h = await harness({ responder: () => Response.json({ error: { code: "insufficient_quota" } }, { status: 403 }) });
  h.d1.seed(2);
  assert.equal((await h.fetch()).status, 403);
  assert.equal((await h.fetch()).status, 429);
  assert.equal(h.calls.length, 1);
  assert.equal(h.events.length, 0);
});

test("5xx, client errors and network errors are not replayed or treated as success", async () => {
  for (const status of [400, 502, "network"]) {
    const h = await harness({ responder: () => {
      if (status === "network") throw Error("fixture only");
      return new Response("upstream error", { status });
    } });
    h.d1.seed(1);
    assert.equal((await h.fetch()).status, status === "network" ? 502 : status);
    assert.equal(h.calls.length, 1);
    assert.equal(h.events.length, 0);
    assert.equal(h.d1.stats.mutations, 0);
  }
});

test("HTTP-date Retry-After is not shortened, including waits beyond a day", async () => {
  const expected = epoch + 200_000_000;
  const date = new Date(expected).toUTCString();
  const d1 = createD1(); d1.seed(1);
  const h = await harness({ d1, responder: () => new Response(null, { status: 429, headers: { "retry-after": date } }) });
  assert.equal((await h.fetch()).headers.get("retry-after"), date);
  assert.deepEqual(await (await h.doFetch(GATE, "/quota/pause")).json(), { until_ms: expected });
  assert.equal(h.calls.length, 1);
});

test("oversized error documents are returned intact and do not drive state changes", async () => {
  const doc = JSON.stringify({ error: { code: "invalid_api_key", message: "x".repeat(20_000) } });
  const d1 = createD1(); d1.seed(1);
  const h = await harness({ d1, responder: () => new Response(doc, {
    status: 401, headers: { "content-type": "application/json" },
  }) });
  assert.equal(await (await h.fetch()).text(), doc);
  assert.equal(h.events.length, 0);
  assert.equal(h.calls.length, 1);
});
