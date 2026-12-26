// Run from the repository root, after applying the patch.
// BASE_WORKER must be the unmodified upstream src/worker.js, not a config or credential.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { runWorker, seedRandom, mockKV, candidate } from './worker-fixture.mjs';

const revision = 'a0c50756679c4a018af778fb9095176525e2dc3e';
const digest = text => createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex');
// The pinned baseline is optional: shallow clones and source archives have no
// git history. Candidate-only assertions still run; set BASE_WORKER to compare.
let baseline = null;
try {
  baseline = process.env.BASE_WORKER
    ? readFileSync(process.env.BASE_WORKER, 'utf8')
    : execFileSync('git', ['show', revision + ':src/worker.js'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
} catch (err) {
  if (process.env.BASE_WORKER) throw err;
  console.error('Pinned baseline ' + revision + ' is unavailable (shallow clone or source archive); running candidate-only checks. Set BASE_WORKER to compare.');
}
if (baseline !== null) {
  assert.equal(digest(baseline), '152b842dbe6901c79be90f7e56f9ec72e9d7c7a216239440bf2dd2869b7056de',
    'Supply the original main worker from the pinned commit');
}

async function measure(source, keys, disabled, total, random, batchSize = 1, pool) {
  const eligible = keys.filter(k => !disabled.has(k));
  const counts = new Map(eligible.map(k => [k, 0]));
  const kv = mockKV([...disabled].map(k => [k, 'inactive']));
  const h = await runWorker(keys, { source, kv, random, pool });
  const statuses = {};
  for (let start = 0; start < total; start += batchSize) {
    const n = Math.min(total - start, batchSize);
    const responses = await Promise.all(Array.from({ length: n }, () => h.request()));
    for (const r of responses) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
  }
  for (const key of h.calls) {
    assert.ok(counts.has(key), 'Must not select an inactive or unknown key');
    counts.set(key, counts.get(key) + 1);
  }
  const uses = [...counts.values()];
  return {
    eligible: eligible.length, requests: total, statuses,
    firstRoundUnique: new Set(h.calls.slice(0, eligible.length)).size,
    used: uses.filter(x => x > 0).length, unused: uses.filter(x => x === 0).length,
    min: Math.min(...uses), max: Math.max(...uses), ...kv.stats,
    ...(keys.length === 5 ? { assignments: Object.fromEntries(counts) } : {})
  };
}

const result = {
  revision, sourceSHA256: baseline === null ? null : digest(baseline), candidateSHA256: digest(candidate),
  baselineCompared: baseline !== null,
  environment: 'Node ' + process.version + ', local Worker ESM, fake KV and upstream (all HTTP 200)',
  seed: 20261225, scenarios: {}
};
for (const [name, source] of (baseline === null ? [['after', candidate]] : [['before', baseline], ['after', candidate]])) {
  let slot = 0;
  const sweep = () => ((slot++ % 5) + 0.5) / 5;
  const trials = {
    fiveSlots: await measure(source, [...'ABCDE'], new Set(['B', 'C']), 15, sweep)
  };
  for (const n of [1000, 1800]) {
    const ids = Array.from({ length: n }, (_, i) => 'mock-' + i);
    const disabled = new Set(ids.filter((_, i) => i % 5 === 1 || i % 5 === 2));
    for (const [label, off, batch] of [
      ['healthy', new Set(), 1], ['healthyBatch50', new Set(), 50],
      ['inactive40pct', disabled, 1]
    ]) {
      trials[label + '_' + n] = await measure(source, ids, off, 2 * (n - off.size), seedRandom(), batch);
    }
    if (name === 'after') {
      trials['staticOnly_' + n] = await measure(source, ids, new Set(), 2 * n, seedRandom(), 50, 'static-only');
    }
  }
  result.scenarios[name] = trials;
}
if (baseline !== null) assert.deepEqual(result.scenarios.before.fiveSlots.assignments, { A: 3, D: 9, E: 3 });
assert.deepEqual(result.scenarios.after.fiveSlots.assignments, { A: 5, D: 5, E: 5 });
for (const [label, t] of Object.entries(result.scenarios.after)) {
  if (label === 'fiveSlots') continue;
  assert.equal(t.min, 2, label);
  assert.equal(t.max, 2, label);
  assert.equal(t.firstRoundUnique, t.eligible, label);
  assert.equal(t.statuses[200], t.requests, label);
  if (label.startsWith('staticOnly_')) assert.equal(t.keysRead, t.requests, label);
}
console.log(JSON.stringify(result, null, 2));
