import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mockKV, runWorker, seedRandom } from './worker-fixture.mjs';

const fixed = () => 0.999999;
const labels = n => Array.from({ length: n }, (_, i) => 'mock-' + i);
const start = Date.parse('2026-01-01T00:00:00Z');

test('skip two inactive slots without weighting their successor', async () => {
  const kv = mockKV([['B', 'inactive'], ['C', 'inactive']]);
  const h = await runWorker([...'ABCDE'], { kv, random: fixed });
  for (let i = 0; i < 6; i++) assert.equal((await h.request()).status, 200);
  assert.deepEqual(h.calls, [...'ADEADE']);
});

test('normalizes blank lines, whitespace, CRLF and duplicate rows', async () => {
  const h = await runWorker(['', ' A\r', '  A ', 'B', ' C', '\r'], { random: fixed });
  for (let i = 0; i < 6; ++i) await h.request();
  assert.deepEqual(h.calls, [...'ABCABC']);
  assert.equal(h.logs.length, 0);
});

test('empty input or unavailable KV never calls the upstream', async () => {
  const empty = await runWorker(['', ' ']);
  assert.equal((await empty.request()).status, 503);
  assert.equal(empty.kv.stats.ops, 0);
  for (const val of [() => { throw Error('KV failure'); }, () => new Map()]) {
    const h = await runWorker(['sample'], { kv: { get: val } });
    assert.equal((await h.request()).status, 503);
    assert.equal(h.calls.length, 0);
  }
});

test('one bounded scan; unavailable slots do not reset the cursor', async () => {
  const ids = labels(17);
  const kv = mockKV(ids.slice(0, 16).map(k => [k, 'inactive']));
  const h = await runWorker(ids, { kv, random: fixed });
  assert.equal((await h.request()).status, 503);
  assert.equal(h.calls.length, 0);
  assert.equal(kv.stats.keysRead, 16); // at most 15 slots + one shared gate
  assert.equal((await h.request()).status, 200);
  assert.deepEqual(h.calls, [ids[16]]);
  kv.values.clear();
  await h.request();
  assert.equal(h.calls.at(-1), ids[0]);
});

for (const size of [1000, 1800]) {
  test(size + ' healthy: no repeats within either round of 50-way requests', async () => {
    const h = await runWorker(labels(size), { random: seedRandom(7) });
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < size; i += 50) {
        const responses = await Promise.all(Array.from({ length: 50 }, () => h.request()));
        assert.ok(responses.every(r => r.status === 200));
      }
      assert.equal(new Set(h.calls.slice(round * size)).size, size);
    }
    assert.equal(h.kv.stats.writes, 0);
    assert.equal(h.kv.stats.ops, 2 * size);
  });
}

test('interleaved reads never consume a slot twice inside a request', async () => {
  const kv = mockKV([['A', 'inactive']]);
  const get = kv.get.bind(kv);
  let resolve, signal;
  const hold = new Promise(r => { resolve = r; });
  const started = new Promise(r => { signal = r; });
  kv.get = async arg => {
    if (Array.isArray(arg) && arg.includes('A')) { signal(); await hold; }
    return get(arg);
  };
  const h = await runWorker(['A', 'B'], { kv, random: fixed });
  const first = h.request();
  await started;
  assert.equal((await h.request()).status, 200);
  resolve();
  assert.equal((await first).status, 200);
  assert.deepEqual(h.calls, ['B', 'B']);
  assert.equal(kv.stats.keysRead, 5);
});

test('property check: every static eligible set up to eight slots', async () => {
  for (let n = 1; n <= 8; n++) {
    const keys = labels(n);
    for (let mask = 0; mask < 2 ** n; mask++) {
      const off = keys.filter((_, i) => mask & (1 << i));
      const active = keys.filter(k => !off.includes(k));
      const kv = mockKV(off.map(k => [k, 'inactive']));
      const h = await runWorker(keys, { kv, random: seedRandom(mask + 1) });
      if (active.length === 0) {
        assert.equal((await h.request()).status, 503);
        assert.equal(h.calls.length, 0);
        assert.equal(kv.stats.keysRead, n + 1);
        continue;
      }
      for (let i = 0; i < active.length * 2; i++) await h.request();
      const first = h.calls.slice(0, active.length);
      assert.deepEqual([...first].sort(), active);
      assert.deepEqual(h.calls.slice(active.length), first);
    }
  }
});

test('POST, query, headers, stream and body reach the proper ends without key logs', async () => {
  let captured;
  const h = await runWorker(['mock-only'], {
    respond: async (id, url, init) => {
      captured = { id, url, init, body: await new Response(init.body).text() };
      return new Response('data: ok\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    }
  });
  const r = await h.request({ method: 'POST', body: '{"fixture":true}', headers: {
    authorization: 'Bearer client-only', 'cf-ray': 'private', 'x-forwarded-for': 'private'
  } });
  assert.equal(captured.id, 'mock-only');
  assert.equal(captured.body, '{"fixture":true}');
  assert.equal(captured.url.hostname, 'gateway.ai.cloudflare.com');
  assert.ok(captured.url.pathname.endsWith('/openai/v1/chat/completions'));
  assert.equal(captured.url.search, '?fixture=1');
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.headers.get('cf-ray'), null);
  assert.equal(captured.init.headers.get('x-forwarded-for'), null);
  assert.equal(r.headers.get('content-type'), 'text/event-stream');
  assert.equal(await r.text(), 'data: ok\n\n');
  assert.equal(h.logs.length, 0);
});

for (const [name, headers, seconds] of [
  ['unknown scope', { 'Retry-After': '95' }, 95],
  ['shared scope', { 'Retry-After': '180', 'X-RateLimit-Scope': 'shared' }, 180],
  ['HTTP-date', { 'Retry-After': new Date(start + 123000).toUTCString() }, 123],
  ['reset durations', { 'x-ratelimit-reset-requests': '1m20s', 'x-ratelimit-reset-tokens': '2m3s5ms' }, 124],
  ['short delay respects KV minimum', { 'Retry-After': '3' }, 60],
  ['no header', {}, 60],
  ['long delay not shortened to one day', { 'Retry-After': '172800' }, 172800]
]) {
  test('429 ' + name + ': no retry, no other credentials while paused', async () => {
    const kv = mockKV();
    let time = start;
    const now = () => time;
    const h = await runWorker(['mock-1', 'mock-2'], { kv, now,
      respond: () => new Response('limited', { status: 429, headers })
    });
    const first = await h.request();
    assert.equal(first.status, 429);
    assert.equal(await first.text(), 'limited');
    assert.equal(first.headers.get('retry-after'), headers['Retry-After'] ?? null);
    assert.equal(h.calls.length, 1);
    assert.equal(kv.last.options.expirationTtl, seconds);
    assert.equal(kv.stats.writes, 1);
    assert.ok(!kv.last.key.includes('mock'));
    assert.equal((await h.request()).status, 429);
    assert.equal(h.calls.length, 1);
    const another = await runWorker(['mock-2', 'mock-1'], { kv, now });
    time += seconds * 1000 - 1;
    const guarded = await another.request();
    assert.equal(guarded.status, 429);
    assert.equal(guarded.headers.get('retry-after'), '1');
    assert.equal(another.calls.length, 0);
    time++;
    kv.values.clear(); // simulate KV expiry
    assert.equal((await another.request()).status, 200);
  });
}

test('429 is preserved even if persistence fails; same isolate remains paused', async () => {
  const kv = mockKV();
  kv.put = async () => { throw Error('unavailable'); };
  const h = await runWorker(['mock-1', 'mock-2'], { kv, now: () => start,
    respond: () => new Response('quota', { status: 429 })
  });
  assert.equal(await (await h.request()).text(), 'quota');
  assert.equal((await h.request()).status, 429);
  assert.equal(h.calls.length, 1);
  assert.ok(h.logs.every(line => !line.includes('mock-')));
});

test('a pause learned while another request reads KV prevents a new upstream call', async () => {
  const kv = mockKV();
  let release, mark;
  const hold = new Promise(r => { release = r; });
  const read = new Promise(r => { mark = r; });
  const get = kv.get.bind(kv);
  let first = true;
  kv.get = async arg => {
    const data = await get(arg);
    if (first) { first = false; mark(); await hold; }
    return data;
  };
  const h = await runWorker(['mock-1', 'mock-2'], { kv, now: () => start,
    respond: () => new Response('quota', { status: 429 })
  });
  const initial = h.request();
  await read;
  assert.equal((await h.request()).status, 429);
  release();
  assert.equal((await initial).status, 429);
  assert.equal(h.calls.length, 1);
});

test('401 / 403 and server errors are not treated as quota signals or replayed', async () => {
  for (const status of [400, 401, 403, 502]) {
    const h = await runWorker(['mock-1', 'mock-2'], {
      respond: () => new Response('preserved', { status })
    });
    const r = await h.request();
    assert.equal(r.status, status);
    assert.equal(await r.text(), 'preserved');
    assert.equal(h.calls.length, 1);
    assert.equal(h.kv.stats.writes, 0);
  }
});

test('opt-in static-only: one KV item per healthy request, still checks the common pause', async () => {
  const kv = mockKV();
  const options = { kv, pool: 'static-only', now: () => start };
  const h = await runWorker(labels(10), options);
  for (let i = 0; i < 20; ++i) assert.equal((await h.request()).status, 200);
  assert.equal(kv.stats.ops, 20);
  assert.equal(kv.stats.keysRead, 20);
  assert.equal(kv.stats.writes, 0);
  const limited = await runWorker(labels(10), { ...options, respond: () =>
    new Response('limited', { status: 429, headers: { 'Retry-After': '120' } }) });
  assert.equal((await limited.request()).status, 429);
  assert.equal(limited.calls.length, 1);
  assert.equal((await h.request()).status, 429);
  assert.equal(h.calls.length, 20);
  const compat = await runWorker(labels(10), { kv, now: () => start });
  assert.equal((await compat.request()).status, 429);
  assert.equal(compat.calls.length, 0);
});

test('misspelled mode stays compatible; corrupt gate blocks both modes', async () => {
  const kv = mockKV([['A', 'inactive']]);
  const compat = await runWorker(['A'], { kv, pool: 'statc-only' });
  assert.equal((await compat.request()).status, 503);
  assert.equal(compat.calls.length, 0);
  kv.values.set('__keycycler__:pause-until:v1', 'not-an-epoch');
  for (const pool of [undefined, 'static-only']) {
    const h = await runWorker(['B'], { kv, pool });
    assert.equal((await h.request()).status, 503);
    assert.equal(h.calls.length, 0);
  }
});

test('shorter late 429 cannot move an in-memory deadline backwards', async () => {
  const kv = mockKV();
  let release, mark;
  const hold = new Promise(r => { release = r; });
  const started = new Promise(r => { mark = r; });
  const h = await runWorker(['A','B'], { kv, random: fixed, now: () => start,
    respond: async id => {
      if (id === 'A') { mark(); await hold; }
      return new Response(null, { status: 429, headers: { 'Retry-After': id === 'A' ? '60' : '300' } });
    }
  });
  const short = h.request();
  await started;
  assert.equal((await h.request()).status, 429);
  release();
  assert.equal((await short).status, 429);
  assert.equal((await h.request()).headers.get('retry-after'), '300');
  assert.equal(kv.stats.writes, 1);
  assert.equal(kv.last.options.expirationTtl, 300);
});

test('network errors preserve the one-attempt boundary', async () => {
  const h = await runWorker(['A','B'], { respond: () => { throw Error('simulated'); } });
  const r = await h.request();
  assert.equal(r.status, 500);
  assert.equal(h.calls.length, 1);
  assert.equal(h.kv.stats.writes, 0);
});
