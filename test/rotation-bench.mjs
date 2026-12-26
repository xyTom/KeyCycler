import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createD1, harness } from "./fixture.mjs";

const revision = "a6d6acfa37196f4a38bdf5433466af73ad5765ac";
const original = process.env.BASE_REPO;
const originalFiles = new Map();
function readSource(path) {
  if (originalFiles.has(path)) return originalFiles.get(path);
  const text = original ? readFileSync(join(original, path), "utf8")
    : execFileSync("git", ["show", revision + ":" + path], { encoding: "utf8" });
  const digest = createHash("sha1").update("blob " + Buffer.byteLength(text) + "\0").update(text).digest("hex");
  if (baseBlobs[path]) assert.equal(digest, baseBlobs[path], "Source differs from pinned " + path);
  originalFiles.set(path, text);
  return text;
}
const baseBlobs = {
  "src/lib/shard.js": "169ff301861194686f4a49fd60cc22c789a87448",
  "src/handlers/fetch.js": "faedad26136ccac8821635f054ee3e3fb637c396",
  "src/lib/http.js": "d051d3ba4479d5ccba75c88ea17eedf5c650c2ef",
  "src/lib/crypto.js": "487823b904a556de3b72b8b0af7a7203ec2576a6",
  "src/constants.js": "461f9a8887d180a8b71ae1e8034d0ab6713bc707",
  "src/do/KeyShard.js": "976b562231433638953c09b823d4fbfb6bfef0db",
  "src/lib/durable.js": "454191b5ea2f2804656062da327b3183f1f24dd6",
  "src/handlers/proxy.js": "8fd48b882ad8508540c729924dbaf67945e1f8f5",
  "src/lib/batch.js": "d37bb6dadce1cd08aa5070fdeacaa7df8fee5490",
  "src/handlers/queue.js": "8692a9d91be7bf717e281c18b89d9e7a21681cf8",
  "src/worker.js": "5cad6e83da8eebcf39f7faf033f1d7805821410b",
  "src/lib/auth.js": "4b85565dfbdc969ff486414bb047a7660b3aea3f",
  "src/handlers/admin.js": "6bdf9947f0ac6dc55b773a8e95077419f59b4128",
  "src/lib/upstream.js": "accf5fdec3f2d6fd72685fe32636a6ecf5e34171",
  "src/lib/rate_limit.js": "217029f5e21d2c1d74aca7d297bbc7731507e930"
};

async function comparePool(n, before) {
  const d1 = createD1();
  d1.seed(n, { status: i => i % 2 ? "ACTIVE" : "UNKNOWN" });
  const h = await harness({ d1, readSource: before ? readSource : undefined,
    bindings: { INITIAL_FILL: String(n), MIN_POOL_SIZE: String(n), MAX_POOL_SIZE: String(n) } });
  const counts = new Map();
  let firstRound = 0, cold;
  for (let i = 0; i < 2 * n; i++) {
    h.clock.advance(21_000);
    const r = await h.doFetch("shard-00", "/lease");
    assert.equal(r.status, 200);
    const entry = await r.json();
    const keyId = entry.key_id;
    counts.set(keyId, (counts.get(keyId) || 0) + 1);
    if (i === 0) cold = { ...d1.stats };
    if (i === n - 1) firstRound = counts.size;
  }
  return {
    syntheticKeysInShard: n, leaseRequests: 2 * n, firstRoundDistinct: firstRound, distinct: counts.size,
    unused: n - counts.size, min: counts.size < n ? 0 : Math.min(...counts.values()), max: Math.max(...counts.values()),
    warmupQueries: cold.reads, warmupReturnedRows: cold.rows,
    steadyD1Queries: d1.stats.reads - cold.reads, steadyD1Mutations: d1.stats.mutations - cold.mutations,
  };
}
async function empty(before) {
  const h = await harness({ readSource: before ? readSource : undefined });
  for (let i = 0; i < 20; i++) {
    h.clock.advance(10);
    const r = await h.doFetch("shard-00", "/lease");
    assert.equal(r.status, 503);
  }
  return { requests: 20, sameShardD1Queries: h.d1.stats.reads };
}
const result = {
  revision, node: process.version,
  scope: "one Durable Object; SQLite and D1 binding simulations, no real credential or upstream",
  before: { mixed4: await comparePool(4, true), mixed1800: await comparePool(1800, true), empty: await empty(true) },
  after: { mixed4: await comparePool(4, false), mixed1800: await comparePool(1800, false), empty: await empty(false) }
};
assert.equal(result.before.mixed1800.unused, 900);
assert.equal(result.after.mixed1800.unused, 0);
assert.equal(result.after.mixed1800.max, 2);
assert.equal(result.after.mixed1800.min, 2);
assert.equal(result.after.empty.sameShardD1Queries, 1);
console.log(JSON.stringify(result, null, 2));
