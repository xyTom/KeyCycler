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
