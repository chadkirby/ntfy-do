import type { NtfyTopic } from "./topic-do.js";

/**
 * Standard ntfy event types.
 */
export type NtfyEvent =
  | "open"
  | "keepalive"
  | "message"
  | "message_delete"
  | "message_clear";

/**
 * ntfy message priority levels (1 = min, 3 = default, 5 = max/urgent).
 */
export type NtfyPriority = 1 | 2 | 3 | 4 | 5;

/**
 * Interactive notification action button.
 */
export interface NtfyAction {
  id: string;
  action: "view" | "broadcast" | "http" | "copy";
  label: string;
  clear?: boolean;
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  intent?: string;
  extras?: Record<string, string>;
  value?: string;
}

/**
 * External attachment metadata (no server-side file storage in v1).
 */
export interface NtfyAttachment {
  name: string;
  type?: string;
  size?: number;
  expires?: number;
  url: string;
}

/**
 * Canonical ntfy wire message format.
 */
export interface NtfyMessage {
  id: string;
  time: number;
  expires?: number;
  event: NtfyEvent;
  topic: string;
  title?: string;
  message?: string;
  priority?: NtfyPriority;
  tags?: string[];
  click?: string;
  icon?: string;
  actions?: NtfyAction[];
  attachment?: NtfyAttachment;
  content_type?: "text/markdown";
  sequence_id?: string;
}

/**
 * Input for programmatic / Service Binding RPC publishing.
 */
export interface NtfyPublishInput {
  message?: string;
  title?: string;
  priority?: NtfyPriority | "min" | "low" | "default" | "high" | "max" | "urgent";
  tags?: string[];
  click?: string;
  icon?: string;
  attach?: string;
  filename?: string;
  actions?: Array<Omit<NtfyAction, "id"> & { id?: string }>;
  markdown?: boolean;
  delay?: string | number;
  cache?: boolean;
  sequence_id?: string;
}

/**
 * Subscriber message filter criteria.
 */
export interface NtfyFilters {
  id?: string;
  message?: string;
  title?: string;
  priorities?: number[];
  tags?: string[];
}

/**
 * Cursor marker for replaying cached messages.
 */
export type SinceMarker =
  | { kind: "all" }
  | { kind: "none" }
  | { kind: "latest" }
  | { kind: "id"; id: string }
  | { kind: "time"; unixSec: number };

/**
 * Configuration options for message caching, scheduling, and limits.
 */
export interface NtfyTopicConfig {
  /** How long cached messages are kept in SQLite (seconds). Default: 12 hours (43200). */
  cacheDurationSec?: number;
  /** Minimum delay for scheduled messages (seconds). Default: 10. */
  minDelaySec?: number;
  /** Maximum delay for scheduled messages (seconds). Default: 3 days (259200). */
  maxDelaySec?: number;
  /** Maximum message body size in bytes. Default: 4096. */
  maxMessageBytes?: number;
}

/**
 * Configuration for upstream poll-request wakeups (required for official iOS App Store app instant push).
 */
export interface NtfyUpstreamConfig {
  /** Public base URL of this ntfy-do instance, e.g. "https://ntfy.deschutesheights.org" */
  baseUrl: string;
  /** Upstream ntfy server for iOS poll-request wakeups, e.g. "https://ntfy.sh" */
  upstreamBaseUrl: string;
  /** Optional Bearer token for higher rate limits on the upstream server */
  upstreamAccessToken?: string;
}

/**
 * Minimum Worker environment required by ntfy-do.
 */
export interface NtfyEnv {
  NTFY_TOPIC: DurableObjectNamespace<NtfyTopic>;
  NTFY_BASE_URL?: string;
  NTFY_UPSTREAM_BASE_URL?: string;
  NTFY_UPSTREAM_ACCESS_TOKEN?: string;
}

/**
 * Parsed credentials from Authorization header or ?auth= query parameter.
 */
export type NtfyCredentials =
  | { type: "none" }
  | { type: "bearer"; token: string }
  | { type: "basic"; username: string; password: string };

export type NtfyPermission = "read" | "write";

/**
 * Context passed to custom authorization callbacks.
 */
export interface NtfyAuthContext<Env extends NtfyEnv = NtfyEnv> {
  request: Request;
  topics: string[];
  permission: NtfyPermission;
  credentials: NtfyCredentials;
  env: Env;
}

export type NtfyAuthResult =
  | { allowed: true; identity?: string }
  | { allowed: false; status: 401 | 403; error: string };

export type NtfyAuthorizeFn<Env extends NtfyEnv = NtfyEnv> = (
  ctx: NtfyAuthContext<Env>
) => NtfyAuthResult | Promise<NtfyAuthResult>;

/**
 * Options for createNtfyHandler / createNtfyWorker.
 */
export interface NtfyWorkerOptions<Env extends NtfyEnv = NtfyEnv> {
  /** Custom or static authorization callback. Defaults to allowing all requests when omitted. */
  authorize?: NtfyAuthorizeFn<Env>;
  /** Message caching, delay, and size configuration. */
  topicConfig?: NtfyTopicConfig;
  /** Value for Access-Control-Allow-Origin header. Default: "*". */
  corsOrigin?: string;
  /** Optional upstream poll-request relay configuration for official iOS app push wakeups. */
  upstream?: NtfyUpstreamConfig;
}
