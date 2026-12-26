export function clamp(n, min, max) {
  return Math.min(Math.max(n, min), max);
}

const DURATIONS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

function parseDurationMs(value) {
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
  return required || 60_000;
}

export function rateLimitDeadline(headers, nowMs) {
  // Preserve valid long deadlines; safely represent an out-of-range delay.
  return Math.min(Number.MAX_SAFE_INTEGER, nowMs + computeRateLimitTtlMs(headers, nowMs));
}

export function retryAfterSeconds(untilMs, nowMs = Date.now()) {
  return String(Math.max(1, Math.ceil((untilMs - nowMs) / 1000)));
}
