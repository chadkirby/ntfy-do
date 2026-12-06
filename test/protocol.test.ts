import { describe, expect, it, vi } from "vitest";
import {
  NtfyHttpError,
  buildPublishMessage,
  computeTopicHash,
  createStaticAuth,
  decodeMimeHeader,
  forwardPollRequest,
  generateMessageId,
  isValidMessageId,
  isValidTopic,
  matchesFilters,
  parseActions,
  parseCredentials,
  parseDelay,
  parseDurationSec,
  parseFilters,
  parsePriority,
  parsePublishRequest,
  parseSince,
  resolveUpstreamConfig,
} from "../src/index.js";
import type { NtfyEnv, NtfyMessage } from "../src/index.js";

function toBase64Url(str: string): string {
  return btoa(str).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

describe("protocol unit tests", () => {
  it("validates topics and message IDs", () => {
    expect(isValidTopic("hoa-alerts_1")).toBe(true);
    expect(isValidTopic("")).toBe(false);
    expect(isValidTopic("bad/topic")).toBe(false);
    expect(isValidTopic("a".repeat(65))).toBe(false);

    const id = generateMessageId();
    expect(id).toHaveLength(12);
    expect(isValidMessageId(id)).toBe(true);
    expect(isValidMessageId("short")).toBe(false);
    expect(isValidMessageId("abc_def_1234")).toBe(false);
  });

  it("parses priorities", () => {
    expect(parsePriority(1)).toBe(1);
    expect(parsePriority("min")).toBe(1);
    expect(parsePriority("low")).toBe(2);
    expect(parsePriority("default")).toBe(3);
    expect(parsePriority("high")).toBe(4);
    expect(parsePriority("urgent")).toBe(5);
    expect(parsePriority("MAX")).toBe(5);
    expect(() => parsePriority("6")).toThrow(NtfyHttpError);
    expect(() => parsePriority("critical")).toThrow(NtfyHttpError);
  });

  it("parses Go-style durations", () => {
    expect(parseDurationSec("30s")).toBe(30);
    expect(parseDurationSec("10m")).toBe(600);
    expect(parseDurationSec("2h")).toBe(7200);
    expect(parseDurationSec("1d")).toBe(86400);
    expect(parseDurationSec("1h30m15s")).toBe(5415);
    expect(parseDurationSec("")).toBeNull();
    expect(parseDurationSec("invalid")).toBeNull();
  });

  it("parses Delay values (duration, unix timestamp, ISO-8601) and enforces bounds", () => {
    const nowMs = 1_700_000_000_000;
    const nowSec = 1_700_000_000;

    expect(parseDelay("30s", nowMs)).toBe(nowSec + 30);
    expect(parseDelay(String(nowSec + 120), nowMs)).toBe(nowSec + 120);

    const iso = new Date((nowSec + 3600) * 1000).toISOString();
    expect(parseDelay(iso, nowMs)).toBe(nowSec + 3600);

    // Too small (< 10s default)
    expect(() => parseDelay("5s", nowMs)).toThrow(NtfyHttpError);
    // Too large (> 3d default)
    expect(() => parseDelay("10d", nowMs)).toThrow(NtfyHttpError);
    // Unparseable
    expect(() => parseDelay("not-a-delay", nowMs)).toThrow(NtfyHttpError);
  });

  it("parses since markers", () => {
    const nowMs = 1_700_000_000_000;
    expect(parseSince(null, true)).toEqual({ kind: "all" });
    expect(parseSince(null, false)).toEqual({ kind: "none" });
    expect(parseSince("all", false)).toEqual({ kind: "all" });
    expect(parseSince("none", true)).toEqual({ kind: "none" });
    expect(parseSince("latest", false)).toEqual({ kind: "latest" });
    expect(parseSince("AbCdEf123456", false)).toEqual({
      kind: "id",
      id: "AbCdEf123456",
    });
    expect(parseSince("1699999000", false)).toEqual({
      kind: "time",
      unixSec: 1699999000,
    });
    expect(parseSince("10m", false, nowMs)).toEqual({
      kind: "time",
      unixSec: 1_700_000_000 - 600,
    });
    expect(() => parseSince("bogus", false)).toThrow(NtfyHttpError);
  });

  it("ignores the RFC 9218 Priority request header that clients add on their own", () => {
    const url = new URL("https://ntfy.example.com/alerts/json?poll=1&since=all");
    for (const value of ["u=3, i", "u=3,i", "u=0", "u=1, 2"]) {
      expect(parseFilters(url, new Headers({ Priority: value }))).toEqual({});
    }
    // A real ntfy priority in the same header still filters,
    expect(parseFilters(url, new Headers({ Priority: "high" }))).toEqual({
      priorities: [4],
    });
    // and an RFC 9218 value falls through to X-Priority or the query string.
    expect(
      parseFilters(url, new Headers({ Priority: "u=3, i", "X-Priority": "5" }))
    ).toEqual({ priorities: [5] });
    expect(
      parseFilters(
        new URL("https://ntfy.example.com/alerts/json?poll=1&priority=2"),
        new Headers({ Priority: "u=3, i" })
      )
    ).toEqual({ priorities: [2] });
  });

  it("publishes with the default priority when the Priority header is an RFC 9218 hint", async () => {
    const parsed = await parsePublishRequest(
      new Request("https://ntfy.example.com/alerts", {
        method: "POST",
        headers: { Priority: "u=3, i" },
        body: "hello",
      }),
      "alerts"
    );
    expect(parsed.message.priority).toBeUndefined();
  });

  it("parses and evaluates query filters", () => {
    const url = new URL(
      "https://ntfy.example.com/alerts/ws?title=deploy&priority=4,5&tags=prod,web"
    );
    const filters = parseFilters(url, new Headers());
    expect(filters).toEqual({
      title: "deploy",
      priorities: [4, 5],
      tags: ["prod", "web"],
    });

    const matching: NtfyMessage = {
      id: "AbCdEf123456",
      time: 1000,
      event: "message",
      topic: "alerts",
      title: "Production Deployment Complete",
      message: "v1.2.3 live",
      priority: 4,
      tags: ["prod", "web", "ship"],
    };
    expect(matchesFilters(matching, filters)).toBe(true);
    expect(
      matchesFilters({ ...matching, priority: 3 }, filters)
    ).toBe(false);
    expect(
      matchesFilters({ ...matching, tags: ["prod"] }, filters)
    ).toBe(false);

    // Control events always pass filters
    const openMsg: NtfyMessage = {
      id: "ZyXwVu654321",
      time: 1000,
      event: "open",
      topic: "alerts",
    };
    expect(matchesFilters(openMsg, filters)).toBe(true);

    // Priority filter defaults missing priority to 3
    const defaultPrioMsg: NtfyMessage = {
      id: "111111222222",
      time: 1000,
      event: "message",
      topic: "alerts",
      message: "hi",
    };
    expect(matchesFilters(defaultPrioMsg, { priorities: [3] })).toBe(true);
  });

  it("parses simple and JSON action buttons", () => {
    const simple = parseActions(
      "view, Open Dashboard, https://example.com; http, Retry, https://api.example.com/retry, method=POST, clear=true"
    );
    expect(simple).toHaveLength(2);
    expect(simple[0]).toMatchObject({
      action: "view",
      label: "Open Dashboard",
      url: "https://example.com",
    });
    expect(simple[1]).toMatchObject({
      action: "http",
      label: "Retry",
      url: "https://api.example.com/retry",
      method: "POST",
      clear: true,
    });

    const json = parseActions(
      JSON.stringify([
        { action: "copy", label: "Copy Code", value: "123456" },
      ])
    );
    expect(json).toHaveLength(1);
    expect(json[0]).toMatchObject({
      action: "copy",
      label: "Copy Code",
      value: "123456",
    });

    const simpleCopy = parseActions("copy, Copy Code, 123456");
    expect(simpleCopy).toHaveLength(1);
    expect(simpleCopy[0]).toMatchObject({
      action: "copy",
      label: "Copy Code",
      value: "123456",
    });

    expect(() => parseActions("[null]")).toThrow(NtfyHttpError);
    expect(() => parseActions("[[]]")).toThrow(NtfyHttpError);
    expect(() => parseActions('["view"]')).toThrow(NtfyHttpError);
    expect(() =>
      parseActions(
        "view, A, https://a.com; view, B, https://b.com; view, C, https://c.com; view, D, https://d.com"
      )
    ).toThrow(NtfyHttpError);
  });

  it("parses POST /<topic>, POST / JSON, GET /<topic>/publish, and enforces limits", async () => {
    const postReq = new Request("https://ntfy.example.com/alerts", {
      method: "POST",
      headers: {
        Title: "Server Down",
        Priority: "urgent",
        Tags: "warning,server",
        Markdown: "yes",
      },
      body: "**CPU** at 100%",
    });
    const parsedPost = await parsePublishRequest(postReq, "alerts");
    expect(parsedPost.topic).toBe("alerts");
    expect(parsedPost.cache).toBe(true);
    expect(parsedPost.delayed).toBe(false);
    expect(parsedPost.message).toMatchObject({
      topic: "alerts",
      title: "Server Down",
      priority: 5,
      tags: ["warning", "server"],
      content_type: "text/markdown",
      message: "**CPU** at 100%",
    });

    const jsonReq = new Request("https://ntfy.example.com/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topic: "todos",
        title: "Reminder",
        message: "Buy milk",
        priority: 4,
        tags: ["shopping"],
      }),
    });
    const parsedJson = await parsePublishRequest(jsonReq, null);
    expect(parsedJson.message).toMatchObject({
      topic: "todos",
      title: "Reminder",
      message: "Buy milk",
      priority: 4,
      tags: ["shopping"],
    });

    const getEmptyReq = new Request(
      "https://ntfy.example.com/doorbell/publish?title=Front+Door",
      { method: "GET" }
    );
    const parsedGet = await parsePublishRequest(getEmptyReq, "doorbell");
    expect(parsedGet.message.message).toBe("triggered");
    expect(parsedGet.message.title).toBe("Front Door");

    const badDelayNoCache = new Request("https://ntfy.example.com/alerts", {
      method: "POST",
      headers: { Delay: "30s", Cache: "no" },
      body: "hi",
    });
    await expect(
      parsePublishRequest(badDelayNoCache, "alerts")
    ).rejects.toThrow(NtfyHttpError);

    const oversized = new Request("https://ntfy.example.com/alerts", {
      method: "POST",
      body: "x".repeat(5000),
    });
    await expect(
      parsePublishRequest(oversized, "alerts")
    ).rejects.toThrow(NtfyHttpError);
  });

  it("parses Bearer, Basic, Basic :token, and ?auth= base64url credentials", () => {
    expect(
      parseCredentials(new Request("https://ntfy.example.com/t"))
    ).toEqual({ type: "none" });

    expect(
      parseCredentials(
        new Request("https://ntfy.example.com/t", {
          headers: { Authorization: "Bearer tk_secret123" },
        })
      )
    ).toEqual({ type: "bearer", token: "tk_secret123" });

    expect(
      parseCredentials(
        new Request("https://ntfy.example.com/t", {
          headers: { Authorization: `Basic ${btoa("alice:pw123")}` },
        })
      )
    ).toEqual({ type: "basic", username: "alice", password: "pw123" });

    // Basic with empty username -> Bearer token
    expect(
      parseCredentials(
        new Request("https://ntfy.example.com/t", {
          headers: { Authorization: `Basic ${btoa(":tk_basic_token")}` },
        })
      )
    ).toEqual({ type: "bearer", token: "tk_basic_token" });

    // ?auth= base64url
    const authParam = toBase64Url("Bearer tk_ws_query");
    expect(
      parseCredentials(
        new Request(`https://ntfy.example.com/t/ws?auth=${authParam}`)
      )
    ).toEqual({ type: "bearer", token: "tk_ws_query" });
  });

  it("enforces createStaticAuth rules and topic wildcards", async () => {
    const auth = createStaticAuth({
      tokens: [
        { token: "pub-tok", topics: ["hoa-*"], access: "write-only", label: "hoa-pub" },
        { token: "sub-tok", topics: ["hoa-alerts"], access: "read-only" },
        { token: "open-tok" },
      ],
      users: [{ username: "admin", password: "pw", topics: ["*"] }],
      defaultAccess: "deny",
    });

    const dummyEnv = {} as NtfyEnv;

    const unauth = await auth({
      request: new Request("https://ntfy.example.com/hoa-alerts"),
      topics: ["hoa-alerts"],
      permission: "read",
      credentials: { type: "none" },
      env: dummyEnv,
    });
    expect(unauth).toEqual({ allowed: false, status: 401, error: "unauthorized" });

    const wrongToken = await auth({
      request: new Request("https://ntfy.example.com/hoa-alerts"),
      topics: ["hoa-alerts"],
      permission: "write",
      credentials: { type: "bearer", token: "bogus-tok" },
      env: dummyEnv,
    });
    expect(wrongToken).toEqual({
      allowed: false,
      status: 401,
      error: "invalid credentials",
    });

    const unknownUser = await auth({
      request: new Request("https://ntfy.example.com/hoa-alerts"),
      topics: ["hoa-alerts"],
      permission: "read",
      credentials: { type: "basic", username: "nobody", password: "pw" },
      env: dummyEnv,
    });
    expect(unknownUser).toEqual({
      allowed: false,
      status: 401,
      error: "invalid credentials",
    });

    const wrongPassword = await auth({
      request: new Request("https://ntfy.example.com/hoa-alerts"),
      topics: ["hoa-alerts"],
      permission: "read",
      credentials: { type: "basic", username: "admin", password: "wrong" },
      env: dummyEnv,
    });
    expect(wrongPassword).toEqual({
      allowed: false,
      status: 401,
      error: "invalid credentials",
    });

    const pubAllowed = await auth({
      request: new Request("https://ntfy.example.com/hoa-alerts"),
      topics: ["hoa-alerts"],
      permission: "write",
      credentials: { type: "bearer", token: "pub-tok" },
      env: dummyEnv,
    });
    expect(pubAllowed).toEqual({ allowed: true, identity: "hoa-pub" });

    const defaultLabelAllowed = await auth({
      request: new Request("https://ntfy.example.com/any-topic"),
      topics: ["any-topic"],
      permission: "read",
      credentials: { type: "bearer", token: "open-tok" },
      env: dummyEnv,
    });
    expect(defaultLabelAllowed).toEqual({ allowed: true, identity: "token" });

    const pubWrongTopic = await auth({
      request: new Request("https://ntfy.example.com/other"),
      topics: ["other"],
      permission: "write",
      credentials: { type: "bearer", token: "pub-tok" },
      env: dummyEnv,
    });
    expect(pubWrongTopic).toEqual({ allowed: false, status: 403, error: "forbidden" });

    const pubReadDenied = await auth({
      request: new Request("https://ntfy.example.com/hoa-alerts"),
      topics: ["hoa-alerts"],
      permission: "read",
      credentials: { type: "bearer", token: "pub-tok" },
      env: dummyEnv,
    });
    expect(pubReadDenied).toEqual({ allowed: false, status: 403, error: "forbidden" });

    const adminAllowed = await auth({
      request: new Request("https://ntfy.example.com/anything"),
      topics: ["anything"],
      permission: "read",
      credentials: { type: "basic", username: "admin", password: "pw" },
      env: dummyEnv,
    });
    expect(adminAllowed).toEqual({ allowed: true, identity: "admin" });
  });

  it("computes SHA-256 topic hashes and resolves upstream config", async () => {
    const hashA = await computeTopicHash(
      "https://ntfy.example.com",
      "mytopic"
    );
    const hashB = await computeTopicHash(
      "https://ntfy.example.com/",
      "mytopic"
    );
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    expect(hashA).toBe(hashB);

    const rawDigest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode("https://ntfy.example.com/mytopic")
    );
    const expectedHex = [...new Uint8Array(rawDigest)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(hashA).toBe(expectedHex);

    expect(resolveUpstreamConfig(undefined, {} as NtfyEnv)).toBeUndefined();
    expect(
      resolveUpstreamConfig(undefined, {
        NTFY_BASE_URL: "https://ntfy.example.com/",
        NTFY_UPSTREAM_BASE_URL: "https://ntfy.sh/",
        NTFY_UPSTREAM_ACCESS_TOKEN: "tk_env",
      } as NtfyEnv)
    ).toEqual({
      baseUrl: "https://ntfy.example.com",
      upstreamBaseUrl: "https://ntfy.sh",
      upstreamAccessToken: "tk_env",
    });

    expect(
      resolveUpstreamConfig(
        {
          baseUrl: "https://custom.example.com",
          upstreamBaseUrl: "https://ntfy.sh",
        },
        {
          NTFY_BASE_URL: "https://env.example.com",
          NTFY_UPSTREAM_BASE_URL: "https://ntfy.sh",
        } as NtfyEnv
      )
    ).toEqual({
      baseUrl: "https://custom.example.com",
      upstreamBaseUrl: "https://ntfy.sh",
    });
  });

  it("forwards poll requests with expected headers and swallows upstream errors", async () => {
    const msg: NtfyMessage = {
      id: "AbCdEf123456",
      time: 1_700_000_000,
      event: "message",
      topic: "mytopic",
      message: "secret body",
    };

    const calls: Array<{ url: string; init: RequestInit }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response("", { status: 200 });
    });

    await forwardPollRequest(
      msg,
      {
        baseUrl: "https://ntfy.example.com",
        upstreamBaseUrl: "https://ntfy.sh",
        upstreamAccessToken: "tk_secret",
      },
      mockFetch as unknown as typeof fetch
    );

    const expectedHash = await computeTopicHash(
      "https://ntfy.example.com",
      "mytopic"
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://ntfy.sh/${expectedHash}`);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.body).toBe("");
    expect(calls[0]!.init.headers).toMatchObject({
      "User-Agent": "ntfy-do/0.1.0",
      "X-Poll-ID": "AbCdEf123456",
      Authorization: "Bearer tk_secret",
    });

    // Without token + 429 response + network error must not throw
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const rateLimitedFetch = vi.fn(async () => new Response("", { status: 429 }));
      await expect(
        forwardPollRequest(
          msg,
          {
            baseUrl: "https://ntfy.example.com",
            upstreamBaseUrl: "https://ntfy.sh",
          },
          rateLimitedFetch as unknown as typeof fetch
        )
      ).resolves.toBeUndefined();

      const brokenFetch = vi.fn(async () => {
        throw new Error("network down");
      });
      await expect(
        forwardPollRequest(
          msg,
          {
            baseUrl: "https://ntfy.example.com",
            upstreamBaseUrl: "https://ntfy.sh",
          },
          brokenFetch as unknown as typeof fetch
        )
      ).resolves.toBeUndefined();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("decodes RFC 2047 MIME headers and strips NUL bytes", async () => {
    expect(decodeMimeHeader("Plain ASCII")).toBe("Plain ASCII");
    expect(decodeMimeHeader("=?utf-8?q?Hello_World!?=")).toBe("Hello World!");
    expect(decodeMimeHeader("=?UTF-8?Q?Caf=C3=A9_Alert?= =?UTF-8?B?IPCfmqg=?=")).toBe(
      "Café Alert 🚨"
    );
    expect(decodeMimeHeader("Prefix =?iso-8859-1?Q?Caf=E9?= Suffix")).toBe(
      "Prefix Café Suffix"
    );
    // Malformed encoded-words stay untouched
    expect(decodeMimeHeader("=?utf-8?q?bad=ZZ?= ok")).toBe(
      "=?utf-8?q?bad=ZZ?= ok"
    );
    expect(decodeMimeHeader("=?unknown?b?SGk=?=")).toBe("=?unknown?b?SGk=?=");

    // Base64 encoded UTF-8 Title header on publish + NUL byte stripping
    const b64Utf8 = (s: string) => {
      const bytes = new TextEncoder().encode(s);
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      return btoa(bin);
    };
    const parsed = await parsePublishRequest(
      new Request("https://ntfy.example.com/alerts", {
        method: "POST",
        headers: {
          Title: `=?utf-8?B?${b64Utf8("🚨 Gate Alert")}?=`,
          Tags: "=?utf-8?q?hoa,alert?=",
        },
        body: "Gate\0 opened",
      }),
      "alerts"
    );
    expect(parsed.message.title).toBe("🚨 Gate Alert");
    expect(parsed.message.tags).toEqual(["hoa", "alert"]);
    expect(parsed.message.message).toBe("Gate opened");

    const built = buildPublishMessage("alerts", {
      title: "Bad\0Title",
      message: "Hello\0World",
      tags: ["a\0b", "\0"],
    });
    expect(built.message.title).toBe("BadTitle");
    expect(built.message.message).toBe("HelloWorld");
    expect(built.message.tags).toEqual(["ab"]);
  });
});
