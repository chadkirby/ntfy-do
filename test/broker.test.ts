import {
  SELF,
  createExecutionContext,
  env,
  runDurableObjectAlarm,
  waitOnExecutionContext,
} from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeTopicHash,
  createNtfyHandler,
  createStaticAuth,
  type NtfyMessage,
} from "../src/index.js";

const openSockets: WebSocket[] = [];

function trackSocket(ws: WebSocket): WebSocket {
  openSockets.push(ws);
  return ws;
}

afterEach(() => {
  while (openSockets.length > 0) {
    const ws = openSockets.pop()!;
    try {
      ws.close();
    } catch {
      // Ignore already closed
    }
  }
});

async function connectWs(path: string, headers?: HeadersInit): Promise<{
  ws: WebSocket;
  messages: NtfyMessage[];
  waitForCount: (count: number, timeoutMs?: number) => Promise<NtfyMessage[]>;
  waitForClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
}> {
  const resp = await SELF.fetch(`https://ntfy.example.com${path}`, {
    headers: { Upgrade: "websocket", ...headers },
  });
  expect(resp.status).toBe(101);
  const ws = resp.webSocket;
  if (!ws) throw new Error("Missing webSocket on 101 response");
  trackSocket(ws);

  const messages: NtfyMessage[] = [];
  const listeners: Array<() => void> = [];
  let closeInfo: { code: number; reason: string } | null = null;
  const closeListeners: Array<() => void> = [];

  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      try {
        messages.push(JSON.parse(event.data) as NtfyMessage);
        for (const fn of listeners.splice(0)) fn();
      } catch {
        // Ignore non-JSON frames like "pong"
      }
    }
  });

  ws.addEventListener("close", (event) => {
    closeInfo = { code: event.code, reason: event.reason };
    for (const fn of closeListeners.splice(0)) fn();
  });

  ws.accept();

  const waitForCount = (count: number, timeoutMs = 2000) =>
    new Promise<NtfyMessage[]>((resolve, reject) => {
      if (messages.length >= count) {
        resolve(messages);
        return;
      }
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for ${count} WS messages (got ${messages.length})`
          )
        );
      }, timeoutMs);
      const check = () => {
        if (messages.length >= count) {
          clearTimeout(timer);
          resolve(messages);
        } else {
          listeners.push(check);
        }
      };
      listeners.push(check);
    });

  const waitForClose = (timeoutMs = 2000) =>
    new Promise<{ code: number; reason: string }>((resolve, reject) => {
      if (closeInfo) {
        resolve(closeInfo);
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for WebSocket close"));
      }, timeoutMs);
      closeListeners.push(() => {
        clearTimeout(timer);
        resolve(closeInfo!);
      });
    });

  return { ws, messages, waitForCount, waitForClose };
}

async function readNdjson(resp: Response): Promise<NtfyMessage[]> {
  const text = new TextDecoder().decode(await resp.arrayBuffer());
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as NtfyMessage);
}

async function callHandler(
  handler: ReturnType<typeof createNtfyHandler>,
  url: string,
  init?: RequestInit
): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await handler(new Request(url, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

describe("ntfy-do broker integration tests", () => {
  it("handles health check and CORS preflight", async () => {
    const health = await SELF.fetch("https://ntfy.example.com/v1/health");
    expect(health.status).toBe(200);
    expect(health.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await health.json()).toEqual({ healthy: true });

    const preflight = await SELF.fetch("https://ntfy.example.com/alerts", {
      method: "OPTIONS",
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain(
      "POST"
    );
  });

  it("publishes via POST /topic, PUT /topic, POST / JSON, GET /topic/publish, and RPC", async () => {
    const r1 = await SELF.fetch("https://ntfy.example.com/pub-test", {
      method: "POST",
      headers: { Title: "Via POST", Priority: "4", Tags: "ops" },
      body: "post body",
    });
    expect(r1.status).toBe(200);
    const m1 = (await r1.json()) as NtfyMessage;
    expect(m1).toMatchObject({
      topic: "pub-test",
      event: "message",
      title: "Via POST",
      priority: 4,
      tags: ["ops"],
      message: "post body",
    });

    const r2 = await SELF.fetch("https://ntfy.example.com/pub-test", {
      method: "PUT",
      body: "put body",
    });
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as NtfyMessage).message).toBe("put body");

    const r3 = await SELF.fetch("https://ntfy.example.com/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topic: "pub-test",
        title: "Via JSON",
        message: "json body",
      }),
    });
    expect(r3.status).toBe(200);
    expect(((await r3.json()) as NtfyMessage).title).toBe("Via JSON");

    const r4 = await SELF.fetch(
      "https://ntfy.example.com/pub-test/publish?message=via+get&title=GET"
    );
    expect(r4.status).toBe(200);
    expect(((await r4.json()) as NtfyMessage).message).toBe("via get");

    // Direct RPC publish via WorkerEntrypoint
    const rpcMsg = await (
      exports.default as unknown as {
        publish: (
          topic: string,
          input: { title: string; message: string; priority: "high" }
        ) => Promise<NtfyMessage>;
      }
    ).publish("pub-test", {
      title: "Via RPC",
      message: "rpc body",
      priority: "high",
    });
    expect(rpcMsg).toMatchObject({
      topic: "pub-test",
      title: "Via RPC",
      message: "rpc body",
      priority: 4,
    });

    const pollResp = await SELF.fetch(
      "https://ntfy.example.com/pub-test/json?poll=1"
    );
    expect(pollResp.status).toBe(200);
    const polled = await readNdjson(pollResp);
    expect(polled.map((m) => m.message)).toEqual([
      "post body",
      "put body",
      "json body",
      "via get",
      "rpc body",
    ]);
  });

  it("streams live messages over WebSocket with filters and replays via ?since=", async () => {
    // Seed 2 messages first
    const r1 = await SELF.fetch("https://ntfy.example.com/ws-topic", {
      method: "POST",
      headers: { Title: "Deploy", Priority: "3", Tags: "ci" },
      body: "first",
    });
    const m1 = (await r1.json()) as NtfyMessage;

    const r2 = await SELF.fetch("https://ntfy.example.com/ws-topic", {
      method: "POST",
      headers: { Title: "Deploy", Priority: "5", Tags: "prod,urgent" },
      body: "second",
    });
    const m2 = (await r2.json()) as NtfyMessage;

    // Connect filtered live WebSocket (?since=none by default)
    const live = await connectWs(
      "/ws-topic/ws?priority=4,5&tags=prod&title=deploy"
    );
    const initial = await live.waitForCount(1);
    expect(initial[0]).toMatchObject({ event: "open", topic: "ws-topic" });

    // Low priority message should be filtered out
    await SELF.fetch("https://ntfy.example.com/ws-topic", {
      method: "POST",
      headers: { Title: "Deploy", Priority: "2", Tags: "prod" },
      body: "ignored-low",
    });

    // High priority matching message should be delivered
    await SELF.fetch("https://ntfy.example.com/ws-topic", {
      method: "POST",
      headers: { Title: "Deploy Alert", Priority: "5", Tags: "prod,alert" },
      body: "delivered-high",
    });

    const afterLive = await live.waitForCount(2);
    expect(afterLive).toHaveLength(2);
    expect(afterLive[1]).toMatchObject({
      event: "message",
      message: "delivered-high",
    });

    // Replay since=all
    const allWs = await connectWs("/ws-topic/ws?since=all");
    const allMsgs = await allWs.waitForCount(5); // open + 4 messages
    expect(allMsgs.slice(1).map((m) => m.message)).toEqual([
      "first",
      "second",
      "ignored-low",
      "delivered-high",
    ]);

    // Replay since=<m1.id>
    const idWs = await connectWs(`/ws-topic/ws?since=${m1.id}`);
    const idMsgs = await idWs.waitForCount(4); // open + m2, ignored-low, delivered-high
    expect(idMsgs[1]!.id).toBe(m2.id);

    // Replay since=latest
    const latestWs = await connectWs("/ws-topic/ws?since=latest");
    const latestMsgs = await latestWs.waitForCount(2); // open + latest
    expect(latestMsgs[1]!.message).toBe("delivered-high");

    // Replay since=10m
    const durWs = await connectWs("/ws-topic/ws?since=10m");
    const durMsgs = await durWs.waitForCount(5);
    expect(durMsgs.slice(1)).toHaveLength(4);

    // WebSocket ?poll=1 replays and closes
    const pollWs = await connectWs("/ws-topic/ws?poll=1");
    const closed = await pollWs.waitForClose();
    expect(closed.code).toBe(1000);
    expect(pollWs.messages.map((m) => m.message)).toEqual([
      "first",
      "second",
      "ignored-low",
      "delivered-high",
    ]);
  });

  it("supports multi-topic ?poll=1 and disables SSE, raw, and non-poll JSON streams", async () => {
    await SELF.fetch("https://ntfy.example.com/alpha", {
      method: "POST",
      body: "from-alpha",
    });
    await SELF.fetch("https://ntfy.example.com/beta", {
      method: "POST",
      body: "from-beta",
    });

    const multi = await SELF.fetch(
      "https://ntfy.example.com/alpha,beta/json?poll=1"
    );
    expect(multi.status).toBe(200);
    const msgs = await readNdjson(multi);
    expect(msgs.map((m) => m.message)).toEqual(["from-alpha", "from-beta"]);

    // Topic isolation check
    const alphaOnly = await SELF.fetch(
      "https://ntfy.example.com/alpha/json?poll=1"
    );
    expect((await readNdjson(alphaOnly)).map((m) => m.message)).toEqual([
      "from-alpha",
    ]);

    const sse = await SELF.fetch("https://ntfy.example.com/alpha/sse");
    expect(sse.status).toBe(501);

    const raw = await SELF.fetch("https://ntfy.example.com/alpha/raw");
    expect(raw.status).toBe(501);

    const jsonStream = await SELF.fetch("https://ntfy.example.com/alpha/json");
    expect(jsonStream.status).toBe(501);

    const multiWs = await SELF.fetch("https://ntfy.example.com/alpha,beta/ws", {
      headers: { Upgrade: "websocket" },
    });
    expect(multiWs.status).toBe(400);

    const noUpgradeWs = await SELF.fetch("https://ntfy.example.com/alpha/ws");
    expect(noUpgradeWs.status).toBe(400);
  });

  it("schedules delayed messages via DO Alarms and delivers multiple staggered delays", async () => {
    const live = await connectWs("/delayed-topic/ws");
    await live.waitForCount(1); // open

    const r1 = await SELF.fetch("https://ntfy.example.com/delayed-topic", {
      method: "POST",
      headers: { Delay: "30s" },
      body: "delayed-30s",
    });
    expect(r1.status).toBe(200);

    const r2 = await SELF.fetch("https://ntfy.example.com/delayed-topic", {
      method: "POST",
      headers: { Delay: "120s" },
      body: "delayed-120s",
    });
    expect(r2.status).toBe(200);

    // Not visible in normal poll before due
    const normalPoll = await SELF.fetch(
      "https://ntfy.example.com/delayed-topic/json?poll=1"
    );
    expect(await readNdjson(normalPoll)).toHaveLength(0);

    // Visible with ?scheduled=1
    const schedPoll = await SELF.fetch(
      "https://ntfy.example.com/delayed-topic/json?poll=1&scheduled=1"
    );
    expect((await readNdjson(schedPoll)).map((m) => m.message)).toEqual([
      "delayed-30s",
      "delayed-120s",
    ]);

    const stub = env.NTFY_TOPIC.getByName("delayed-topic");

    // Trigger first alarm -> delivers 30s message and reschedules 120s message
    const ran1 = await runDurableObjectAlarm(stub);
    expect(ran1).toBe(true);
    const after1 = await live.waitForCount(2);
    expect(after1[1]!.message).toBe("delayed-30s");

    const pollAfter1 = await SELF.fetch(
      "https://ntfy.example.com/delayed-topic/json?poll=1"
    );
    expect((await readNdjson(pollAfter1)).map((m) => m.message)).toEqual([
      "delayed-30s",
    ]);

    // Trigger second alarm -> delivers 120s message
    const ran2 = await runDurableObjectAlarm(stub);
    expect(ran2).toBe(true);
    const after2 = await live.waitForCount(3);
    expect(after2[2]!.message).toBe("delayed-120s");

    // No further alarm pending
    const ran3 = await runDurableObjectAlarm(stub);
    expect(ran3).toBe(false);
  });

  it("enforces static and custom authentication across HTTP and WebSockets", async () => {
    const handler = createNtfyHandler({
      authorize: createStaticAuth({
        tokens: [
          { token: "write-secret", topics: ["hoa-*"], access: "write-only" },
          { token: "read-secret", topics: ["hoa-alerts"], access: "read-only" },
        ],
        users: [{ username: "bob", password: "pw", topics: ["*"] }],
        defaultAccess: "deny",
      }),
    });

    // Unauthenticated rejected with 401 + WWW-Authenticate header
    const unauthRes = await callHandler(
      handler,
      "https://ntfy.example.com/hoa-alerts/auth"
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("WWW-Authenticate")).toBe(
      'Basic realm="ntfy-do"'
    );

    // Invalid Bearer token and wrong Basic password rejected with 401
    const badBearerRes = await callHandler(
      handler,
      "https://ntfy.example.com/hoa-alerts/auth",
      { headers: { Authorization: "Bearer invalid-token" } }
    );
    expect(badBearerRes.status).toBe(401);
    expect(badBearerRes.headers.get("WWW-Authenticate")).toBe(
      'Basic realm="ntfy-do"'
    );

    const badPassRes = await callHandler(
      handler,
      "https://ntfy.example.com/hoa-alerts/auth",
      { headers: { Authorization: `Basic ${btoa("bob:wrong")}` } }
    );
    expect(badPassRes.status).toBe(401);

    // write-only token can publish to hoa-alerts, cannot read hoa-alerts, cannot publish to other-topic
    expect(
      (
        await callHandler(handler, "https://ntfy.example.com/hoa-alerts", {
          method: "POST",
          headers: { Authorization: "Bearer write-secret" },
          body: "hello",
        })
      ).status
    ).toBe(200);

    expect(
      (
        await callHandler(handler, "https://ntfy.example.com/other-topic", {
          method: "POST",
          headers: { Authorization: "Bearer write-secret" },
          body: "hello",
        })
      ).status
    ).toBe(403);

    expect(
      (
        await callHandler(handler, "https://ntfy.example.com/hoa-alerts/auth", {
          headers: { Authorization: "Bearer write-secret" },
        })
      ).status
    ).toBe(403);

    // read-only token works on /auth and Basic :token
    expect(
      (
        await callHandler(handler, "https://ntfy.example.com/hoa-alerts/auth", {
          headers: { Authorization: `Basic ${btoa(":read-secret")}` },
        })
      ).status
    ).toBe(200);

    // ?auth= base64url on WebSocket upgrade
    const authParam = btoa("Bearer read-secret")
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
    const wsRes = await callHandler(
      handler,
      `https://ntfy.example.com/hoa-alerts/ws?poll=1&auth=${authParam}`,
      { headers: { Upgrade: "websocket" } }
    );
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket!;
    trackSocket(ws);
    ws.accept();
    ws.close();

    // Basic username/password
    expect(
      (
        await callHandler(
          handler,
          "https://ntfy.example.com/any-topic/json?poll=1",
          {
            headers: { Authorization: `Basic ${btoa("bob:pw")}` },
          }
        )
      ).status
    ).toBe(200);

    // Custom authorize callback
    const customHandler = createNtfyHandler({
      authorize: async ({ request, topics, permission }) => {
        if (
          request.headers.get("X-Custom-Key") === "magic" &&
          topics[0] === "custom-only" &&
          permission === "write"
        ) {
          return { allowed: true, identity: "custom-service" };
        }
        return { allowed: false, status: 403, error: "custom denied" };
      },
    });
    const customOk = await callHandler(
      customHandler,
      "https://ntfy.example.com/custom-only",
      {
        method: "POST",
        headers: { "X-Custom-Key": "magic" },
        body: "ok",
      }
    );
    expect(customOk.status).toBe(200);

    const customDenied = await callHandler(
      customHandler,
      "https://ntfy.example.com/other",
      {
        method: "POST",
        headers: { "X-Custom-Key": "magic" },
        body: "nope",
      }
    );
    expect(customDenied.status).toBe(403);
  });

  it("responds to WebSocket ping with pong via auto-response", async () => {
    const resp = await SELF.fetch("https://ntfy.example.com/ping-topic/ws", {
      headers: { Upgrade: "websocket" },
    });
    expect(resp.status).toBe(101);
    const ws = resp.webSocket!;
    trackSocket(ws);

    const frames: string[] = [];
    const pongPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for pong")), 2000);
      ws.addEventListener("message", (ev) => {
        if (typeof ev.data === "string") {
          frames.push(ev.data);
          if (ev.data === "pong") {
            clearTimeout(timer);
            resolve();
          }
        }
      });
    });

    ws.accept();
    ws.send("ping");
    await pongPromise;
    expect(frames).toContain("pong");
  });

  it("supports iOS NSE ?poll=1&id= and ?poll=1&since= queries and upstream poll-request relay", async () => {
    const expectedHash = await computeTopicHash(
      "https://ntfy.example.com",
      "ios-alerts"
    );
    const upstreamUrl = `https://ntfy.sh/${expectedHash}`;
    const originalFetch = globalThis.fetch.bind(globalThis);
    const captured: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body: string;
    }> = [];

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (reqUrl.startsWith("https://ntfy.sh/")) {
          const headersObj: Record<string, string> = {};
          new Headers(init?.headers).forEach((v, k) => {
            headersObj[k.toLowerCase()] = v;
          });
          captured.push({
            url: reqUrl,
            method: init?.method ?? "GET",
            headers: headersObj,
            body: typeof init?.body === "string" ? init.body : "",
          });
          return new Response("", { status: 200 });
        }
        return originalFetch(input, init);
      });

    try {
      const handler = createNtfyHandler({
        upstream: {
          baseUrl: "https://ntfy.example.com",
          upstreamBaseUrl: "https://ntfy.sh",
          upstreamAccessToken: "tk_up",
        },
      });

      // 1. Immediate publish fires upstream poll request
      const pub1Res = await callHandler(
        handler,
        "https://ntfy.example.com/ios-alerts",
        {
          method: "POST",
          headers: { Title: "Gate Open" },
          body: "First alert",
        }
      );
      expect(pub1Res.status).toBe(200);
      const m1 = (await pub1Res.json()) as NtfyMessage;

      await vi.waitFor(() => {
        expect(captured).toHaveLength(1);
      });
      expect(captured[0]).toMatchObject({
        url: upstreamUrl,
        method: "POST",
        body: "",
        headers: {
          "x-poll-id": m1.id,
          authorization: "Bearer tk_up",
        },
      });

      // Publish a second immediate message and test iOS NSE ?poll=1&id=<m1.id> and ?poll=1&since=<m1.id>
      const pub2Res = await callHandler(
        handler,
        "https://ntfy.example.com/ios-alerts",
        {
          method: "POST",
          body: "Second alert",
        }
      );
      const m2 = (await pub2Res.json()) as NtfyMessage;
      await vi.waitFor(() => {
        expect(captured).toHaveLength(2);
      });

      const pollByIdRes = await callHandler(
        handler,
        `https://ntfy.example.com/ios-alerts/json?poll=1&id=${m1.id}`
      );
      expect(pollByIdRes.status).toBe(200);
      expect((await readNdjson(pollByIdRes)).map((m) => m.id)).toEqual([
        m1.id,
      ]);

      // SQLite id= pushdown combined with since=time, since=<id>, fallback unknown ID, and since=latest
      const pollIdSinceTime = await callHandler(
        handler,
        `https://ntfy.example.com/ios-alerts/json?poll=1&id=${m2.id}&since=10m`
      );
      expect(pollIdSinceTime.status).toBe(200);
      expect((await readNdjson(pollIdSinceTime)).map((m) => m.id)).toEqual([
        m2.id,
      ]);

      const pollIdSinceEarlier = await callHandler(
        handler,
        `https://ntfy.example.com/ios-alerts/json?poll=1&id=${m2.id}&since=${m1.id}`
      );
      expect(pollIdSinceEarlier.status).toBe(200);
      expect((await readNdjson(pollIdSinceEarlier)).map((m) => m.id)).toEqual([
        m2.id,
      ]);

      const pollIdSinceUnknown = await callHandler(
        handler,
        `https://ntfy.example.com/ios-alerts/json?poll=1&id=${m1.id}&since=UnknownId123`
      );
      expect(pollIdSinceUnknown.status).toBe(200);
      expect((await readNdjson(pollIdSinceUnknown)).map((m) => m.id)).toEqual([
        m1.id,
      ]);

      const pollLatestMismatch = await callHandler(
        handler,
        `https://ntfy.example.com/ios-alerts/json?poll=1&id=${m1.id}&since=latest`
      );
      expect(pollLatestMismatch.status).toBe(200);
      expect(await readNdjson(pollLatestMismatch)).toHaveLength(0);

      const pollLatestMatch = await callHandler(
        handler,
        `https://ntfy.example.com/ios-alerts/json?poll=1&id=${m2.id}&since=latest`
      );
      expect(pollLatestMatch.status).toBe(200);
      expect((await readNdjson(pollLatestMatch)).map((m) => m.id)).toEqual([
        m2.id,
      ]);

      const pollSinceRes = await callHandler(
        handler,
        `https://ntfy.example.com/ios-alerts/json?poll=1&since=${m1.id}`
      );
      expect(pollSinceRes.status).toBe(200);
      expect((await readNdjson(pollSinceRes)).map((m) => m.id)).toEqual([
        m2.id,
      ]);

      // 2. Delayed publish does NOT fire upstream until alarm runs
      const delayedRes = await callHandler(
        handler,
        "https://ntfy.example.com/ios-alerts",
        {
          method: "POST",
          headers: { Delay: "30s" },
          body: "Delayed iOS alert",
        }
      );
      expect(delayedRes.status).toBe(200);
      const m3 = (await delayedRes.json()) as NtfyMessage;
      expect(captured).toHaveLength(2);

      const stub = env.NTFY_TOPIC.getByName("ios-alerts");
      const ran = await runDurableObjectAlarm(stub);
      expect(ran).toBe(true);

      await vi.waitFor(() => {
        expect(captured).toHaveLength(3);
      });
      expect(captured[2]).toMatchObject({
        url: upstreamUrl,
        method: "POST",
        headers: {
          "x-poll-id": m3.id,
          authorization: "Bearer tk_up",
        },
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("delivers Cache: no messages to live WebSockets without persisting to SQLite", async () => {
    const live = await connectWs("/nocache-topic/ws");
    await live.waitForCount(1); // open

    const res = await SELF.fetch("https://ntfy.example.com/nocache-topic", {
      method: "POST",
      headers: { Cache: "no" },
      body: "ephemeral-msg",
    });
    expect(res.status).toBe(200);

    const received = await live.waitForCount(2);
    expect(received[1]).toMatchObject({
      event: "message",
      message: "ephemeral-msg",
    });

    const polled = await SELF.fetch(
      "https://ntfy.example.com/nocache-topic/json?poll=1"
    );
    expect(await readNdjson(polled)).toHaveLength(0);
  });

  it("supports X-Poll and X-Scheduled headers on /json and /ws", async () => {
    await SELF.fetch("https://ntfy.example.com/header-poll-topic", {
      method: "POST",
      headers: { Delay: "30s" },
      body: "scheduled-via-header",
    });

    // X-Poll: 1 without X-Scheduled returns empty
    const pollNormal = await SELF.fetch(
      "https://ntfy.example.com/header-poll-topic/json",
      { headers: { "X-Poll": "1" } }
    );
    expect(pollNormal.status).toBe(200);
    expect(await readNdjson(pollNormal)).toHaveLength(0);

    // X-Poll: 1 + X-Scheduled: 1 returns delayed message
    const pollSched = await SELF.fetch(
      "https://ntfy.example.com/header-poll-topic/json",
      { headers: { "X-Poll": "1", "X-Scheduled": "1" } }
    );
    expect(pollSched.status).toBe(200);
    expect((await readNdjson(pollSched)).map((m) => m.message)).toEqual([
      "scheduled-via-header",
    ]);

    // Poll: yes header on WebSocket auto-closes after replay
    const pollWs = await connectWs("/header-poll-topic/ws", {
      Poll: "yes",
      "X-Scheduled": "1",
    });
    const closed = await pollWs.waitForClose();
    expect(closed.code).toBe(1000);
    expect(pollWs.messages.map((m) => m.message)).toEqual([
      "scheduled-via-header",
    ]);
  });

  it("logs structured 4xx/5xx error details without leaking query or Authorization secrets", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const handler = createNtfyHandler({
        authorize: createStaticAuth({
          tokens: [{ token: "super-secret" }],
        }),
      });
      const res = await callHandler(
        handler,
        "https://ntfy.example.com/alerts/json?poll=1&auth=secret-query-token",
        { headers: { Authorization: "Bearer super-secret-header" } }
      );
      expect(res.status).toBe(401);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const logged = String(warnSpy.mock.calls[0]?.[0] ?? "");
      expect(JSON.parse(logged)).toMatchObject({
        event: "ntfy_http_error",
        method: "GET",
        path: "/alerts/json",
        status: 401,
        code: 40101,
      });
      expect(logged).not.toContain("secret-query-token");
      expect(logged).not.toContain("super-secret-header");
    } finally {
      warnSpy.mockRestore();
    }
  });
});
