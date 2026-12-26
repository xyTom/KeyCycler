import keysTxt from './openai_keys.txt';

const GATE = '__keycycler__:pause-until:v1';
const ALL_KEYS = [...new Set(keysTxt.split(/\r?\n/).map(k => k.trim()).filter(k => k && k !== GATE))];
const MAX_SCAN_KEYS = 15;

// Each isolate has an independent random starting order. Never store request objects
// or promises here. Reserve the next slot synchronously, before awaiting I/O.
let shuffled = false;
let cursor = 0;
let pausedUntil = 0;

function reserve(checked) {
  if (!shuffled) {
    for (let i = ALL_KEYS.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ALL_KEYS[i], ALL_KEYS[j]] = [ALL_KEYS[j], ALL_KEYS[i]];
    }
    shuffled = true;
  }
  // Other requests may have advanced the cursor while the last read was pending.
  // The caller guarantees at least one unexamined slot.
  while (checked.has(cursor)) cursor = (cursor + 1) % ALL_KEYS.length;
  const slot = cursor;
  checked.add(slot);
  cursor = (cursor + 1) % ALL_KEYS.length;
  return ALL_KEYS[slot];
}

function unavailable() {
  return new Response('No eligible key in this scan', { status: 503 });
}

function limited() {
  return new Response('Upstream rate limited', {
    status: 429,
    headers: {
      'Retry-After': String(Math.max(1, Math.ceil((pausedUntil - Date.now()) / 1000))),
      'Cache-Control': 'no-store'
    }
  });
}

// Compatibility mode: include earlier per-key exclusions in the first batch.
// Static-only installations have no per-key state. Both modes always check GATE.
async function readState(env, key, first) {
  if (!first) return env.COOL.get(key);
  let marker;
  let state = null;
  if (env.KEYCYCLER_POOL === 'static-only') {
    marker = await env.COOL.get(GATE);
  } else {
    const states = await env.COOL.get([GATE, key]);
    marker = states.get(GATE);
    state = states.get(key);
  }
  if (marker !== null) {
    const until = Number(marker);
    if (!Number.isSafeInteger(until) || until <= 0) throw Error('Invalid quota marker');
    pausedUntil = Math.max(pausedUntil, until);
  }
  return state;
}

export default {
  async fetch(req, env) {
    const checked = new Set();
    while (checked.size < Math.min(MAX_SCAN_KEYS, ALL_KEYS.length)) {
      if (pausedUntil > Date.now()) return limited();
      const key = reserve(checked);
      let state;
      try {
        state = await readState(env, key, checked.size === 1);
      } catch {
        return new Response('Eligibility check unavailable', { status: 503 });
      }
      // Another request may have received a 429 during this read.
      if (pausedUntil > Date.now()) return limited();
      if (state !== null) continue;

      // One upstream attempt only: never replay an operation under another credential.
      const response = await callOpenAI(req, key);
      if (response.status === 429) {
        // No project IDs: treat the pool as a shared quota. KV is eventually
        // consistent; the immediate guard is local to this isolate.
        const ttl = retrySeconds(response.headers);
        const until = Date.now() + ttl * 1000;
        if (until > pausedUntil) {
          pausedUntil = until;
          try {
            await env.COOL.put(GATE, String(until), { expirationTtl: ttl });
          } catch {
            console.error('Unable to persist shared quota pause; local guard active');
          }
        }
      }
      return response;
    }
    return unavailable();
  }
};

function durationSeconds(value) {
  if (!value) return 0;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value);
  const m = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/i.exec(value);
  if (!m) return 0;
  return (Number(m[1]) || 0) * 86400 + (Number(m[2]) || 0) * 3600
    + (Number(m[3]) || 0) * 60 + (Number(m[4]) || 0) + (Number(m[5]) || 0) / 1000;
}

function retrySeconds(headers) {
  const retry = headers.get('retry-after')?.trim() || '';
  const seconds = /^\d+(?:\.\d+)?$/.test(retry)
    ? Number(retry)
    : (Date.parse(retry) - Date.now()) / 1000;
  const wait = seconds > 0 ? seconds : Math.max(
    durationSeconds(headers.get('x-ratelimit-reset-requests')),
    durationSeconds(headers.get('x-ratelimit-reset-tokens'))
  );
  // KV requires a minimum TTL of 60 seconds. Never truncate a longer Retry-After.
  return Math.max(60, Math.ceil(wait));
}

async function callOpenAI(orig, key) {
  const url = new URL(orig.url);
  url.protocol = 'https:';
  url.hostname = 'gateway.ai.cloudflare.com';
  url.port = '';
  // Cloudflare AI Gateway 格式：保留完整的原始路径
  url.pathname = `/v1/84d85b35ee225a9bcc9f41df796aacb9/openai-worker/openai${url.pathname}`;

  const init = {
    method: orig.method,
    headers: new Headers(orig.headers),
    body: orig.body,
    redirect: 'manual', // Never forward an Authorization header across a redirect.
    cf: { cacheEverything: false }
  };

  // 设置 Authorization 并清理 CF 头部
  init.headers.set('Authorization', `Bearer ${key}`);
  init.headers.delete('host');
  init.headers.delete('cf-ray');
  init.headers.delete('cf-connecting-ip');
  init.headers.delete('cf-ipcountry');
  init.headers.delete('cf-visitor');
  init.headers.delete('x-forwarded-for');
  init.headers.delete('x-forwarded-proto');

  // 超时控制 (30秒)
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30000);
  init.signal = controller.signal;

  try {
    return await fetch(url, init);
  } catch {
    // 超时或网络错误返回 500
    return new Response(JSON.stringify({
      error: {
        message: 'Request failed',
        type: 'network_error'
      }
    }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  } finally {
    clearTimeout(timeoutId);
  }
}
