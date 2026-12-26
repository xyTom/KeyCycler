import { PROXY_QUOTA_GATE } from "../constants.js";

function namedStub(ns, name) {
  if (typeof ns.getByName === "function") return ns.getByName(name);
  const id = ns.idFromName(name);
  return ns.get(id);
}

export async function durableLease(env, shardHex) {
  const stub = namedStub(env.KEY_SHARD, `shard-${shardHex}`);
  const resp = await stub.fetch("https://do/lease", {
    method: "POST",
    headers: { "x-shard": shardHex },
  });
  if (!resp.ok) {
    let reason = "unknown";
    try {
      const data = await resp.json();
      reason = data?.reason || reason;
    } catch {
      // ignore
    }
    const e = new Error(`lease_failed:${resp.status}:${reason}`);
    e.status = resp.status;
    e.reason = reason;
    throw e;
  }
  return resp.json();
}

export async function durableReport(env, shardHex, payload) {
  const stub = namedStub(env.KEY_SHARD, `shard-${shardHex}`);
  return stub.fetch("https://do/report", {
    method: "POST",
    headers: { "content-type": "application/json", "x-shard": shardHex },
    body: JSON.stringify(payload),
  });
}

export async function durableAdminStatus(env, shardHex, rows, blocked) {
  const stub = namedStub(env.KEY_SHARD, `shard-${shardHex}`);
  const resp = await stub.fetch("https://do/admin/status", {
    method: "POST",
    headers: { "content-type": "application/json", "x-shard": shardHex },
    body: JSON.stringify({ rows, blocked }),
  });
  if (!resp.ok) throw Error("shard_admin_update_failed");
  return resp.json();
}


async function quotaRequest(env, method, untilMs) {
  const resp = await namedStub(env.KEY_SHARD, PROXY_QUOTA_GATE).fetch("https://do/quota/pause", {
    method,
    ...(method === "POST" ? {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ until_ms: untilMs }),
    } : {}),
  });
  if (!resp.ok) throw Error("quota_guard_unavailable");
  const data = await resp.json();
  if (!Number.isSafeInteger(data?.until_ms) || data.until_ms < 0) throw Error("invalid_quota_guard_response");
  return data.until_ms;
}

export function readQuotaPause(env) {
  return quotaRequest(env, "GET");
}

export function extendQuotaPause(env, untilMs) {
  return quotaRequest(env, "POST", untilMs);
}
