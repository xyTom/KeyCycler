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

test('insufficient_quota (429 or 403) and PR #2 401/403 (account_deactivated, invalid_api_key, etc.) cool key 24h and fail over', async () => {
  const cases = [
    [429, 'insufficient_quota', 'quota'],
    [403, 'insufficient_quota', 'quota'],
    [401, 'invalid_api_key', 'invalid'],
    [401, 'account_deactivated', 'invalid'],
    [403, 'gateway_policy', 'invalid'],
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

test('transient 5xx and network errors cool key 60s and fail over; 400 returns immediately without retry', async () => {
  for (const mode of [502, 'network']) {
    const kv = mockKV();
    const h = await runWorker(['A', 'B'], {
      kv, random: fixed, now: () => start,
      respond: id => {
        if (id === 'A') {
          if (mode === 'network') throw Error('simulated');
          return new Response('bad gateway', { status: 502 });
        }
        return new Response('ok', { status: 200 });
      }
    });
    assert.equal((await h.request()).status, 200);
    assert.deepEqual(h.calls, ['A', 'B']);
    assert.equal(kv.values.get('A'), 'error');
    assert.equal(kv.last.options.expirationTtl, 60);
  }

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
