import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mockKV, runWorker, seedRandom } from './worker-fixture.mjs';

const fixed = () => 0.999999;
const labels = n => Array.from({ length: n }, (_, i) => 'mock-' + i);
const start = Date.parse('2026-01-01T00:00:00Z');

test('skip two inactive slots without weighting their successor', async () => {
  const kv = mockKV([['B', 'inactive'], ['C', 'inactive']]);
  const h = await runWorker([...'ABCDE'], { kv, random: fixed });
  for (let i = 0; i < 15; i++) assert.equal((await h.request()).status, 200);
  for (const id of ['A', 'D', 'E']) {
    assert.equal(h.calls.filter(c => c === id).length, 5);
  }
});

test('deduplicates keys and visits every healthy key once per round under concurrency', async () => {
  const keys = [...labels(100), 'mock-0', '  mock-1  ', ''];
  const h = await runWorker(keys, { random: seedRandom() });
  const batch = await Promise.all(Array.from({ length: 100 }, () => h.request()));
  assert.ok(batch.every(r => r.status === 200));
  assert.equal(new Set(h.calls).size, 100);
  assert.equal(h.calls.length, 100);
});

test('preserves POST body, query string, sets redirect manual, and never logs key prefixes', async () => {
  const seen = [];
  const h = await runWorker(['sk-secret-key-1234567890'], {
    respond: async (id, url, init) => {
      seen.push({ id, url: String(url), redirect: init.redirect, body: await new Response(init.body).text() });
      return new Response('ok', { status: 200 });
    }
  });
  const r = await h.request({ method: 'POST', body: 'hello-body' });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'ok');
  assert.equal(seen[0].redirect, 'manual');
  assert.equal(seen[0].body, 'hello-body');
  assert.ok(seen[0].url.includes('?fixture=1'));
  assert.ok(h.logs.every(line => !line.includes('sk-secret')));
});

test('429 puts only that key in KV cooldown (honoring compound Retry-After) and fails over to next healthy key', async () => {
  const kv = mockKV();
  const h = await runWorker(['A', 'B', 'C'], {
    kv, random: fixed, now: () => start,
    respond: async (id, _url, init) => {
      assert.equal(await new Response(init.body).text(), 'replay-me');
      if (id === 'A') {
        return new Response('limited', { status: 429, headers: { 'x-ratelimit-reset-requests': ' 2m3s ' } });
      }
      return new Response('ok:' + id, { status: 200 });
    }
  });
  const r = await h.request({ method: 'POST', body: 'replay-me' });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'ok:B');
  assert.deepEqual(h.calls, ['A', 'B']);
  assert.equal(kv.values.get('A'), 'cooling');
  assert.equal(kv.last.options.expirationTtl, 123);
  assert.equal(kv.values.has('B'), false);
});

test('Retry-After is clamped to [60s, 24h] (huge 10-year Retry-After capped at 86400s)', async () => {
  const kv = mockKV();
  const h = await runWorker(['A', 'B'], {
    kv, random: fixed, now: () => start,
    respond: id => id === 'A'
      ? new Response('limited', { status: 429, headers: { 'Retry-After': '315360000' } })
      : new Response('ok', { status: 200 })
  });
  assert.equal((await h.request()).status, 200);
  assert.equal(kv.last.key, 'A');
  assert.equal(kv.last.options.expirationTtl, 86_400);

  const kv2 = mockKV();
  const h2 = await runWorker(['A', 'B'], {
    kv: kv2, random: fixed, now: () => start,
    respond: id => id === 'A'
      ? new Response('limited', { status: 429, headers: { 'Retry-After': '5' } })
      : new Response('ok', { status: 200 })
  });
  assert.equal((await h2.request()).status, 200);
  assert.equal(kv2.last.options.expirationTtl, 60);
});

test('insufficient_quota (429 or 403) and key-wide 401/403 (account_deactivated, invalid_api_key) cool key 24h and fail over', async () => {
  const cases = [
    [429, 'insufficient_quota', 'quota'],
    [403, 'insufficient_quota', 'quota'],
    [401, 'invalid_api_key', 'invalid'],
    [401, 'account_deactivated', 'invalid'],
  ];
  for (const [status, code, expectedReason] of cases) {
    const kv = mockKV();
    const h = await runWorker(['A', 'B'], {
      kv, random: fixed, now: () => start,
      respond: id => id === 'A'
        ? Response.json({ error: { code } }, { status })
        : new Response('ok', { status: 200 })
    });
    assert.equal((await h.request()).status, 200);
    assert.deepEqual(h.calls, ['A', 'B']);
    assert.equal(kv.values.get('A'), expectedReason);
    assert.equal(kv.last.options.expirationTtl, 86_400);
  }
});

test('request-specific or gateway 403 is returned unchanged without cooling or failover', async () => {
  for (const code of ['gateway_policy', 'model_not_found', undefined]) {
    const kv = mockKV();
    const h = await runWorker(['A', 'B', 'C'], {
      kv, random: fixed, now: () => start,
      respond: () => code
        ? Response.json({ error: { code } }, { status: 403 })
        : new Response('forbidden', { status: 403 })
    });
    const r = await h.request();
    assert.equal(r.status, 403);
    assert.equal(h.calls.length, 1);
    assert.equal(kv.stats.writes, 0);
  }
});

test('recognized key-wide 403 cools the key 24h and fails over', async () => {
  for (const code of ['account_deactivated', 'organization_disabled', 'invalid_api_key']) {
    const kv = mockKV();
    const h = await runWorker(['A', 'B'], {
      kv, random: fixed, now: () => start,
      respond: id => id === 'A'
        ? Response.json({ error: { code } }, { status: 403 })
        : new Response('ok', { status: 200 })
    });
    assert.equal((await h.request()).status, 200);
    assert.deepEqual(h.calls, ['A', 'B']);
    assert.equal(kv.values.get('A'), 'invalid');
    assert.equal(kv.last.options.expirationTtl, 86_400);
  }
});

test('explicit upstream 5xx fails over without cooling, bounded to 3 attempts; network errors return without replay; 400 returns immediately', async () => {
  const kv = mockKV();
  const h = await runWorker(['A', 'B'], {
    kv, random: fixed, now: () => start,
    respond: id => id === 'A'
      ? new Response('bad gateway', { status: 502 })
      : new Response('ok', { status: 200 })
  });
  assert.equal((await h.request()).status, 200);
  assert.deepEqual(h.calls, ['A', 'B']);
  assert.equal(kv.stats.writes, 0);

  const kvAll = mockKV();
  const hAll = await runWorker(['A', 'B', 'C', 'D', 'E'], {
    kv: kvAll, random: fixed, now: () => start,
    respond: () => new Response('upstream down', { status: 503 })
  });
  const down = await hAll.request();
  assert.equal(down.status, 503);
  assert.equal(await down.text(), 'upstream down');
  assert.equal(hAll.calls.length, 3);
  assert.equal(kvAll.stats.writes, 0);

  const kvNet = mockKV();
  const hNet = await runWorker(['A', 'B'], {
    kv: kvNet, random: fixed, now: () => start,
    respond: () => { throw Error('simulated'); }
  });
  const net = await hNet.request({ method: 'POST', body: 'do-not-replay' });
  assert.equal(net.status, 500);
  assert.equal((await net.json()).error.type, 'network_error');
  assert.equal(net.headers.get('x-keycycler-ambiguous-failure'), null);
  assert.equal(hNet.calls.length, 1);
  assert.equal(kvNet.stats.writes, 0);

  const kv400 = mockKV();
  const h400 = await runWorker(['A', 'B'], {
    kv: kv400, random: fixed,
    respond: () => new Response('bad request', { status: 400 })
  });
  assert.equal((await h400.request()).status, 400);
  assert.deepEqual(h400.calls, ['A']);
  assert.equal(kv400.stats.writes, 0);
});

test('KV write failure logs error and still completes failover', async () => {
  const kv = mockKV();
  kv.put = async () => { throw Error('kv write failed'); };
  const h = await runWorker(['A', 'B'], {
    kv, random: fixed,
    respond: id => id === 'A'
      ? new Response('limited', { status: 429, headers: { 'Retry-After': '90' } })
      : new Response('ok', { status: 200 })
  });
  assert.equal((await h.request()).status, 200);
  assert.ok(h.logs.some(line => line.includes('Unable to persist key cooldown')));
});

test('returns last upstream error when all scanned keys fail, or 503 when all keys are cooling in KV', async () => {
  const kv = mockKV([['A', 'cooling'], ['B', 'cooling']]);
  const h = await runWorker(['A', 'B'], { kv, random: fixed });
  assert.equal((await h.request()).status, 503);
  assert.equal(h.calls.length, 0);

  const kv2 = mockKV();
  const h2 = await runWorker(['A', 'B'], {
    kv: kv2, random: fixed,
    respond: () => new Response('all limited', { status: 429, headers: { 'Retry-After': '90' } })
  });
  const r = await h2.request();
  assert.equal(r.status, 429);
  assert.equal(await r.text(), 'all limited');
  assert.deepEqual(h2.calls, ['A', 'B']);
});

test('long local cooldown revalidates against KV after the propagation guard', async () => {
  let now = start;
  const kv = mockKV();
  const h = await runWorker(['A'], {
    kv, random: fixed, now: () => now,
    respond: () => Response.json({ error: { code: 'invalid_api_key' } }, { status: 401 })
  });
  assert.equal((await h.request()).status, 401);
  assert.equal(kv.values.get('A'), 'invalid');

  // Within the guard the local entry is trusted and KV is not consulted.
  now += 30_000;
  const readsBefore = kv.stats.keysRead;
  assert.equal((await h.request()).status, 503);
  assert.equal(kv.stats.keysRead, readsBefore);

  // After the guard, deleting the KV entry restores the key in this warm isolate.
  kv.values.delete('A');
  now += 31_000;
  const readsAfterGuard = kv.stats.keysRead;
  assert.equal((await h.request()).status, 401);
  assert.ok(kv.stats.keysRead > readsAfterGuard);
  assert.deepEqual(h.calls, ['A', 'A']);
});

test('overlapping failures keep the longest cooldown locally and in KV', async () => {
  let now = start;
  const kv = mockKV();
  const meta = new Map();
  kv.getWithMetadata = async key => ({ value: kv.values.get(key) ?? null, metadata: meta.get(key) ?? null });
  const put = kv.put.bind(kv);
  kv.put = async (key, value, options) => { meta.set(key, options.metadata ?? null); return put(key, value, options); };

  let releaseLong;
  const longGate = new Promise(resolve => { releaseLong = resolve; });
  let releaseShort;
  const shortGate = new Promise(resolve => { releaseShort = resolve; });
  const h = await runWorker(['A', 'B'], {
    kv, random: fixed, now: () => now,
    respond: async (id, _url, init) => {
      const tag = await new Response(init.body).text();
      if (id === 'A' && tag === 'long') {
        await longGate;
        return new Response('limited', { status: 429, headers: { 'Retry-After': '3600' } });
      }
      if (id === 'A' && tag === 'short') {
        await shortGate;
        return new Response('limited', { status: 429, headers: { 'Retry-After': '60' } });
      }
      return new Response('ok:' + id, { status: 200 });
    }
  });

  const longReq = h.request({ method: 'POST', body: 'long' });
  const shortReq = h.request({ method: 'POST', body: 'short' });
  await new Promise(r => setTimeout(r, 20));
  releaseLong();
  await longReq;
  releaseShort();
  await shortReq;
  assert.equal(kv.values.get('A'), 'cooling');
  assert.equal(meta.get('A').until, start + 3_600_000);

  // Local deadline is still the long one: after the short TTL the key stays skipped.
  now += 120_000;
  kv.values.delete('B'); // B may have been untouched
  const before = h.calls.length;
  await h.request({ method: 'POST', body: 'probe' });
  assert.ok(!h.calls.slice(before).includes('A'), 'A must remain cooling for the longer deadline');
});

test('rechecks local cooldown after a delayed KV lookup', async () => {
  const kv = mockKV();
  let releaseGet;
  const gate = new Promise(resolve => { releaseGet = resolve; });
  let armed = false;
  const originalGet = kv.get.bind(kv);
  kv.get = async key => {
    if (armed && key === 'A') {
      armed = false;
      await gate;
      return null; // stale snapshot from before the overlapping 429
    }
    return originalGet(key);
  };
  let releaseA;
  const aGate = new Promise(resolve => { releaseA = resolve; });
  const h = await runWorker(['A', 'B'], {
    kv, random: fixed, now: () => start,
    respond: async (id, _url, init) => {
      const tag = await new Response(init.body).text();
      if (id === 'A' && tag === 'first') {
        await aGate;
        return new Response('limited', { status: 429, headers: { 'Retry-After': '120' } });
      }
      if (id === 'A') return new Response('should-not-reuse-A', { status: 429 });
      return new Response('ok:' + id, { status: 200 });
    }
  });

  const first = h.request({ method: 'POST', body: 'first' });
  await new Promise(r => setTimeout(r, 10));
  armed = true;
  const second = h.request({ method: 'POST', body: 'second' });
  await new Promise(r => setTimeout(r, 10));
  releaseA();
  await first;
  releaseGet();
  const r2 = await second;
  assert.equal(r2.status, 200);
  assert.equal(await r2.text(), 'ok:B');
  assert.equal(h.calls.filter(id => id === 'A').length, 1);
});

test('discarded retryable bodies are canceled and the final error body is kept', async () => {
  const cancelled = [];
  const openError = (label, status) => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(label)); },
    cancel() { cancelled.push(label); }
  }), { status });
  const kv = mockKV();
  const h = await runWorker(['A', 'B', 'C'], {
    kv, random: fixed,
    respond: id => id === 'C' ? new Response('final', { status: 503 }) : openError(id, 502)
  });
  const r = await h.request();
  assert.equal(r.status, 503);
  assert.equal(await r.text(), 'final');
  assert.deepEqual(cancelled.sort(), ['A', 'B']);

  const cancelled2 = [];
  const h2 = await runWorker(['A', 'B'], {
    random: fixed,
    respond: id => id === 'A'
      ? new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('bad')); },
          cancel() { cancelled2.push('bad'); }
        }), { status: 502 })
      : new Response('ok', { status: 200 })
  });
  assert.equal((await h2.request()).status, 200);
  assert.deepEqual(cancelled2, ['bad']);
});

test('stalled JSON error body times out and falls back to status handling', async () => {
  const kv = mockKV();
  let cloneCancelled = false;
  const h = await runWorker(['A', 'B'], {
    kv, random: fixed, now: () => start,
    respond: id => {
      if (id === 'A') {
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('{"error":{"code":"insufficient')); },
          cancel() { cloneCancelled = true; }
        }), { status: 429, headers: { 'content-type': 'application/json', 'Retry-After': '90' } });
      }
      return new Response('ok', { status: 200 });
    }
  });
  const started = Date.now();
  const r = await h.request();
  assert.ok(Date.now() - started < 10_000);
  assert.equal(r.status, 200);
  assert.deepEqual(h.calls, ['A', 'B']);
  assert.equal(cloneCancelled, true);
  assert.equal(kv.values.get('A'), 'cooling');
  assert.equal(kv.last.options.expirationTtl, 90);
});
