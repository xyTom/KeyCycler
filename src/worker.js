import keysTxt from './openai_keys.txt';

const ALL_KEYS = [...new Set(keysTxt.split(/\r?\n/).map(k => k.trim()).filter(Boolean))];
const MAX_SCAN_KEYS = 15;
const MIN_KV_TTL_SECONDS = 60;
const MAX_KV_TTL_SECONDS = 86_400; // 24 hours
const MAX_ERROR_BYTES = 16 * 1024;
const MAX_SERVER_ERROR_ATTEMPTS = 3; // Explicit upstream 5xx responses retried per request.
const ERROR_BODY_TIMEOUT_MS = 2_500;
const LOCAL_REVALIDATE_MS = 60_000; // Propagation guard before a long local cooldown rechecks KV.
const AMBIGUOUS_FAILURE_HEADER = 'x-keycycler-ambiguous-failure';
// 403 codes that mean the credential itself is unusable, not that this request is forbidden.
const KEY_WIDE_FORBIDDEN_CODES = new Set([
  'account_deactivated',
  'organization_disabled',
  'organization_deactivated',
  'invalid_api_key',
  'invalid_organization',
  'account_disabled',
]);

// Each isolate has an independent random starting order. Never store request objects
// or promises here. Reserve the next slot synchronously, before awaiting I/O.
let shuffled = false;
let cursor = 0;
const localCooldown = new Map(); // key -> { until, revalidateAt } (in-isolate guard ahead of KV propagation)
const kvWriteChains = new Map(); // key -> serialized KV cooldown writes within this isolate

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

function liveLocalCooldown(key, now) {
  const entry = localCooldown.get(key);
  if (!entry) return null;
  if (entry.until <= now) {
    localCooldown.delete(key);
    return null;
  }
  return entry;
}

// True only while the local entry is inside its propagation guard. After the
// guard, the caller consults KV so a manually deleted cooldown restores the key.
function isLocallyCooling(key, now) {
  const entry = liveLocalCooldown(key, now);
  return Boolean(entry) && now < entry.revalidateAt;
}

function markCooling(env, ctx, key, reason, ttlSeconds) {
  const ttl = Math.min(MAX_KV_TTL_SECONDS, Math.max(MIN_KV_TTL_SECONDS, Math.ceil(ttlSeconds)));
  const now = Date.now();
  const until = now + ttl * 1000;
  const prev = liveLocalCooldown(key, now);
  // Overlapping failures must not replace a longer outstanding cooldown.
  if (!prev || prev.until < until) {
    localCooldown.set(key, { until, revalidateAt: Math.min(until, now + LOCAL_REVALIDATE_MS) });
  }
  const write = persistCooldown(env, key, reason, ttl, until).catch(err => {
    console.error('Unable to persist key cooldown:', err?.message || err);
  });
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(write);
}

async function persistCooldown(env, key, reason, ttl, until) {
  const prev = kvWriteChains.get(key) || Promise.resolve();
  const write = prev.catch(() => {}).then(async () => {
    // Writes for one key are serialized per isolate; across isolates, keep an
    // existing later deadline instead of letting a shorter write win.
    if (typeof env.COOL.getWithMetadata === 'function') {
      try {
        const existing = await env.COOL.getWithMetadata(key);
        const existingUntil = Number(existing?.metadata?.until) || 0;
        if (existing?.value != null && existingUntil > until) return;
      } catch {
        // Fall through and write; losing the comparison is better than losing the cooldown.
      }
    }
    await env.COOL.put(key, reason, { expirationTtl: ttl, metadata: { until } });
  });
  kvWriteChains.set(key, write);
  try {
    await write;
  } finally {
    if (kvWriteChains.get(key) === write) kvWriteChains.delete(key);
  }
}

function discardBody(resp) {
  void resp?.body?.cancel?.().catch(() => {});
}

async function readUpstreamErrorCode(resp) {
  const ct = resp.headers.get('content-type')?.toLowerCase() ?? '';
  if (!ct.includes('application/json') || !resp.body ||
      Number(resp.headers.get('content-length')) > MAX_ERROR_BYTES) return null;
  const reader = resp.clone().body.getReader();
  let complete = false;
  let timer;
  // The byte cap does not bound time; a stalled JSON body must not block
  // cooldown recording and failover.
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('inspection_timeout')), ERROR_BODY_TIMEOUT_MS);
  });
  deadline.catch(() => {});
  try {
    const bytes = new Uint8Array(MAX_ERROR_BYTES);
    let count = 0;
    for (;;) {
      const pending = reader.read();
      pending.catch(() => {});
      const { value, done } = await Promise.race([pending, deadline]);
      if (done) { complete = true; break; }
      if (count + value.byteLength > bytes.length) return null;
      bytes.set(value, count);
      count += value.byteLength;
    }
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count)));
    return typeof data?.error?.code === 'string' ? data.error.code : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    // Do not await cancellation of the clone: the caller still owns the response body.
    if (!complete) void reader.cancel().catch(() => {});
  }
}

export default {
  async fetch(req, env, ctx) {
    if (ALL_KEYS.length === 0) return unavailable();

    const hasBody = req.body && req.method !== 'GET' && req.method !== 'HEAD';
    const requestBody = hasBody ? await req.arrayBuffer() : null;

    const checked = new Set();
    let lastResponse = null;
    let serverErrors = 0;

    while (checked.size < Math.min(MAX_SCAN_KEYS, ALL_KEYS.length)) {
      const key = reserve(checked);
      if (isLocallyCooling(key, Date.now())) continue;

      let state;
      try {
        state = await env.COOL.get(key);
      } catch (err) {
        console.error('KV cooldown lookup failed:', err?.message || err);
        continue;
      }

      // Another request may have cooled this key while the KV read was pending.
      const after = Date.now();
      const local = liveLocalCooldown(key, after);
      if (state !== null) {
        if (local && after >= local.revalidateAt) local.revalidateAt = Math.min(local.until, after + LOCAL_REVALIDATE_MS);
        continue;
      }
      if (local) {
        if (after < local.revalidateAt) continue;
        // The guard elapsed and KV no longer holds the cooldown (e.g. manual deletion).
        localCooldown.delete(key);
      }

      const response = await callOpenAI(req, key, requestBody);
      if (lastResponse && lastResponse !== response) discardBody(lastResponse);
      lastResponse = response;

      if (response.headers.get(AMBIGUOUS_FAILURE_HEADER)) {
        // Timeout or network failure: the upstream may already have processed the
        // POST, so do not replay it and do not cool a possibly healthy key.
        const headers = new Headers(response.headers);
        headers.delete(AMBIGUOUS_FAILURE_HEADER);
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
      }

      if (response.status === 429) {
        const code = await readUpstreamErrorCode(response);
        if (code === 'insufficient_quota') {
          markCooling(env, ctx, key, 'quota', MAX_KV_TTL_SECONDS);
        } else {
          markCooling(env, ctx, key, 'cooling', retrySeconds(response.headers));
        }
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        const code = await readUpstreamErrorCode(response);
        if (code === 'insufficient_quota') {
          markCooling(env, ctx, key, 'quota', MAX_KV_TTL_SECONDS);
          continue;
        }
        if (response.status === 401 || KEY_WIDE_FORBIDDEN_CODES.has(code)) {
          markCooling(env, ctx, key, 'invalid', MAX_KV_TTL_SECONDS);
          continue;
        }
        // Request-specific, gateway, or model-permission 403: return it unchanged
        // instead of cooling healthy keys while scanning.
        return response;
      }

      if (response.status >= 500) {
        // Shared upstream outages are not the key's fault, so do not cool it.
        serverErrors++;
        if (serverErrors >= MAX_SERVER_ERROR_ATTEMPTS) return response;
        continue;
      }

      if (lastResponse && lastResponse !== response) discardBody(lastResponse);
      return response;
    }

    return lastResponse || unavailable();
  }
};

function durationSeconds(value) {
  const v = value?.trim();
  if (!v) return 0;
  if (/^\d+(?:\.\d+)?$/.test(v)) return Number(v);
  const m = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/i.exec(v);
  if (!m) return 0;
  return (Number(m[1]) || 0) * 86400 + (Number(m[2]) || 0) * 3600
    + (Number(m[3]) || 0) * 60 + (Number(m[4]) || 0) + (Number(m[5]) || 0) / 1000;
}

function retrySeconds(headers) {
  const retry = headers.get('retry-after')?.trim() || '';
  const seconds = /^\d+(?:\.\d+)?$/.test(retry)
    ? Number(retry)
    : (Date.parse(retry) - Date.now()) / 1000;
  const wait = Math.max(
    seconds > 0 ? seconds : 0,
    durationSeconds(headers.get('x-ratelimit-reset-requests')),
    durationSeconds(headers.get('x-ratelimit-reset-tokens'))
  );
  // KV requires a minimum TTL of 60 seconds; cap per-key cooldown at 24 hours.
  return Math.min(MAX_KV_TTL_SECONDS, Math.max(MIN_KV_TTL_SECONDS, Math.ceil(wait || MIN_KV_TTL_SECONDS)));
}

async function callOpenAI(orig, key, requestBody) {
  const url = new URL(orig.url);
  url.protocol = 'https:';
  url.hostname = 'gateway.ai.cloudflare.com';
  url.port = '';
  // Cloudflare AI Gateway 格式：保留完整的原始路径
  url.pathname = `/v1/84d85b35ee225a9bcc9f41df796aacb9/openai-worker/openai${url.pathname}`;

  const init = {
    method: orig.method,
    headers: new Headers(orig.headers),
    body: requestBody,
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
      headers: { 'Content-Type': 'application/json', [AMBIGUOUS_FAILURE_HEADER]: '1' }
    });
  } finally {
    clearTimeout(timeoutId);
  }
}
