import { DurableObject } from "cloudflare:workers";
import {
  DEFAULT_TOPIC_CONFIG,
  generateMessageId,
  matchesFilters,
  parseBoolParam,
  parseFilters,
  parseSince,
} from "./protocol.js";
import type {
  NtfyEnv,
  NtfyFilters,
  NtfyMessage,
  NtfyUpstreamConfig,
  SinceMarker,
} from "./types.js";
import { forwardPollRequest, resolveUpstreamConfig } from "./upstream.js";

interface SocketAttachment {
  topic: string;
  filters?: NtfyFilters;
}

interface MessageRow {
  seq: number;
  id: string;
  time: number;
  expires: number;
  published: number;
  payload: string;
  upstream_json: string | null;
}

export class NtfyTopic extends DurableObject<NtfyEnv> {
  constructor(ctx: DurableObjectState, env: NtfyEnv) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS messages (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          time INTEGER NOT NULL,
          expires INTEGER NOT NULL,
          published INTEGER NOT NULL DEFAULT 1,
          payload TEXT NOT NULL,
          upstream_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_messages_published_time
          ON messages (published, time, seq);
        CREATE INDEX IF NOT EXISTS idx_messages_expires
          ON messages (expires);
      `);
      const columns = this.ctx.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(messages)")
        .toArray();
      if (!columns.some((col) => col.name === "upstream_json")) {
        this.ctx.storage.sql.exec(
          "ALTER TABLE messages ADD COLUMN upstream_json TEXT"
        );
      }
    });
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong")
    );
  }

  /**
   * Stores (when cached or delayed) and broadcasts or schedules a message.
   */
  async publishMessage(
    msg: NtfyMessage,
    opts: { cache: boolean; delayed: boolean; upstream?: NtfyUpstreamConfig }
  ): Promise<NtfyMessage> {
    const nowSec = Math.floor(Date.now() / 1000);
    this.pruneExpired(nowSec);

    const expires =
      msg.expires ?? msg.time + DEFAULT_TOPIC_CONFIG.cacheDurationSec;
    const payload = JSON.stringify(msg);
    const upstream = resolveUpstreamConfig(opts.upstream, this.env);

    if (opts.delayed) {
      this.ctx.storage.sql.exec(
        "INSERT INTO messages (id, time, expires, published, payload, upstream_json) VALUES (?, ?, ?, 0, ?, ?)",
        msg.id,
        msg.time,
        expires,
        payload,
        upstream ? JSON.stringify(upstream) : null
      );
      await this.scheduleNextAlarm();
      return msg;
    }

    if (opts.cache) {
      this.ctx.storage.sql.exec(
        "INSERT INTO messages (id, time, expires, published, payload) VALUES (?, ?, ?, 1, ?)",
        msg.id,
        msg.time,
        expires,
        payload
      );
    }

    this.broadcast(msg);
    if (opts.cache && upstream) {
      this.ctx.waitUntil(forwardPollRequest(msg, upstream));
    }
    return msg;
  }

  /**
   * Queries cached messages for this topic using ntfy since/scheduled/filter semantics.
   */
  async pollMessages(opts: {
    since: SinceMarker;
    scheduled: boolean;
    filters?: NtfyFilters;
  }): Promise<NtfyMessage[]> {
    const nowSec = Math.floor(Date.now() / 1000);
    const messages = this.queryMessages(opts.since, opts.scheduled, nowSec);
    if (!opts.filters) return messages;
    return messages.filter((m) => matchesFilters(m, opts.filters));
  }

  /**
   * Handles WebSocket upgrade requests routed to /<topic>/ws.
   */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter(Boolean);
    const topic = segments[0] ?? "";

    const poll = parseBoolParam(
      url.searchParams.get("poll") ??
        url.searchParams.get("po") ??
        url.searchParams.get("x-poll") ??
        undefined,
      false
    );
    const scheduled = parseBoolParam(
      url.searchParams.get("scheduled") ??
        url.searchParams.get("sched") ??
        url.searchParams.get("x-scheduled") ??
        undefined,
      false
    );
    const sinceRaw =
      url.searchParams.get("since") ??
      url.searchParams.get("si") ??
      url.searchParams.get("x-since") ??
      request.headers.get("x-since") ??
      request.headers.get("since");
    const since = parseSince(sinceRaw, poll);
    const filters = parseFilters(url, request.headers);

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);
    const attachment: SocketAttachment = { topic, filters };
    server.serializeAttachment(attachment);

    const nowSec = Math.floor(Date.now() / 1000);
    const backlog = this.queryMessages(since, scheduled, nowSec).filter((m) =>
      matchesFilters(m, filters)
    );

    if (poll) {
      for (const msg of backlog) {
        server.send(JSON.stringify(msg));
      }
      server.close(1000, "poll complete");
    } else {
      const openMsg: NtfyMessage = {
        id: generateMessageId(),
        time: nowSec,
        event: "open",
        topic,
      };
      server.send(JSON.stringify(openMsg));
      for (const msg of backlog) {
        server.send(JSON.stringify(msg));
      }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(
    _ws: WebSocket,
    _message: string | ArrayBuffer
  ): Promise<void> {
    // Subscribers are read-only; "ping" -> "pong" is handled automatically via setWebSocketAutoResponse.
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean
  ): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // Ignore already-closed sockets
    }
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    try {
      ws.close(1011, "websocket error");
    } catch {
      // Ignore already-closed sockets
    }
  }

  /**
   * Delivers scheduled (Delay) messages when the alarm fires and reschedules the next earliest one.
   */
  override async alarm(): Promise<void> {
    const nowSec = Math.floor(Date.now() / 1000);
    const minRow = this.ctx.storage.sql
      .exec<{ min_time: number | null }>(
        "SELECT MIN(time) AS min_time FROM messages WHERE published = 0"
      )
      .one();

    if (minRow.min_time !== null) {
      const cutoffSec = Math.max(nowSec, minRow.min_time);
      const dueRows = this.ctx.storage.sql
        .exec<Pick<MessageRow, "seq" | "payload" | "upstream_json">>(
          "SELECT seq, payload, upstream_json FROM messages WHERE published = 0 AND time <= ? ORDER BY time ASC, seq ASC",
          cutoffSec
        )
        .toArray();

      if (dueRows.length > 0) {
        this.ctx.storage.sql.exec(
          "UPDATE messages SET published = 1 WHERE published = 0 AND time <= ?",
          cutoffSec
        );
        for (const row of dueRows) {
          const msg = JSON.parse(row.payload) as NtfyMessage;
          this.broadcast(msg);
          const storedUpstream = row.upstream_json
            ? (JSON.parse(row.upstream_json) as NtfyUpstreamConfig)
            : undefined;
          const upstream = resolveUpstreamConfig(storedUpstream, this.env);
          if (upstream) {
            this.ctx.waitUntil(forwardPollRequest(msg, upstream));
          }
        }
      }
    }

    this.pruneExpired(nowSec);
    await this.scheduleNextAlarm();
  }

  private pruneExpired(nowSec: number): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM messages WHERE expires <= ?",
      nowSec
    );
  }

  private async scheduleNextAlarm(): Promise<void> {
    const next = this.ctx.storage.sql
      .exec<{ min_time: number | null }>(
        "SELECT MIN(time) AS min_time FROM messages WHERE published = 0"
      )
      .one();
    if (next.min_time !== null) {
      await this.ctx.storage.setAlarm(next.min_time * 1000);
    }
  }

  private broadcast(msg: NtfyMessage): void {
    const serialized = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as SocketAttachment | null;
      if (!matchesFilters(msg, attachment?.filters)) {
        continue;
      }
      try {
        ws.send(serialized);
      } catch {
        try {
          ws.close(1011, "send failed");
        } catch {
          // Ignore closed socket
        }
      }
    }
  }

  private queryMessages(
    since: SinceMarker,
    scheduled: boolean,
    nowSec: number
  ): NtfyMessage[] {
    if (since.kind === "none") {
      return [];
    }

    const publishedClause = scheduled ? "" : " AND published = 1";
    let rows: Array<Pick<MessageRow, "payload">>;

    if (since.kind === "latest") {
      rows = this.ctx.storage.sql
        .exec<Pick<MessageRow, "payload">>(
          `SELECT payload FROM messages WHERE expires > ?${publishedClause} ORDER BY seq DESC LIMIT 1`,
          nowSec
        )
        .toArray();
    } else if (since.kind === "all") {
      rows = this.ctx.storage.sql
        .exec<Pick<MessageRow, "payload">>(
          `SELECT payload FROM messages WHERE expires > ?${publishedClause} ORDER BY time ASC, seq ASC`,
          nowSec
        )
        .toArray();
    } else if (since.kind === "time") {
      rows = this.ctx.storage.sql
        .exec<Pick<MessageRow, "payload">>(
          `SELECT payload FROM messages WHERE expires > ?${publishedClause} AND time >= ? ORDER BY time ASC, seq ASC`,
          nowSec,
          since.unixSec
        )
        .toArray();
    } else {
      // since.kind === "id"
      const target = this.ctx.storage.sql
        .exec<{ seq: number }>(
          "SELECT seq FROM messages WHERE id = ?",
          since.id
        )
        .toArray()[0];

      if (target) {
        rows = this.ctx.storage.sql
          .exec<Pick<MessageRow, "payload">>(
            `SELECT payload FROM messages WHERE expires > ?${publishedClause} AND seq > ? ORDER BY time ASC, seq ASC`,
            nowSec,
            target.seq
          )
          .toArray();
      } else {
        // Fallback when marker ID is unknown/expired: replay all cached messages
        rows = this.ctx.storage.sql
          .exec<Pick<MessageRow, "payload">>(
            `SELECT payload FROM messages WHERE expires > ?${publishedClause} ORDER BY time ASC, seq ASC`,
            nowSec
          )
          .toArray();
      }
    }

    return rows.map((row) => JSON.parse(row.payload) as NtfyMessage);
  }
}
