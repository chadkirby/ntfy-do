import type {
  NtfyAuthContext,
  NtfyAuthResult,
  NtfyAuthorizeFn,
  NtfyCredentials,
  NtfyEnv,
  NtfyPermission,
} from "./types.js";

const encoder = new TextEncoder();

function decodeBase64Flexible(input: string): string | null {
  try {
    // Convert base64url to standard base64 and pad to multiple of 4
    let normalized = input.trim().replaceAll("-", "+").replaceAll("_", "/");
    const padLen = (4 - (normalized.length % 4)) % 4;
    normalized += "=".repeat(padLen);
    const binary = atob(normalized);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      bytes
    );
  } catch {
    return null;
  }
}

/**
 * Extracts Bearer or Basic credentials from the Authorization header or ?auth= / ?authorization= query param.
 */
export function parseCredentials(request: Request): NtfyCredentials {
  const url = new URL(request.url);
  let headerValue = request.headers.get("Authorization")?.trim() ?? "";

  const authQuery =
    url.searchParams.get("authorization") ?? url.searchParams.get("auth");
  if (authQuery && authQuery.trim() !== "") {
    const decoded = decodeBase64Flexible(authQuery);
    if (!decoded) {
      return { type: "none" };
    }
    headerValue = decoded.trim();
  }

  if (!headerValue) {
    return { type: "none" };
  }

  const lower = headerValue.toLowerCase();
  if (lower.startsWith("bearer ")) {
    const token = headerValue.slice("bearer ".length).trim();
    return token ? { type: "bearer", token } : { type: "none" };
  }

  if (lower.startsWith("basic ")) {
    const encoded = headerValue.slice("basic ".length).trim();
    const decoded = decodeBase64Flexible(encoded);
    if (!decoded) {
      return { type: "none" };
    }
    const colonIdx = decoded.indexOf(":");
    if (colonIdx === -1) {
      return { type: "none" };
    }
    const username = decoded.slice(0, colonIdx);
    const password = decoded.slice(colonIdx + 1);
    if (username === "") {
      // ntfy convention: Basic with empty username treats password as a Bearer token
      return password ? { type: "bearer", token: password } : { type: "none" };
    }
    return { type: "basic", username, password };
  }

  return { type: "none" };
}

/**
 * Constant-time string comparison using SHA-256 digests and crypto.subtle.timingSafeEqual.
 */
export async function timingSafeEqualString(
  a: string,
  b: string
): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(hashA, hashB);
}

export type AccessLevel = "read-write" | "read-only" | "write-only";
export type DefaultAccessLevel = "deny" | AccessLevel;

export interface StaticTokenRule {
  token: string;
  topics?: string[];
  access?: AccessLevel;
  label?: string;
}

export interface StaticUserRule {
  username: string;
  password: string;
  topics?: string[];
  access?: AccessLevel;
}

export interface StaticAuthOptions {
  tokens?: StaticTokenRule[];
  users?: StaticUserRule[];
  defaultAccess?: DefaultAccessLevel;
}

function accessAllows(
  access: DefaultAccessLevel,
  permission: NtfyPermission
): boolean {
  if (access === "read-write") return true;
  if (access === "read-only") return permission === "read";
  if (access === "write-only") return permission === "write";
  return false;
}

function matchTopicPattern(pattern: string, topic: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return pattern === topic;
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`).test(topic);
}

function topicsAllowed(patterns: string[] | undefined, topics: string[]): boolean {
  const effective = patterns && patterns.length > 0 ? patterns : ["*"];
  return topics.every((topic) =>
    effective.some((pattern) => matchTopicPattern(pattern, topic))
  );
}

/**
 * Creates a static Bearer/Basic authorization handler suitable for per-project deployments.
 */
export function createStaticAuth<Env extends NtfyEnv = NtfyEnv>(
  options: StaticAuthOptions
): NtfyAuthorizeFn<Env> {
  const tokens = options.tokens ?? [];
  const users = options.users ?? [];
  const defaultAccess: DefaultAccessLevel = options.defaultAccess ?? "deny";

  return async (ctx: NtfyAuthContext<Env>): Promise<NtfyAuthResult> => {
    const { credentials, permission, topics } = ctx;

    if (credentials.type === "none") {
      if (accessAllows(defaultAccess, permission)) {
        return { allowed: true, identity: "anonymous" };
      }
      return { allowed: false, status: 401, error: "unauthorized" };
    }

    if (credentials.type === "bearer") {
      let matched: StaticTokenRule | null = null;
      for (const rule of tokens) {
        if (await timingSafeEqualString(credentials.token, rule.token)) {
          matched = rule;
        }
      }
      if (!matched) {
        return { allowed: false, status: 401, error: "invalid credentials" };
      }
      const level = matched.access ?? "read-write";
      if (!accessAllows(level, permission) || !topicsAllowed(matched.topics, topics)) {
        return { allowed: false, status: 403, error: "forbidden" };
      }
      return { allowed: true, identity: matched.label ?? "token" };
    }

    // Basic username/password
    let matchedUser: StaticUserRule | null = null;
    for (const rule of users) {
      const [userOk, passOk] = await Promise.all([
        timingSafeEqualString(credentials.username, rule.username),
        timingSafeEqualString(credentials.password, rule.password),
      ]);
      if (userOk && passOk) {
        matchedUser = rule;
      }
    }
    if (!matchedUser) {
      return { allowed: false, status: 401, error: "invalid credentials" };
    }
    const level = matchedUser.access ?? "read-write";
    if (!accessAllows(level, permission) || !topicsAllowed(matchedUser.topics, topics)) {
      return { allowed: false, status: 403, error: "forbidden" };
    }
    return { allowed: true, identity: matchedUser.username };
  };
}
