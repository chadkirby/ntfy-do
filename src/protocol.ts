import { NtfyHttpError } from "./errors.js";
import type {
  NtfyAction,
  NtfyFilters,
  NtfyMessage,
  NtfyPriority,
  NtfyPublishInput,
  NtfyTopicConfig,
  SinceMarker,
} from "./types.js";

const ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const TOPIC_REGEX = /^[-_A-Za-z0-9]{1,64}$/;
const MESSAGE_ID_REGEX = /^[A-Za-z0-9]{12}$/;
const SEQUENCE_ID_REGEX = /^[-_A-Za-z0-9]{1,64}$/;
const HTTP_URL_REGEX = /^https?:\/\/.+/i;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", {
  fatal: false,
  ignoreBOM: false,
});
const utf8FatalDecoder = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: false,
});

function stripNul(value: string): string {
  return value.replaceAll("\0", "");
}

const ENCODED_WORD_REGEX = /=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g;

function decodeEncodedWord(
  charset: string,
  encoding: string,
  encodedText: string
): string | null {
  const normCharset = charset.trim().toLowerCase();
  const normEncoding = encoding.trim().toUpperCase();

  let bytes: Uint8Array;
  if (normEncoding === "B") {
    try {
      const binary = atob(encodedText);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
    } catch {
      return null;
    }
  } else if (normEncoding === "Q") {
    const out: number[] = [];
    for (let i = 0; i < encodedText.length; i++) {
      const ch = encodedText[i]!;
      if (ch === "_") {
        out.push(0x20);
      } else if (ch === "=") {
        const hex = encodedText.slice(i + 1, i + 3);
        if (!/^[0-9A-Fa-f]{2}$/.test(hex)) {
          return null;
        }
        out.push(Number.parseInt(hex, 16));
        i += 2;
      } else {
        out.push(encodedText.charCodeAt(i) & 0xff);
      }
    }
    bytes = new Uint8Array(out);
  } else {
    return null;
  }

  if (
    normCharset === "utf-8" ||
    normCharset === "utf8" ||
    normCharset === "us-ascii" ||
    normCharset === "ascii"
  ) {
    try {
      return utf8FatalDecoder.decode(bytes);
    } catch {
      return null;
    }
  }
  if (
    normCharset === "iso-8859-1" ||
    normCharset === "latin1" ||
    normCharset === "latin-1"
  ) {
    return Array.from(bytes, (b) => String.fromCharCode(b)).join("");
  }
  return null;
}

/**
 * Decodes RFC 2047 MIME encoded-words (e.g. `=?utf-8?q?Hello_World?=`),
 * preserving invalid sequences unchanged and collapsing linear whitespace between adjacent decoded words.
 */
export function decodeMimeHeader(value: string): string {
  if (!value.includes("=?")) return value;

  ENCODED_WORD_REGEX.lastIndex = 0;
  let result = "";
  let lastIndex = 0;
  let lastWasDecoded = false;
  let match: RegExpExecArray | null;

  while ((match = ENCODED_WORD_REGEX.exec(value)) !== null) {
    const gap = value.slice(lastIndex, match.index);
    const decoded = decodeEncodedWord(match[1]!, match[2]!, match[3]!);
    if (decoded !== null) {
      if (!(lastWasDecoded && /^[ \t\r\n]+$/.test(gap))) {
        result += gap;
      }
      result += decoded;
      lastWasDecoded = true;
    } else {
      result += gap + match[0];
      lastWasDecoded = false;
    }
    lastIndex = match.index + match[0].length;
  }

  result += value.slice(lastIndex);
  return result;
}

export const DEFAULT_TOPIC_CONFIG: Required<NtfyTopicConfig> = {
  cacheDurationSec: 12 * 60 * 60, // 12 hours
  minDelaySec: 10,
  maxDelaySec: 3 * 24 * 60 * 60, // 3 days
  maxMessageBytes: 4096,
};

const PRIORITY_ALIASES: Record<string, NtfyPriority> = {
  "1": 1,
  min: 1,
  "2": 2,
  low: 2,
  "3": 3,
  default: 3,
  "4": 4,
  high: 4,
  "5": 5,
  max: 5,
  urgent: 5,
};

const DURATION_UNITS_SEC: Record<string, number> = {
  s: 1,
  sec: 1,
  secs: 1,
  second: 1,
  seconds: 1,
  m: 60,
  min: 60,
  mins: 60,
  minute: 60,
  minutes: 60,
  h: 3600,
  hr: 3600,
  hrs: 3600,
  hour: 3600,
  hours: 3600,
  d: 86400,
  day: 86400,
  days: 86400,
};

function randomAlphanumeric(length: number): string {
  // Rejection sampling avoids modulo bias across the 62-char alphabet (248 = 62 * 4).
  const maxValid = 248;
  const out: string[] = [];
  const buf = new Uint8Array(length * 2);
  while (out.length < length) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && out.length < length; i++) {
      const byte = buf[i]!;
      if (byte < maxValid) {
        out.push(ALPHANUMERIC[byte % ALPHANUMERIC.length]!);
      }
    }
  }
  return out.join("");
}

/**
 * Generates a 12-character alphanumeric ntfy message ID using CSPRNG.
 */
export function generateMessageId(): string {
  return randomAlphanumeric(12);
}

/**
 * Checks if a topic name conforms to ntfy topic rules (1-64 URL-safe chars).
 */
export function isValidTopic(topic: string): boolean {
  return TOPIC_REGEX.test(topic);
}

/**
 * Checks if a string is a valid 12-character alphanumeric message ID.
 */
export function isValidMessageId(id: string): boolean {
  return MESSAGE_ID_REGEX.test(id);
}

/**
 * Parses an ntfy priority string or number into 1..5.
 */
export function parsePriority(value: string | number): NtfyPriority {
  const key = String(value).trim().toLowerCase();
  const mapped = PRIORITY_ALIASES[key];
  if (!mapped) {
    throw new NtfyHttpError(400, 40007, `invalid priority: ${value}`);
  }
  return mapped;
}

/**
 * Parses Go/ntfy-style duration strings (e.g. "30s", "10m", "2h", "1d", "1h30m") into seconds.
 * Returns null if the string is not a valid positive duration.
 */
export function parseDurationSec(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;

  const tokenRegex = /(\d+(?:\.\d+)?)\s*([a-z]+)/g;
  let total = 0;
  let matchedLength = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(trimmed)) !== null) {
    // Reject gaps/garbage between tokens
    const prefixGap = trimmed.slice(matchedLength, match.index);
    if (prefixGap.trim().length > 0) return null;
    matchedLength = match.index + match[0].length;

    const amount = Number(match[1]);
    const unit = DURATION_UNITS_SEC[match[2]!];
    if (!Number.isFinite(amount) || amount < 0 || !unit) {
      return null;
    }
    total += amount * unit;
  }

  if (matchedLength === 0 || trimmed.slice(matchedLength).trim().length > 0) {
    return null;
  }
  return Math.round(total);
}

// Numeric values below 1e9 are treated as relative seconds (programmatic RPC);
// larger numbers and digit-only strings are Unix timestamps in seconds.
function resolveDelayTargetSec(
  raw: string | number,
  nowSec: number
): number | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null;
    return raw < 1_000_000_000 ? nowSec + Math.round(raw) : Math.round(raw);
  }
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  const dur = parseDurationSec(trimmed);
  if (dur !== null) {
    return nowSec + dur;
  }
  const parsedDate = Date.parse(trimmed);
  return Number.isNaN(parsedDate) ? null : Math.floor(parsedDate / 1000);
}

/**
 * Parses a Delay / At / In value into a future Unix timestamp in seconds.
 */
export function parseDelay(
  raw: string | number,
  nowMs = Date.now(),
  minDelaySec = DEFAULT_TOPIC_CONFIG.minDelaySec,
  maxDelaySec = DEFAULT_TOPIC_CONFIG.maxDelaySec
): number {
  const nowSec = Math.floor(nowMs / 1000);
  const targetSec = resolveDelayTargetSec(raw, nowSec);

  if (targetSec === null || !Number.isFinite(targetSec)) {
    throw new NtfyHttpError(400, 40004, `cannot parse delay: ${raw}`);
  }
  if (targetSec < nowSec + minDelaySec) {
    throw new NtfyHttpError(
      400,
      40005,
      `delay must be at least ${minDelaySec} seconds in the future`
    );
  }
  if (targetSec > nowSec + maxDelaySec) {
    throw new NtfyHttpError(
      400,
      40006,
      `delay cannot exceed ${maxDelaySec} seconds in the future`
    );
  }
  return targetSec;
}

/**
 * Parses a ?since= / X-Since parameter matching ntfy semantics.
 */
export function parseSince(
  raw: string | null | undefined,
  poll: boolean,
  nowMs = Date.now()
): SinceMarker {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return poll ? { kind: "all" } : { kind: "none" };
  }
  const lower = trimmed.toLowerCase();
  if (lower === "all") return { kind: "all" };
  if (lower === "none") return { kind: "none" };
  if (lower === "latest") return { kind: "latest" };

  if (isValidMessageId(trimmed)) {
    return { kind: "id", id: trimmed };
  }
  if (/^\d+$/.test(trimmed)) {
    return { kind: "time", unixSec: Number.parseInt(trimmed, 10) };
  }
  const dur = parseDurationSec(trimmed);
  if (dur !== null) {
    return { kind: "time", unixSec: Math.floor(nowMs / 1000) - dur };
  }
  throw new NtfyHttpError(400, 40008, `invalid since parameter: ${raw}`);
}

/**
 * Matches the HTTP `Priority` request header from RFC 9218 (e.g. `u=3, i`), which
 * Apple's networking stack, browsers, and Cloudflare add on their own. It is not an
 * ntfy priority, so it is skipped and the lookup falls through to `x-priority`,
 * `prio`, `p`, or the query string. Same pattern as the ntfy server.
 */
const RFC9218_PRIORITY = /^u=\d,\s*(i|\d)$|^u=\d$/;

function readParam(
  url: URL,
  headers: Headers,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const raw = headers.get(name);
    if (raw === null) continue;
    const h = decodeMimeHeader(raw).trim();
    if (!h) continue;
    if (name.toLowerCase() === "priority" && RFC9218_PRIORITY.test(h)) continue;
    return h;
  }
  for (const name of names) {
    const q = url.searchParams.get(name);
    if (q !== null && q !== "") return q.trim();
  }
  return undefined;
}

export function parseBoolParam(
  value: string | undefined,
  defaultValue: boolean
): boolean {
  if (value === undefined) return defaultValue;
  const lower = value.trim().toLowerCase();
  if (lower === "1" || lower === "true" || lower === "yes") return true;
  if (lower === "0" || lower === "false" || lower === "no") return false;
  return defaultValue;
}

export function parsePollParam(url: URL, headers?: Headers): boolean {
  const raw = headers
    ? readParam(url, headers, "x-poll", "poll", "po")
    : (url.searchParams.get("poll") ??
        url.searchParams.get("po") ??
        url.searchParams.get("x-poll") ??
        undefined);
  return parseBoolParam(raw, false);
}

export interface SubscribeParams {
  poll: boolean;
  scheduled: boolean;
  since: SinceMarker;
  filters: NtfyFilters;
}

/**
 * Parses subscription query and header parameters (poll, scheduled, since, filters).
 */
export function parseSubscribeParams(
  url: URL,
  headers: Headers
): SubscribeParams {
  const poll = parsePollParam(url, headers);
  const scheduled = parseBoolParam(
    readParam(url, headers, "x-scheduled", "scheduled", "sched"),
    false
  );
  const sinceRaw = readParam(url, headers, "x-since", "since", "si");
  const since = parseSince(sinceRaw, poll);
  const filters = parseFilters(url, headers);
  return { poll, scheduled, since, filters };
}

/**
 * Parses query/header filters (?id=, ?message=, ?title=, ?priority=, ?tags=).
 */
export function parseFilters(url: URL, headers: Headers): NtfyFilters {
  const id = readParam(url, headers, "x-id", "id");
  const message = readParam(url, headers, "x-message", "message", "m");
  const title = readParam(url, headers, "x-title", "title", "t");
  const tagsRaw = readParam(url, headers, "x-tags", "tags", "tag", "ta");
  const prioRaw = readParam(url, headers, "x-priority", "priority", "prio", "p");

  const tags = tagsRaw
    ? tagsRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  const priorities = prioRaw
    ? prioRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((p) => parsePriority(p))
    : undefined;

  return {
    ...(id ? { id } : {}),
    ...(message ? { message } : {}),
    ...(title ? { title } : {}),
    ...(priorities && priorities.length > 0 ? { priorities } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
  };
}

/**
 * Evaluates whether a message passes subscriber filters.
 * Control events (open, keepalive) always pass.
 */
export function matchesFilters(msg: NtfyMessage, filters?: NtfyFilters): boolean {
  if (!filters) return true;
  if (msg.event === "open" || msg.event === "keepalive") {
    return true;
  }
  if (filters.id && msg.id !== filters.id) {
    return false;
  }
  if (
    filters.message &&
    !(msg.message ?? "").toLowerCase().includes(filters.message.toLowerCase())
  ) {
    return false;
  }
  if (
    filters.title &&
    !(msg.title ?? "").toLowerCase().includes(filters.title.toLowerCase())
  ) {
    return false;
  }
  if (filters.priorities && filters.priorities.length > 0) {
    const msgPriority = msg.priority ?? 3;
    if (!filters.priorities.includes(msgPriority)) {
      return false;
    }
  }
  if (filters.tags && filters.tags.length > 0) {
    const msgTags = msg.tags ?? [];
    for (const tag of filters.tags) {
      if (!msgTags.includes(tag)) return false;
    }
  }
  return true;
}

function normalizeActions(rawActions: readonly unknown[]): NtfyAction[] {
  if (rawActions.length > 3) {
    throw new NtfyHttpError(400, 40014, "at most 3 actions are allowed");
  }
  return rawActions.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new NtfyHttpError(400, 40014, "each action must be an object");
    }
    const item = entry as Record<string, unknown>;
    const actionType = String(item.action ?? "")
      .trim()
      .toLowerCase();
    if (
      actionType !== "view" &&
      actionType !== "broadcast" &&
      actionType !== "http" &&
      actionType !== "copy"
    ) {
      throw new NtfyHttpError(400, 40014, `invalid action type: ${actionType}`);
    }
    const label = String(item.label ?? "").trim();
    if (!label) {
      throw new NtfyHttpError(400, 40014, "action label is required");
    }
    const action: NtfyAction = {
      id:
        typeof item.id === "string" && item.id.trim()
          ? item.id.trim()
          : randomAlphanumeric(10),
      action: actionType,
      label,
    };
    if (typeof item.clear === "boolean") action.clear = item.clear;
    if (typeof item.url === "string" && item.url) action.url = item.url;
    if (typeof item.method === "string" && item.method) action.method = item.method;
    if (item.headers && typeof item.headers === "object") {
      action.headers = item.headers as Record<string, string>;
    }
    if (typeof item.body === "string") action.body = item.body;
    if (typeof item.intent === "string" && item.intent) action.intent = item.intent;
    if (item.extras && typeof item.extras === "object") {
      action.extras = item.extras as Record<string, string>;
    }
    if (typeof item.value === "string") action.value = item.value;
    return action;
  });
}

function parseSimpleActions(raw: string): NtfyAction[] {
  const parts = raw
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean);
  const parsed: Array<Record<string, unknown>> = parts.map((part) => {
    const tokens = part.split(",").map((t) => t.trim());
    const obj: Record<string, unknown> = {};
    const headers: Record<string, string> = {};
    const extras: Record<string, string> = {};
    let positionalIndex = 0;

    for (const token of tokens) {
      if (!token) continue;
      const eqIdx = token.indexOf("=");
      if (eqIdx > 0 && /^[-.\w]+$/.test(token.slice(0, eqIdx).trim())) {
        const key = token.slice(0, eqIdx).trim().toLowerCase();
        const val = token.slice(eqIdx + 1).trim();
        if (key.startsWith("headers.")) {
          headers[key.slice("headers.".length)] = val;
        } else if (key.startsWith("extras.")) {
          extras[key.slice("extras.".length)] = val;
        } else if (key === "clear") {
          obj.clear = parseBoolParam(val, false);
        } else {
          obj[key] = val;
        }
        continue;
      }

      if (positionalIndex === 0) obj.action = token;
      else if (positionalIndex === 1) obj.label = token;
      else if (positionalIndex === 2) {
        const key =
          String(obj.action ?? "").toLowerCase() === "copy" ? "value" : "url";
        obj[key] = token;
      }
      positionalIndex++;
    }

    if (Object.keys(headers).length > 0) obj.headers = headers;
    if (Object.keys(extras).length > 0) obj.extras = extras;
    return obj;
  });

  return normalizeActions(parsed);
}

/**
 * Parses ntfy actions from either a JSON array string or ntfy simple format.
 */
export function parseActions(raw: string): NtfyAction[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new NtfyHttpError(400, 40014, "invalid actions JSON");
    }
    if (!Array.isArray(parsed)) {
      throw new NtfyHttpError(400, 40014, "actions JSON must be an array");
    }
    return normalizeActions(parsed);
  }
  return parseSimpleActions(trimmed);
}

export interface ParsedPublish {
  topic: string;
  message: NtfyMessage;
  cache: boolean;
  delayed: boolean;
}

/**
 * Builds and validates an NtfyMessage from structured input (used by HTTP JSON & RPC publish).
 */
export function buildPublishMessage(
  topic: string,
  input: NtfyPublishInput,
  config?: NtfyTopicConfig,
  nowMs = Date.now()
): ParsedPublish {
  if (!isValidTopic(topic)) {
    throw new NtfyHttpError(400, 40001, `invalid topic name: ${topic}`);
  }
  const merged = { ...DEFAULT_TOPIC_CONFIG, ...config };
  const cache = input.cache ?? true;
  const nowSec = Math.floor(nowMs / 1000);

  let deliverySec = nowSec;
  let delayed = false;
  if (input.delay !== undefined && input.delay !== "") {
    if (!cache) {
      throw new NtfyHttpError(
        400,
        40003,
        "cannot disable caching for delayed messages"
      );
    }
    deliverySec = parseDelay(
      input.delay,
      nowMs,
      merged.minDelaySec,
      merged.maxDelaySec
    );
    delayed = true;
  }

  const rawBodyText =
    input.message !== undefined && input.message !== ""
      ? stripNul(input.message)
      : "triggered";
  const bodyText = rawBodyText || "triggered";
  const byteLen = textEncoder.encode(bodyText).byteLength;
  if (byteLen > merged.maxMessageBytes) {
    throw new NtfyHttpError(
      413,
      41301,
      `message body exceeds limit of ${merged.maxMessageBytes} bytes`
    );
  }

  const id = generateMessageId();
  if (input.sequence_id && !SEQUENCE_ID_REGEX.test(input.sequence_id)) {
    throw new NtfyHttpError(400, 40015, "invalid sequence_id");
  }

  const cleanTitle = input.title ? stripNul(input.title) : undefined;
  const cleanTags = input.tags
    ?.map((t) => stripNul(t))
    .filter((t) => t.length > 0);
  const cleanClick = input.click ? stripNul(input.click) : undefined;
  const cleanIcon = input.icon ? stripNul(input.icon) : undefined;

  const msg: NtfyMessage = {
    id,
    time: deliverySec,
    ...(cache ? { expires: deliverySec + merged.cacheDurationSec } : {}),
    event: "message",
    topic,
    ...(cleanTitle ? { title: cleanTitle } : {}),
    message: bodyText,
    ...(input.priority !== undefined
      ? { priority: parsePriority(input.priority) }
      : {}),
    ...(cleanTags && cleanTags.length > 0 ? { tags: cleanTags } : {}),
    ...(cleanClick ? { click: validateHttpUrl(cleanClick, "click") } : {}),
    ...(cleanIcon ? { icon: validateHttpUrl(cleanIcon, "icon") } : {}),
    ...(input.actions && input.actions.length > 0
      ? { actions: normalizeActions(input.actions) }
      : {}),
    ...(input.markdown ? { content_type: "text/markdown" } : {}),
    ...(input.sequence_id ? { sequence_id: input.sequence_id } : {}),
  };

  if (input.attach) {
    const cleanAttach = stripNul(input.attach);
    const url = validateHttpUrl(cleanAttach, "attach");
    const cleanFilename = input.filename ? stripNul(input.filename) : undefined;
    const derivedName =
      cleanFilename || deriveFilenameFromUrl(url) || "attachment";
    msg.attachment = { name: derivedName, url };
  }

  return { topic, message: msg, cache, delayed };
}

function validateHttpUrl(raw: string, field: string): string {
  if (!HTTP_URL_REGEX.test(raw)) {
    throw new NtfyHttpError(400, 40010, `invalid ${field} URL`);
  }
  return raw;
}

function deriveFilenameFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const segment = parsed.pathname.split("/").filter(Boolean).pop();
    return segment ?? "";
  } catch {
    return "";
  }
}

/**
 * Parses an HTTP publish request (POST/PUT /<topic>, GET /<topic>/publish, or POST/PUT / with JSON body).
 */
export async function parsePublishRequest(
  request: Request,
  topicFromPath: string | null,
  config?: NtfyTopicConfig,
  nowMs = Date.now(),
  parsedUrl?: URL
): Promise<ParsedPublish> {
  const url = parsedUrl ?? new URL(request.url);
  const headers = request.headers;
  const merged = { ...DEFAULT_TOPIC_CONFIG, ...config };

  // Root JSON publish: POST / or PUT /
  if (topicFromPath === null) {
    let rawBody: string;
    try {
      rawBody = await readBodyWithLimit(request, merged.maxMessageBytes * 4);
    } catch (err) {
      if (err instanceof NtfyHttpError) throw err;
      throw new NtfyHttpError(400, 40009, "failed to read request body");
    }

    let json: Record<string, unknown>;
    try {
      json = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      throw new NtfyHttpError(400, 40009, "invalid JSON request body");
    }
    if (!json || typeof json !== "object" || typeof json.topic !== "string") {
      throw new NtfyHttpError(400, 40001, "missing or invalid topic in JSON body");
    }

    const input: NtfyPublishInput = {
      message: typeof json.message === "string" ? json.message : undefined,
      title: typeof json.title === "string" ? json.title : undefined,
      priority:
        typeof json.priority === "number" || typeof json.priority === "string"
          ? (json.priority as NtfyPublishInput["priority"])
          : undefined,
      tags: Array.isArray(json.tags) ? json.tags.map(String) : undefined,
      click: typeof json.click === "string" ? json.click : undefined,
      icon: typeof json.icon === "string" ? json.icon : undefined,
      attach: typeof json.attach === "string" ? json.attach : undefined,
      filename: typeof json.filename === "string" ? json.filename : undefined,
      actions: Array.isArray(json.actions)
        ? (json.actions as NtfyPublishInput["actions"])
        : undefined,
      markdown: typeof json.markdown === "boolean" ? json.markdown : undefined,
      delay:
        typeof json.delay === "string" || typeof json.delay === "number"
          ? json.delay
          : undefined,
      cache:
        typeof json.cache === "boolean"
          ? json.cache
          : typeof json.cache === "string"
            ? parseBoolParam(json.cache, true)
            : undefined,
      sequence_id:
        typeof json.sequence_id === "string" ? json.sequence_id : undefined,
    };

    return buildPublishMessage(json.topic, input, merged, nowMs);
  }

  // Topic-scoped publish: POST/PUT /<topic> or GET /<topic>/publish
  if (!isValidTopic(topicFromPath)) {
    throw new NtfyHttpError(400, 40001, `invalid topic name: ${topicFromPath}`);
  }

  let bodyText = "";
  if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
    try {
      bodyText = (await readBodyWithLimit(request, merged.maxMessageBytes)).trim();
    } catch (err) {
      if (err instanceof NtfyHttpError) throw err;
      throw new NtfyHttpError(400, 40009, "failed to read request body");
    }
  }

  const msgParam = readParam(url, headers, "x-message", "message", "m");
  const message =
    bodyText ||
    (msgParam !== undefined ? msgParam.replaceAll("\\n", "\n") : undefined);

  const title = readParam(url, headers, "x-title", "title", "t");
  const priorityRaw = readParam(url, headers, "x-priority", "priority", "prio", "p");
  const tagsRaw = readParam(url, headers, "x-tags", "tags", "tag", "ta");
  const click = readParam(url, headers, "x-click", "click");
  const icon = readParam(url, headers, "x-icon", "icon");
  const attach = readParam(url, headers, "x-attach", "attach", "a");
  const filename = readParam(url, headers, "x-filename", "filename", "file", "f");
  const actionsRaw = readParam(url, headers, "x-actions", "actions", "action");
  const delayRaw = readParam(
    url,
    headers,
    "x-delay",
    "delay",
    "x-at",
    "at",
    "x-in",
    "in"
  );
  const cacheRaw = readParam(url, headers, "x-cache", "cache");
  const markdownRaw = readParam(url, headers, "x-markdown", "markdown", "md");
  const contentType = headers.get("content-type")?.toLowerCase() ?? "";
  const markdown =
    parseBoolParam(markdownRaw, false) || contentType.includes("text/markdown");
  const sequenceId = readParam(url, headers, "x-sequence-id", "sequence-id", "sid");

  if (filename && !attach) {
    throw new NtfyHttpError(
      501,
      50101,
      "binary file attachments are not supported in v1; pass an external URL via Attach header"
    );
  }

  const actions = actionsRaw ? parseActions(actionsRaw) : undefined;
  const tags = tagsRaw
    ? tagsRaw
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
    : undefined;

  const input: NtfyPublishInput = {
    message,
    title,
    priority: priorityRaw
      ? parsePriority(priorityRaw)
      : undefined,
    tags,
    click,
    icon,
    attach,
    filename,
    actions,
    markdown,
    delay: delayRaw,
    cache: parseBoolParam(cacheRaw, true),
    sequence_id: sequenceId,
  };

  return buildPublishMessage(topicFromPath, input, merged, nowMs);
}

async function readBodyWithLimit(
  request: Request,
  maxBytes: number
): Promise<string> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore stream cancellation failures on overflow
          }
          throw new NtfyHttpError(
            413,
            41301,
            `request body exceeds limit of ${maxBytes} bytes`
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) return "";
  if (chunks.length === 1) return textDecoder.decode(chunks[0]);

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return textDecoder.decode(combined);
}
