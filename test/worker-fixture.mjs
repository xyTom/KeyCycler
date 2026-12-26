// Evaluate the actual ESM entry. The .txt module never touches the filesystem.
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm';
import { readFileSync } from 'node:fs';

export const candidate = readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');

export function seedRandom(seed = 20261225) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export function mockKV(entries = []) {
  const values = new Map(entries);
  const stats = { ops: 0, keysRead: 0, writes: 0 };
  return {
    values, stats,
    async get(arg) {
      ++stats.ops;
      const read = key => { ++stats.keysRead; return values.get(key) ?? null; };
      return Array.isArray(arg) ? new Map(arg.map(k => [k, read(k)])) : read(arg);
    },
    async put(key, value, options) {
      ++stats.writes;
      values.set(key, value);
      this.last = { key, value, options };
    }
  };
}

export async function runWorker(keys, {
  source = candidate, kv = mockKV(), pool, random = seedRandom(), now = () => Date.now(),
  respond = () => new Response(null, { status: 200 })
} = {}) {
  const calls = [], logs = [], pending = [];
  const record = (...args) => logs.push(args.join(' '));
  // No host fetch is exposed. Every outbound request terminates here.
  const context = createContext({
    Request, Response, Headers, AbortController, setTimeout, clearTimeout, URL, TextDecoder,
    Date: class extends Date { static now() { return now(); } },
    Math: Object.assign(Object.create(Math), { random }),
    console: { log: record, error: record, warn: record },
    fetch: async (url, init) => {
      const id = init.headers.get('authorization')?.replace(/^Bearer /, '');
      calls.push(id);
      return respond(id, url, init);
    }
  });
  const worker = new SourceTextModule(source, { context, identifier: 'src/worker.js' });
  await worker.link(specifier => {
    if (specifier !== './openai_keys.txt') throw Error('Unexpected import: ' + specifier);
    return new SyntheticModule(['default'], function () {
      this.setExport('default', keys.join('\n'));
    }, { context });
  });
  await worker.evaluate();
  const request = async (init = {}) => {
    const req = new Request('https://local.invalid/v1/chat/completions?fixture=1', init);
    const response = await worker.namespace.default.fetch(req, { COOL: kv, KEYCYCLER_POOL: pool }, {
      waitUntil(p) { pending.push(p); }
    });
    await Promise.all(pending.splice(0));
    return response;
  };
  return { kv, calls, request, logs };
}
