import { json } from "./http.js";

const MAX_ERROR_BYTES = 16 * 1024;
const INSPECTION_TIMEOUT_MS = 2_500;

export async function readUpstreamErrorCode(resp) {
  const ct = resp.headers.get("content-type")?.toLowerCase() ?? "";
  if (!ct.includes("application/json") || !resp.body ||
      Number(resp.headers.get("content-length")) > MAX_ERROR_BYTES) return null;
  const clone = resp.clone();
  const reader = clone.body.getReader();
  let complete = false;
  let timer;
  // The byte cap does not bound time: a body that stalls after partial data
  // would otherwise block cooldown recording and failover indefinitely.
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("inspection_timeout"));
    }, INSPECTION_TIMEOUT_MS);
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
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count)));
    return typeof data?.error?.code === "string" ? data.error.code : null;
  } catch {
    return null;
  } finally {
    // Do not await cancellation of one tee branch: the client still owns the
    // response body on the other branch, including when inspection hit its cap.
    clearTimeout(timer);
    if (!complete) void reader.cancel().catch(() => {});
  }
}

export function buildGatewayUrl(origUrl, env) {
  const url = new URL(origUrl);
  const accountId = env.AI_GATEWAY_ACCOUNT_ID || "84d85b35ee225a9bcc9f41df796aacb9";
  const gatewayName = env.AI_GATEWAY_NAME || "openai-worker";
  // This worker exposes an OpenAI-compatible surface under `/v1/*`.
  // Cloudflare AI Gateway's OpenAI provider endpoint treats `/openai/*` as the OpenAI `/v1/*` surface,
  // so we strip the leading `/v1` here.
  let openaiPath = url.pathname;
  if (openaiPath === "/v1") openaiPath = "";
  else if (openaiPath.startsWith("/v1/")) openaiPath = openaiPath.slice(3);
  url.protocol = "https:";
  url.port = "";
  url.hostname = "gateway.ai.cloudflare.com";
  url.pathname = `/v1/${accountId}/${gatewayName}/openai${openaiPath}`;
  return url;
}

export async function callUpstream(origReq, env, apiKey, requestBody) {
  const url = buildGatewayUrl(origReq.url, env);

  const init = {
    method: origReq.method,
    headers: new Headers(origReq.headers),
    body: requestBody === undefined ? origReq.body : requestBody,
    redirect: "manual", // Never send a credential to a redirect target.
    cf: { cacheEverything: false },
  };

  // Validate and sanitize API key before setting header to avoid "Invalid header value" errors.
  // (e.g. accidental trailing newline / control characters when imported from files)
  const safeKey = String(apiKey ?? "")
    .trim()
    .replace(/[\u0000-\u001F\u007F]/g, "");
  if (!safeKey || safeKey.length < 10) {
    return json(
      { error: { message: "Invalid API key in pool", type: "configuration_error" } },
      { status: 500 },
    );
  }
  init.headers.set("authorization", `Bearer ${safeKey}`);

  // Strip Cloudflare and hop-by-hop-ish headers.
  init.headers.delete("host");
  init.headers.delete("cf-ray");
  init.headers.delete("cf-connecting-ip");
  init.headers.delete("cf-ipcountry");
  init.headers.delete("cf-visitor");
  init.headers.delete("x-forwarded-for");
  init.headers.delete("x-forwarded-proto");

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30_000);
  init.signal = controller.signal;

  try {
    return await fetch(url, init);
  } catch {
    return json(
      {
        error: {
          message: "Request failed",
          type: "network_error",
        },
      },
      { status: 502 },
    );
  } finally {
    clearTimeout(timeoutId);
  }
}
