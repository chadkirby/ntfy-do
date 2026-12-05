import type {
  NtfyAuthContext,
  NtfyAuthResult,
  NtfyAuthorizeFn,
  NtfyCredentials,
  NtfyEnv,
  NtfyPermission,
} from "./types.js";

const encoder = new TextEncoder();
const utf8FatalDecoder = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: false,
});

function sha256(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", encoder.encode(value));
}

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
    return utf8FatalDecoder.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Extracts Bearer or Basic credentials from the Authorization header or ?auth= / ?authorization= query param.
 */
export function parseCredentials(
  request: Request,
  parsedUrl?: URL
): NtfyCredentials {
  let headerValue = request.headers.get("Authorization")?.trim() ?? "";

  if (parsedUrl || request.url.includes("?")) {
    const url = parsedUrl ?? new URL(request.url);
    const authQuery =
      url.searchParams.get("authorization") ?? url.searchParams.get("auth");
    if (authQuery && authQuery.trim() !== "") {
      const decoded = decodeBase64Flexible(authQuery);
      if (!decoded) {
        return { type: "none" };
      }
      headerValue = decoded.trim();
    }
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
  const [hashA, hashB] = await Promise.all([sha256(a), sha256(b)]);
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

type TopicMatcher = (topic: string) => boolean;

function compileTopicMatcher(pattern: string): TopicMatcher {
  if (pattern === "*") return () => true;
  if (!pattern.includes("*")) return (topic) => pattern === topic;
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replaceAll("*", ".*");
  const regex = new RegExp(`^${escaped}$`);
  return (topic) => regex.test(topic);
}

function compileTopicMatchers(
  patterns: string[] | undefined
): TopicMatcher[] {
  const effective = patterns && patterns.length > 0 ? patterns : ["*"];
  return effective.map(compileTopicMatcher);
}

function topicsAllowed(matchers: TopicMatcher[], topics: string[]): boolean {
  return topics.every((topic) => matchers.some((match) => match(topic)));
}

interface CompiledRuleBase {
  access: AccessLevel;
  topicMatchers: TopicMatcher[];
  identity: string;
}

function authorizeMatchedRule(
  rule: CompiledRuleBase | null,
  permission: NtfyPermission,
  topics: string[]
): NtfyAuthResult {
  if (!rule) {
    return { allowed: false, status: 401, error: "invalid credentials" };
  }
  if (
    !accessAllows(rule.access, permission) ||
    !topicsAllowed(rule.topicMatchers, topics)
  ) {
    return { allowed: false, status: 403, error: "forbidden" };
  }
  return { allowed: true, identity: rule.identity };
}

interface CompiledTokenRule extends CompiledRuleBase {
  digest: ArrayBuffer;
}

interface CompiledUserRule extends CompiledRuleBase {
  userDigest: ArrayBuffer;
  passDigest: ArrayBuffer;
}

/**
 * Creates a static Bearer/Basic authorization handler suitable for per-project deployments.
 */
export function createStaticAuth<Env extends NtfyEnv = NtfyEnv>(
  options: StaticAuthOptions
): NtfyAuthorizeFn<Env> {
  const tokenRules = options.tokens ?? [];
  const userRules = options.users ?? [];
  const defaultAccess: DefaultAccessLevel = options.defaultAccess ?? "deny";

  let compiledRulesPromise: Promise<{
    tokens: CompiledTokenRule[];
    users: CompiledUserRule[];
  }> | null = null;

  const getCompiledRules = () => {
    if (!compiledRulesPromise) {
      compiledRulesPromise = Promise.all([
        Promise.all(
          tokenRules.map(async (rule) => ({
            digest: await sha256(rule.token),
            access: rule.access ?? ("read-write" as AccessLevel),
            topicMatchers: compileTopicMatchers(rule.topics),
            identity: rule.label ?? "token",
          }))
        ),
        Promise.all(
          userRules.map(async (rule) => {
            const [userDigest, passDigest] = await Promise.all([
              sha256(rule.username),
              sha256(rule.password),
            ]);
            return {
              userDigest,
              passDigest,
              access: rule.access ?? ("read-write" as AccessLevel),
              topicMatchers: compileTopicMatchers(rule.topics),
              identity: rule.username,
            };
          })
        ),
      ])
        .then(([tokens, users]) => ({ tokens, users }))
        .catch((err) => {
          compiledRulesPromise = null;
          throw err;
        });
    }
    return compiledRulesPromise;
  };

  return async (ctx: NtfyAuthContext<Env>): Promise<NtfyAuthResult> => {
    const { credentials, permission, topics } = ctx;

    if (credentials.type === "none") {
      if (accessAllows(defaultAccess, permission)) {
        return { allowed: true, identity: "anonymous" };
      }
      return { allowed: false, status: 401, error: "unauthorized" };
    }

    const { tokens, users } = await getCompiledRules();

    if (credentials.type === "bearer") {
      const incomingDigest = await sha256(credentials.token);
      let matched: CompiledRuleBase | null = null;
      for (const rule of tokens) {
        if (crypto.subtle.timingSafeEqual(incomingDigest, rule.digest)) {
          matched = rule;
        }
      }
      return authorizeMatchedRule(matched, permission, topics);
    }

    const [incomingUser, incomingPass] = await Promise.all([
      sha256(credentials.username),
      sha256(credentials.password),
    ]);
    let matchedUser: CompiledRuleBase | null = null;
    for (const rule of users) {
      const userOk = crypto.subtle.timingSafeEqual(
        incomingUser,
        rule.userDigest
      );
      const passOk = crypto.subtle.timingSafeEqual(
        incomingPass,
        rule.passDigest
      );
      if (userOk && passOk) {
        matchedUser = rule;
      }
    }
    return authorizeMatchedRule(matchedUser, permission, topics);
  };
}
