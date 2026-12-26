import { json } from "../lib/http.js";
import { nextShardHex } from "../lib/shard.js";
import { rateLimitDeadline, retryAfterSeconds } from "../lib/rate_limit.js";
import { durableLease, durableReport, readQuotaPause, extendQuotaPause } from "../lib/durable.js";
import { callUpstream, readUpstreamErrorCode } from "../lib/upstream.js";

const MAX_SHARD_PROBES = 3;
let localPauseUntil = 0;

function paused(untilMs) {
  return json({ error: { message: "Upstream rate limited" } }, {
    status: 429,
    headers: { "retry-after": retryAfterSeconds(untilMs), "cache-control": "no-store" },
  });
}

async function rememberPause(env, headers) {
  const until = rateLimitDeadline(headers, Date.now());
  localPauseUntil = Math.max(localPauseUntil, until);
  try {
    localPauseUntil = Math.max(localPauseUntil, await extendQuotaPause(env, localPauseUntil));
  } catch {
    console.error("Could not persist the shared upstream pause; local guard remains active");
  }
}

export async function handleProxyRequest(req, env, ctx) {
  if (localPauseUntil > Date.now()) return paused(localPauseUntil);

  // Probe only for availability before contacting the upstream. Do not ask the
  // same shard twice if another request advanced our cursor while we awaited I/O.
  const tried = new Set();
  let lease;
  let shard;
  for (let i = 0; i < MAX_SHARD_PROBES; i++) {
    do { shard = nextShardHex(); } while (tried.has(shard));
    tried.add(shard);
    try {
      lease = await durableLease(env, shard);
      break;
    } catch {
      // Warming, empty, or temporarily unavailable.
    }
  }
  if (!lease) return json({ error: { message: "No available keys in the sampled shards" } }, { status: 503 });

  // Check immediately before forwarding. A failed/invalid admission read is
  // not permission to send. Do not cache admission across requests.
  try {
    localPauseUntil = Math.max(localPauseUntil, await readQuotaPause(env));
  } catch {
    return json({ error: { message: "Upstream quota check unavailable" } }, { status: 503 });
  }
  if (localPauseUntil > Date.now()) return paused(localPauseUntil);

  const upstream = await callUpstream(req, env, lease.key_plain);
  if (upstream.status === 429) {
    await rememberPause(env, upstream.headers);
  } else if (upstream.status === 401 || upstream.status === 403) {
    const code = await readUpstreamErrorCode(upstream);
    if (code === "insufficient_quota") {
      await rememberPause(env, upstream.headers);
    } else if (code === "invalid_api_key") {
      ctx.waitUntil(durableReport(env, shard, {
        key_id: lease.key_id, outcome: "INVALID", observed_at: lease.leased_at, error_code: code,
      }).catch(() => {}));
    }
  } else if (upstream.ok && lease.pool === "unknown") {
    ctx.waitUntil(durableReport(env, shard, {
      key_id: lease.key_id, outcome: "PROMOTE_OK", observed_at: lease.leased_at,
    }).catch(() => {}));
  }
  // This request consumes its body once. A rejection or ambiguous upstream
  // failure never replays under another credential.
  return upstream;
}
