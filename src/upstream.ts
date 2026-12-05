import type { NtfyEnv, NtfyMessage, NtfyUpstreamConfig } from "./types.js";

const encoder = new TextEncoder();

function trimTrailingSlashes(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * Computes the SHA-256 topic URL hash used by ntfy upstream poll requests (e.g. for iOS push wakeups).
 */
export async function computeTopicHash(
  baseUrl: string,
  topic: string
): Promise<string> {
  const topicUrl = `${trimTrailingSlashes(baseUrl)}/${topic}`;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(topicUrl)
  );
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Resolves upstream relay config from explicit worker options or environment variables.
 */
export function resolveUpstreamConfig(
  explicit: NtfyUpstreamConfig | undefined,
  env: NtfyEnv
): NtfyUpstreamConfig | undefined {
  if (explicit) {
    const baseUrl = trimTrailingSlashes(explicit.baseUrl);
    const upstreamBaseUrl = trimTrailingSlashes(explicit.upstreamBaseUrl);
    if (baseUrl && upstreamBaseUrl) {
      return {
        baseUrl,
        upstreamBaseUrl,
        ...(explicit.upstreamAccessToken?.trim()
          ? { upstreamAccessToken: explicit.upstreamAccessToken.trim() }
          : {}),
      };
    }
  }

  const envBase = env.NTFY_BASE_URL ? trimTrailingSlashes(env.NTFY_BASE_URL) : "";
  const envUpstream = env.NTFY_UPSTREAM_BASE_URL
    ? trimTrailingSlashes(env.NTFY_UPSTREAM_BASE_URL)
    : "";
  if (!envBase || !envUpstream) {
    return undefined;
  }

  const token = env.NTFY_UPSTREAM_ACCESS_TOKEN?.trim();
  return {
    baseUrl: envBase,
    upstreamBaseUrl: envUpstream,
    ...(token ? { upstreamAccessToken: token } : {}),
  };
}

/**
 * Sends a zero-payload poll-request notification to the configured upstream ntfy server.
 * Failures are logged and swallowed so upstream errors never break local message delivery.
 */
export async function forwardPollRequest(
  msg: NtfyMessage,
  config: NtfyUpstreamConfig,
  fetchFn: typeof fetch = fetch
): Promise<void> {
  try {
    const topicHash = await computeTopicHash(config.baseUrl, msg.topic);
    const forwardUrl = `${trimTrailingSlashes(config.upstreamBaseUrl)}/${topicHash}`;
    const headers: Record<string, string> = {
      "User-Agent": "ntfy-do/0.1.0",
      "X-Poll-ID": msg.id,
    };
    if (config.upstreamAccessToken) {
      headers["Authorization"] = `Bearer ${config.upstreamAccessToken}`;
    }

    const response = await fetchFn(forwardUrl, {
      method: "POST",
      headers,
      body: "",
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      if (response.status === 429) {
        console.warn(
          `Unable to publish poll request to ${config.upstreamBaseUrl}: HTTP 429 (configure upstreamAccessToken for higher rate limits)`
        );
      } else {
        console.warn(
          `Unable to publish poll request to ${config.upstreamBaseUrl}: HTTP ${response.status}`
        );
      }
    }
    // Drain or cancel body to avoid resource leaks in Workers runtime
    await response.body?.cancel();
  } catch (err) {
    console.warn("Unable to publish poll request:", err);
  }
}
