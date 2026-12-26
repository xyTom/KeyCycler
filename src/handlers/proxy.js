import { json } from "../lib/http.js";
import { nextShardHex } from "../lib/shard.js";
import { computeRateLimitTtlMs } from "../lib/rate_limit.js";
import { durableLease, durableReport } from "../lib/durable.js";
import { callUpstream, readUpstreamErrorCode } from "../lib/upstream.js";

const MAX_ATTEMPTS = 3;
const MAX_SHARD_PROBES = 3;

async function acquireLease(env, fallbackShard) {
  const tried = new Set();
  for (let i = 0; i < MAX_SHARD_PROBES; i++) {
    let shard;
    do { shard = nextShardHex(); } while (tried.has(shard));
    tried.add(shard);
    try {
      const lease = await durableLease(env, shard);
      return { lease, shard };
    } catch {
      // Warming, empty, or temporarily unavailable.
    }
  }
  if (fallbackShard && !tried.has(fallbackShard)) {
    try {
      const lease = await durableLease(env, fallbackShard);
      return { lease, shard: fallbackShard };
    } catch {
      // Fallback shard also unavailable.
    }
  }
  return null;
}

export async function handleProxyRequest(req, env, ctx) {
  const hasBody = req.body && req.method !== "GET" && req.method !== "HEAD";
  const requestBody = hasBody ? await req.arrayBuffer() : null;

  let lastResponse = null;
  let lastShard = null;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const acquired = await acquireLease(env, lastShard);
    if (!acquired) break;

    const { lease, shard } = acquired;
    lastShard = shard;

    const upstream = await callUpstream(req, env, lease.key_plain, requestBody);
    // Only the latest error response can be returned; release the previous
    // one's body so a streamed error does not hold its connection open.
    if (lastResponse && lastResponse !== upstream) void lastResponse.body?.cancel?.().catch(() => {});
    lastResponse = upstream;

    if (upstream.status === 429) {
      const code = await readUpstreamErrorCode(upstream);
      if (code === "insufficient_quota") {
        await durableReport(env, shard, {
          key_id: lease.key_id,
          outcome: "QUOTA",
          observed_at: lease.leased_at,
          error_code: code,
        }).catch(() => {});
      } else {
        const ttlMs = computeRateLimitTtlMs(upstream.headers, Date.now());
        await durableReport(env, shard, {
          key_id: lease.key_id,
          outcome: "RATE_LIMIT",
          observed_at: lease.leased_at,
          ttl_ms: ttlMs,
        }).catch(() => {});
      }
      continue;
    }

    if (upstream.status === 401 || upstream.status === 403) {
      const code = await readUpstreamErrorCode(upstream);
      if (code === "insufficient_quota") {
        await durableReport(env, shard, {
          key_id: lease.key_id,
          outcome: "QUOTA",
          observed_at: lease.leased_at,
          error_code: code,
        }).catch(() => {});
      } else {
        await durableReport(env, shard, {
          key_id: lease.key_id,
          outcome: "INVALID",
          observed_at: lease.leased_at,
          error_code: code || "unknown_auth_error",
        }).catch(() => {});
      }
      continue;
    }

    if (upstream.status >= 500) {
      await durableReport(env, shard, {
        key_id: lease.key_id,
        outcome: "ERROR",
        observed_at: lease.leased_at,
      }).catch(() => {});
      continue;
    }

    if (upstream.ok && lease.pool === "unknown") {
      ctx.waitUntil(durableReport(env, shard, {
        key_id: lease.key_id,
        outcome: "PROMOTE_OK",
        observed_at: lease.leased_at,
      }).catch(() => {}));
    }

    if (lastResponse && lastResponse !== upstream) void lastResponse.body?.cancel?.().catch(() => {});
    return upstream;
  }

  if (lastResponse) return lastResponse;
  return json({ error: { message: "No available keys in the sampled shards" } }, { status: 503 });
}
