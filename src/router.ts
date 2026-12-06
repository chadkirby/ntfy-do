import { WorkerEntrypoint } from "cloudflare:workers";
import { parseCredentials } from "./auth.js";
import { NtfyHttpError, corsHeaders, jsonResponse } from "./errors.js";
import {
  buildPublishMessage,
  isValidTopic,
  parsePollParam,
  parsePublishRequest,
  parseSince,
  parseSubscribeParams,
} from "./protocol.js";
import type {
  NtfyAuthorizeFn,
  NtfyEnv,
  NtfyFilters,
  NtfyMessage,
  NtfyPermission,
  NtfyPublishInput,
  NtfyWorkerOptions,
} from "./types.js";

function parseTopicList(rawSegment: string): string[] {
  const parts = rawSegment
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new NtfyHttpError(400, 40001, "missing topic name");
  }
  const unique = [...new Set(parts)];
  for (const topic of unique) {
    if (!isValidTopic(topic)) {
      throw new NtfyHttpError(400, 40001, `invalid topic name: ${topic}`);
    }
  }
  return unique;
}

async function enforceAuth<Env extends NtfyEnv>(
  authorize: NtfyAuthorizeFn<Env> | undefined,
  request: Request,
  env: Env,
  topics: string[],
  permission: NtfyPermission,
  url?: URL
): Promise<void> {
  if (!authorize) return;
  const credentials = parseCredentials(request, url);
  const result = await authorize({
    request,
    topics,
    permission,
    credentials,
    env,
  });
  if (!result.allowed) {
    const code = result.status === 401 ? 40101 : 40301;
    throw new NtfyHttpError(result.status, code, result.error);
  }
}

/**
 * Creates a fetch handler implementing the ntfy HTTP + WebSocket Durable Object router.
 */
export function createNtfyHandler<Env extends NtfyEnv = NtfyEnv>(
  options: NtfyWorkerOptions<Env> = {}
): (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response> {
  const corsOrigin = options.corsOrigin ?? "*";

  async function publishToTopic(
    topicSegment: string,
    request: Request,
    env: Env,
    url: URL
  ): Promise<Response> {
    if (!isValidTopic(topicSegment)) {
      throw new NtfyHttpError(
        400,
        40001,
        `invalid topic name: ${topicSegment}`
      );
    }
    await enforceAuth(
      options.authorize,
      request,
      env,
      [topicSegment],
      "write",
      url
    );
    const parsed = await parsePublishRequest(
      request,
      topicSegment,
      options.topicConfig,
      undefined,
      url
    );
    const stub = env.NTFY_TOPIC.getByName(topicSegment);
    const saved = await stub.publishMessage(parsed.message, {
      cache: parsed.cache,
      delayed: parsed.delayed,
      upstream: options.upstream,
    });
    return jsonResponse(saved, 200, corsOrigin);
  }

  return async (
    request: Request,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<Response> => {
    let pathname = "<invalid-url>";
    try {
      const method = request.method.toUpperCase();
      const url = new URL(request.url);
      pathname = url.pathname;

      if (method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: corsHeaders(corsOrigin),
        });
      }

      if (method === "GET" && pathname === "/v1/health") {
        return jsonResponse({ healthy: true }, 200, corsOrigin);
      }

      // Root JSON publish: POST / or PUT /
      if ((method === "POST" || method === "PUT") && pathname === "/") {
        const parsed = await parsePublishRequest(
          request,
          null,
          options.topicConfig,
          undefined,
          url
        );
        await enforceAuth(
          options.authorize,
          request,
          env,
          [parsed.topic],
          "write",
          url
        );
        const stub = env.NTFY_TOPIC.getByName(parsed.topic);
        const saved = await stub.publishMessage(parsed.message, {
          cache: parsed.cache,
          delayed: parsed.delayed,
          upstream: options.upstream,
        });
        return jsonResponse(saved, 200, corsOrigin);
      }

      const segments = pathname.split("/").filter(Boolean);
      if (segments.length === 0) {
        throw new NtfyHttpError(404, 40401, "not found");
      }

      const topicSegment = segments[0]!;
      const actionSegment = segments[1]?.toLowerCase();

      // Single-segment topic publish: POST /<topic> or PUT /<topic>
      if (
        segments.length === 1 &&
        (method === "POST" || method === "PUT")
      ) {
        return await publishToTopic(topicSegment, request, env, url);
      }

      // Two-segment topic actions: /<topic>/<action>
      if (segments.length !== 2 || !actionSegment) {
        throw new NtfyHttpError(404, 40401, "not found");
      }

      // GET /<topic>/publish | /send | /trigger
      if (
        method === "GET" &&
        (actionSegment === "publish" ||
          actionSegment === "send" ||
          actionSegment === "trigger")
      ) {
        return await publishToTopic(topicSegment, request, env, url);
      }

      // GET /<topics>/auth
      if (method === "GET" && actionSegment === "auth") {
        const topics = parseTopicList(topicSegment);
        await enforceAuth(options.authorize, request, env, topics, "read", url);
        return jsonResponse({ success: true }, 200, corsOrigin);
      }

      // GET /<topic>/ws
      if (method === "GET" && actionSegment === "ws") {
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
          throw new NtfyHttpError(
            400,
            40019,
            "WebSocket upgrade header missing"
          );
        }
        if (topicSegment.includes(",")) {
          throw new NtfyHttpError(
            400,
            40020,
            "multi-topic WebSocket subscriptions are not supported; open one /<topic>/ws connection per topic"
          );
        }
        if (!isValidTopic(topicSegment)) {
          throw new NtfyHttpError(
            400,
            40001,
            `invalid topic name: ${topicSegment}`
          );
        }
        await enforceAuth(
          options.authorize,
          request,
          env,
          [topicSegment],
          "read",
          url
        );
        // Validate query params before delegating to the Durable Object
        parseSubscribeParams(url, request.headers);

        const stub = env.NTFY_TOPIC.getByName(topicSegment);
        return await stub.fetch(request);
      }

      // GET /<topics>/json
      if (method === "GET" && actionSegment === "json") {
        const topics = parseTopicList(topicSegment);
        if (!parsePollParam(url, request.headers)) {
          throw new NtfyHttpError(
            501,
            50102,
            "long-lived JSON streaming is disabled to avoid isolate billing; use /<topic>/ws or /<topic>/json?poll=1"
          );
        }

        await enforceAuth(options.authorize, request, env, topics, "read", url);
        const { scheduled, since, filters } = parseSubscribeParams(
          url,
          request.headers
        );

        const perTopic = await Promise.all(
          topics.map((topic) =>
            env.NTFY_TOPIC.getByName(topic).pollMessages({
              since,
              scheduled,
              filters,
            })
          )
        );

        const merged =
          perTopic.length === 1
            ? perTopic[0]!
            : perTopic.flat().sort((a, b) => a.time - b.time);
        const body =
          merged.map((m) => JSON.stringify(m)).join("\n") +
          (merged.length > 0 ? "\n" : "");
        return new Response(body, {
          status: 200,
          headers: {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            ...corsHeaders(corsOrigin),
          },
        });
      }

      // Disabled SSE / raw streams
      if (
        method === "GET" &&
        (actionSegment === "sse" || actionSegment === "raw")
      ) {
        throw new NtfyHttpError(
          501,
          50102,
          "SSE and raw HTTP streams are disabled; use /<topic>/ws or /<topic>/json?poll=1"
        );
      }

      throw new NtfyHttpError(404, 40401, "not found");
    } catch (err) {
      const status = err instanceof NtfyHttpError ? err.status : 500;
      const code = err instanceof NtfyHttpError ? err.code : 50000;
      const message =
        err instanceof Error ? err.message : "internal server error";
      console.warn(
        JSON.stringify({
          event: "ntfy_http_error",
          method: request.method,
          path: pathname,
          status,
          code,
          error: message,
        })
      );
      if (err instanceof NtfyHttpError) {
        return err.toResponse(corsOrigin);
      }
      return new NtfyHttpError(500, 50000, message).toResponse(corsOrigin);
    }
  };
}

export interface NtfyWorkerInstance<Env extends NtfyEnv = NtfyEnv> {
  fetch(request: Request): Promise<Response>;
  publish(topic: string, input: NtfyPublishInput): Promise<NtfyMessage>;
  poll(
    topic: string,
    opts?: { since?: string; scheduled?: boolean; filters?: NtfyFilters }
  ): Promise<NtfyMessage[]>;
}

export interface NtfyWorkerClass<Env extends NtfyEnv = NtfyEnv> {
  new (ctx: ExecutionContext, env: Env): NtfyWorkerInstance<Env>;
}

/**
 * Creates a Cloudflare WorkerEntrypoint subclass exposing HTTP/WS fetch() plus RPC publish() and poll() for Service Bindings.
 */
export function createNtfyWorker<Env extends NtfyEnv = NtfyEnv>(
  options: NtfyWorkerOptions<Env> = {}
): NtfyWorkerClass<Env> {
  const handler = createNtfyHandler<Env>(options);

  class NtfyWorker extends WorkerEntrypoint<Env> implements NtfyWorkerInstance<Env> {
    override async fetch(request: Request): Promise<Response> {
      return handler(request, this.env, this.ctx);
    }

    async publish(
      topic: string,
      input: NtfyPublishInput
    ): Promise<NtfyMessage> {
      const parsed = buildPublishMessage(topic, input, options.topicConfig);
      const stub = this.env.NTFY_TOPIC.getByName(parsed.topic);
      return stub.publishMessage(parsed.message, {
        cache: parsed.cache,
        delayed: parsed.delayed,
        upstream: options.upstream,
      });
    }

    async poll(
      topic: string,
      opts: { since?: string; scheduled?: boolean; filters?: NtfyFilters } = {}
    ): Promise<NtfyMessage[]> {
      if (!isValidTopic(topic)) {
        throw new NtfyHttpError(400, 40001, `invalid topic name: ${topic}`);
      }
      const since = parseSince(opts.since, true);
      const stub = this.env.NTFY_TOPIC.getByName(topic);
      return stub.pollMessages({
        since,
        scheduled: opts.scheduled ?? false,
        filters: opts.filters,
      });
    }
  }

  return NtfyWorker as unknown as NtfyWorkerClass<Env>;
}
