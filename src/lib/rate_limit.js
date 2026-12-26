export const MIN_RATE_LIMIT_TTL_MS = 1_000;
export const MAX_RATE_LIMIT_TTL_MS = 86_400_000; // 24 hours

export function clamp(n, min, max) {
  return Math.min(Math.max(n, min), max);
}

const DURATIONS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function parseDurationMs(value) {
  const v = value?.trim().toLowerCase() ?? "";
  if (/^\d+(?:\.\d+)?$/.test(v)) return Math.ceil(Number(v) * 1000);
  if (!/^(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+$/.test(v)) return 0;
  let ms = 0;
  for (const [, number, unit] of v.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)) {
    ms += Number(number) * DURATIONS[unit];
  }
  return Math.ceil(ms);
}

export function computeRateLimitTtlMs(headers, nowMs) {
  const retry = headers.get("retry-after")?.trim() ?? "";
  const retryMs = /^\d+(?:\.\d+)?$/.test(retry)
    ? Math.ceil(Number(retry) * 1000)
    : Date.parse(retry) - nowMs;
  const required = Math.max(
    retryMs > 0 ? retryMs : 0,
    parseDurationMs(headers.get("x-ratelimit-reset-requests")),
    parseDurationMs(headers.get("x-ratelimit-reset-tokens")),
  );
  return clamp(required || 60_000, MIN_RATE_LIMIT_TTL_MS, MAX_RATE_LIMIT_TTL_MS);
}
