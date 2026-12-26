// Requires the repository's locked Miniflare (via npm ci). No API keys or Cloudflare account.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const nodeRequire = createRequire(import.meta.url);
const { Miniflare, Response } = nodeRequire('miniflare');
const source = readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
const path = 'src/worker.js';
const sent = [];
let tripNext429 = false;
const limitedAuths = new Set();
const mf = new Miniflare({
  host: '127.0.0.1', port: 0, compatibilityDate: '2025-07-05',
  modules: [
    { type: 'ESModule', path, contents: source },
    { type: 'Text', path: 'src/openai_keys.txt', contents: 'mock-A\nmock-B\nmock-C\nmock-D\nmock-E\nmock-D\n' }
  ],
  kvNamespaces: ['COOL'],
  outboundService: async req => {
    const id = req.headers.get('authorization');
    sent.push({
      id, body: await req.text(), query: new URL(req.url).search
    });
    if (tripNext429) {
      tripNext429 = false;
      limitedAuths.add(id);
    }
    return limitedAuths.has(id)
      ? new Response('limited', { status: 429, headers: { 'Retry-After': '125' } })
      : new Response('ok');
  }
});
try {
  const kv = await mf.getKVNamespace('COOL');
  await kv.put('mock-B', 'inactive');
  await kv.put('mock-C', 'inactive');
  const send = () => mf.dispatchFetch('https://local.invalid/v1/chat/completions?run=smoke', {
    method: 'POST', body: 'fixture-only', headers: { Authorization: 'Bearer caller' }
  });
  for (let i = 0; i < 12; i++) {
    const response = await send();
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.equal(body, 'ok');
  }
  for (const id of ['A','D','E']) {
    assert.equal(sent.filter(s => s.id === 'Bearer mock-' + id).length, 4);
  }
  assert.ok(sent.every(s => s.body === 'fixture-only' && s.query === '?run=smoke'));

  // Per-key 429 cooldown + automatic failover: 1st key hits 429, cools down in KV, request replays on 2nd healthy key -> 200.
  tripNext429 = true;
  const failover = await send();
  assert.equal(failover.status, 200);
  assert.equal(await failover.text(), 'ok');
  assert.equal(sent.length, 14);
  const cooledKey = sent[12].id.replace(/^Bearer /, '');
  assert.notEqual(sent[12].id, sent[13].id);
  assert.equal(await kv.get(cooledKey), 'cooling');

  console.log('PASS: Miniflare ' + nodeRequire('miniflare/package.json').version
    + ', Worker fetch, local KV & mock upstream: 4/4/4, per-key 429 cooldown persisted, automatic failover succeeded.');
} finally {
  await mf.dispose();
}

// With --full, run two complete passes through workerd per population.
if (process.argv.includes('--full')) {
  for (const size of [1000, 1800]) {
    const labels = Array.from({ length: size }, (_, i) => 'mock-' + i);
    const counts = new Map(labels.map(k => ['Bearer ' + k, 0]));
    const runtime = new Miniflare({
      host: '127.0.0.1', port: 0, compatibilityDate: '2025-07-05',
      modules: [
        { type: 'ESModule', path, contents: source },
        { type: 'Text', path: 'src/openai_keys.txt', contents: labels.join('\n') }
      ],
      kvNamespaces: ['COOL'],
      outboundService: req => {
        const id = req.headers.get('authorization');
        if (!counts.has(id)) return new Response(null, { status: 400 });
        counts.set(id, counts.get(id) + 1);
        return new Response(null, { status: 200 });
      }
    });
    try {
      for (let round = 1; round <= 2; round++) {
        for (let n = 0; n < size; n += 20) {
          const batch = await Promise.all(Array.from({ length: 20 }, async () => {
            const response = await runtime.dispatchFetch('https://local.invalid/v1/models');
            await response.text();
            return response.status;
          }));
          assert.ok(batch.every(code => code === 200));
        }
        assert.ok([...counts.values()].every(count => count === round));
      }
      console.log('PASS: ' + size + ' mock slots, two full rounds, batches of 20; each used twice.');
    } finally {
      await runtime.dispose();
    }
  }
}
