// This script runs the Worker and the original Cloudflare-locked runtime on
// loopback. Its outboundService intercepts every outbound Worker request.
import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const { Miniflare, Response } = require("miniflare");
const root = fileURLToPath(new URL("../", import.meta.url));
const modules = readdirSync(join(root, "src"), { recursive: true })
  .filter(p => typeof p === "string" && p.endsWith(".js"))
  .map(p => ({ type: "ESModule", path: "src/" + p, contents: readFileSync(join(root, "src", p), "utf8") }));
modules.sort((a, b) => Number(b.path === "src/worker.js") - Number(a.path === "src/worker.js"));
const sent = [];
let tripNext429 = false;
const limitedAuths = new Set();
const local = new Miniflare({
  host: "127.0.0.1", port: 0, compatibilityDate: "2025-07-05",
  modules,
  bindings: {
    DEFAULT_RPM: "60000", INITIAL_FILL: "3", MAX_POOL_SIZE: "10",
    AI_GATEWAY_ACCOUNT_ID: "local-fixture", AI_GATEWAY_NAME: "local-fixture", ADMIN_TOKEN: "local-admin",
  },
  d1Databases: ["KEY_DB"],
  durableObjects: { KEY_SHARD: { className: "KeyShardV2", useSQLite: true } },
  queueProducers: { KEY_EVENTS: "fixture-key-events" },
  queueConsumers: { "fixture-key-events": { maxBatchSize: 5, maxBatchTimeout: 1 } },
  outboundService: async request => {
    const auth = request.headers.get("authorization");
    sent.push({
      body: await request.text(),
      auth,
      path: new URL(request.url).pathname,
      query: new URL(request.url).search,
    });
    if (tripNext429) {
      tripNext429 = false;
      limitedAuths.add(auth);
    }
    if (limitedAuths.has(auth)) {
      return new Response("upstream fixture rate limit", {
        status: 429, headers: { "retry-after": "125" },
      });
    }
    return new Response("data: ok\n\n", { headers: { "content-type": "text/event-stream" } });
  },
});
const keyId = (n, shard) => shard + n.toString(16).padStart(62, "0");
const advance = () => new Promise(r => setTimeout(r, 3));
try {
  const d1 = await local.getD1Database("KEY_DB");
  const statements = readFileSync(join(root, "migrations", "0001_init.sql"), "utf8")
    .split(/\r?\n/).filter(l => !l.startsWith("--")).join("\n")
    .split(";").map(x => x.trim()).filter(Boolean);
  await d1.batch(statements.map(sql => d1.prepare(sql)));
  const insert = d1.prepare("INSERT INTO keys (key_id,key_plain,status,last_checked) VALUES (?, ?, ?, ?)");
  const rows = [];
  for (let i = 0; i < 256; i++) {
    const shard = i.toString(16).padStart(2, "0");
    for (let n = 1; n <= 3; n++) rows.push(insert.bind(
      keyId(n, shard), "fixture-only-" + shard + "-" + n, n === 1 ? "ACTIVE" : "UNKNOWN", Date.now() - 5000,
    ));
  }
  for (let i = 0; i < rows.length; i += 64) await d1.batch(rows.slice(i, i + 64));
  const keys = await local.getDurableObjectNamespace("KEY_SHARD");
  const shard = keys.get(keys.idFromName("shard-00"));
  const acquire = () => shard.fetch("https://do/lease", { method: "POST", headers: { "x-shard": "00" } });
  for (let turn = 0; turn < 6; turn++) {
    const r = await acquire();
    const item = await r.json();
    assert.equal(r.status, 200, JSON.stringify(item));
    assert.equal(item.key_id, keyId(turn % 3 + 1, "00"));
    await advance();
  }
  const send = () => local.dispatchFetch("https://fixture.invalid/v1/chat/completions?smoke=1", {
    method: "POST", body: "fixture-only", headers: { "content-type": "text/plain" },
  });
  for (let i = 0; i < 10; i++) {
    const success = await send();
    const body = await success.text();
    assert.equal(success.status, 200, body);
    assert.equal(success.headers.get("content-type"), "text/event-stream");
    assert.equal(body, "data: ok\n\n");
  }
  assert.ok(sent.every(x => x.body === "fixture-only" && x.auth?.startsWith("Bearer fixture-only-") &&
    x.path.endsWith("/openai/chat/completions") && x.query === "?smoke=1"));
  const admin = (action, id) => local.dispatchFetch("https://fixture.invalid/admin/keys/" + action, {
    method: "POST",
    headers: { authorization: "Bearer local-admin", "content-type": "application/json" },
    body: JSON.stringify({ key_ids: [id] }),
  });
  const disable = await admin("disable", keyId(2, "00"));
  assert.equal(disable.status, 200);
  assert.deepEqual(await disable.json(), { updated: 1, status: "INVALID" });
  for (let i = 0; i < 4; i++) {
    const res = await acquire();
    assert.equal(res.status, 200);
    assert.notEqual((await res.json()).key_id, keyId(2, "00"));
    await advance();
  }

  // Per-key 429 cooldown + automatic failover: 1st attempt hits 429, replays body with a 2nd healthy key and returns 200.
  const beforeFailover = sent.length;
  tripNext429 = true;
  const failoverResp = await send();
  assert.equal(failoverResp.status, 200);
  assert.equal(await failoverResp.text(), "data: ok\n\n");
  assert.equal(sent.length, beforeFailover + 2);
  assert.notEqual(sent[beforeFailover].auth, sent[beforeFailover + 1].auth);
  assert.equal(sent[beforeFailover + 1].body, "fixture-only");

  console.log("PASS: locked Miniflare " + require("miniflare/package.json").version +
    " real Worker / D1 / SQLite DO: mixed ring two passes; POST and streaming; admin disable; per-key 429 failover.");
} finally {
  await local.dispose();
}
