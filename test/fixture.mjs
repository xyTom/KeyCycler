import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

const rootHere = fileURLToPath(new URL("../", import.meta.url));
export const epoch = 1_798_160_000_000;
export const KEY_ID = (i, shard = "00") => shard + i.toString(16).padStart(62, "0");
export const mockCredential = (i, shard = "00") => "fixture-only-" + shard + "-" + i;

const toPlain = row => ({ ...row });
export function durableStorage() {
  const db = new DatabaseSync(":memory:");
  let alarm = null;
  return {
    db,
    sql: {
      exec(sql, ...args) {
        const rows = db.prepare(sql).all(...args).map(toPlain);
        const changes = db.prepare("SELECT changes() n").get().n;
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length !== 1) throw Error("Expected one row");
            return rows[0];
          },
          rowsWritten: changes,
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    transactionSync(fn) {
      db.exec("BEGIN");
      try {
        const v = fn();
        db.exec("COMMIT");
        return v;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    async getAlarm() { return alarm; },
    async setAlarm(at) { alarm = at; },
    clearAlarm() { alarm = null; },
  };
}

export function createD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(rootHere, "migrations/0001_init.sql"), "utf8"));
  const stats = { reads: 0, rows: 0, mutations: 0, statements: 0, batches: 0 };
  const binding = {
    beforeRead: null,
    prepare(query) {
      function perform(args) {
        stats.statements++;
        const rows = db.prepare(query).all(...args).map(toPlain);
        if (/^\s*SELECT/i.test(query)) {
          stats.reads++;
          stats.rows += rows.length;
        } else {
          stats.mutations += db.prepare("SELECT changes() n").get().n;
        }
        return { results: rows, meta: { changes: db.prepare("SELECT changes() n").get().n } };
      }
      const bound = (args = []) => ({
        run: () => perform(args),
        async all() {
          const result = perform(args);
          if (/^\s*SELECT/i.test(query)) await binding.beforeRead?.(result.results);
          return result;
        },
      });
      return { ...bound(), bind: (...args) => bound(args) };
    },
    async batch(list) {
      stats.batches++;
      db.exec("BEGIN");
      try {
        const result = list.map(s => s.run());
        db.exec("COMMIT");
        return result;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
  const insert = db.prepare("INSERT INTO keys (key_id,key_plain,status,last_checked) VALUES (?,?,?,?)");
  return {
    db, stats, binding,
    seed(n, { offset = 1, shard = "00", status = () => "UNKNOWN" } = {}) {
      db.exec("BEGIN");
      for (let i = offset; i < n + offset; i++) insert.run(KEY_ID(i, shard), mockCredential(i, shard), status(i), epoch - 1000);
      db.exec("COMMIT");
    },
  };
}

export async function harness({
  base = rootHere, readSource, d1 = createD1(), namespaces = new Map(), bindings = {},
  responder = () => new Response("ok"), seedBytes = [0, 1], start = epoch,
} = {}) {
  const clock = { now: start, advance(ms = 1) { this.now += ms; } };
  const calls = [], pending = [], events = [], logs = [];
  const ctx = createContext({
    Date: class extends Date { static now() { return clock.now; } },
    URL, Headers, Request, Response, Uint8Array, TextEncoder, TextDecoder, AbortController,
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout,
    console: { error: (...xs) => logs.push(xs.join(" ")), log: (...xs) => logs.push(xs.join(" ")) },
    Math: Object.assign(Object.create(Math), { random: () => 0 }),
    crypto: {
      subtle: webcrypto.subtle,
      getRandomValues(array) { array.set(seedBytes.slice(0, array.length)); return array; },
    },
    fetch: async (url, init) => {
      calls.push({ url: String(url), id: init.headers.get("authorization"), init });
      return responder(url, init);
    },
  });
  const modules = new Map();
  const builtIn = new SyntheticModule(["DurableObject"], function () {
    this.setExport("DurableObject", class {
      constructor(ctx, env) { this.ctx = ctx; this.env = env; }
    });
  }, { context: ctx, identifier: "cloudflare:workers" });
  function load(path) {
    if (modules.has(path)) return modules.get(path);
    const m = new SourceTextModule(readSource ? readSource(path) : readFileSync(join(base, path), "utf8"), { context: ctx, identifier: path });
    modules.set(path, m);
    return m;
  }
  const worker = load("src/worker.js");
  await worker.link((name, parent) => {
    if (name === "cloudflare:workers") return builtIn;
    if (!name.startsWith("./") && !name.startsWith("../")) throw Error("Unexpected import " + name);
    return load(posix.normalize(posix.join(posix.dirname(parent.identifier), name)));
  });
  await worker.evaluate();

  const instances = new Map(), trace = [];
  const getByName = name => ({
    async fetch(input, init) {
      trace.push({ name, path: new URL(String(input)).pathname });
      if (control.deny?.(name, input)) throw Error("simulated DO transport failure");
      const { object, ready } = loadDo(name);
      await ready;
      return object.fetch(new Request(input, init));
    },
  });
  const control = { deny: null, holdEvents: false };
  const env = {
    DEFAULT_RPM: "3",
    AI_GATEWAY_ACCOUNT_ID: "local-fixture", AI_GATEWAY_NAME: "local-fixture",
    ADMIN_TOKEN: "fixture-admin", KEY_DB: d1.binding,
    KEY_SHARD: { getByName, idFromName: name => name, get: getByName },
    KEY_EVENTS: { send: async body => {
      if (control.holdEvents) throw Error("simulated queue outage");
      events.push(body);
    } },
    ...bindings,
  };
  function loadDo(name) {
    if (!instances.has(name)) {
      if (!namespaces.has(name)) namespaces.set(name, durableStorage());
      const storage = namespaces.get(name);
      let ready;
      const object = new worker.namespace.KeyShardV2({
        id: name, storage, blockConcurrencyWhile(cb) { ready = cb(); },
      }, env);
      instances.set(name, { object, ready, storage });
    }
    return instances.get(name);
  }

  async function publicFetch(path = "/v1/models", init = {}) {
    const res = await worker.namespace.default.fetch(new Request("https://fixture.invalid" + path, init), env, {
      waitUntil(p) { pending.push(p); },
    });
    for (const task of pending.splice(0)) await task;
    return res;
  }
  let queueIndex = 0;
  async function drain() {
    const batch = { messages: events.slice(queueIndex).map(body => ({ body })) };
    await worker.namespace.default.queue(batch, env);
    queueIndex = events.length;
  }
  return {
    env, clock, d1, calls, pending, events, namespaces, logs, trace, control,
    fetch: publicFetch, drain,
    replay: bodies => worker.namespace.default.queue({ messages: bodies.map(body => ({ body })) }, env),
    async doFetch(name, path, body) {
      return getByName(name).fetch("https://do" + path, {
        method: body === undefined && path === "/quota/pause" ? "GET" : "POST",
        headers: { "content-type": "application/json", "x-shard": name.startsWith("shard-") ? name.slice(6) : "" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    },
    drop(name) { instances.delete(name); },
    local: loadDo,
    async alarm(name) {
      const { ready, storage, object } = loadDo(name);
      await ready;
      storage.clearAlarm();
      await object.alarm();
    },
  };
}
