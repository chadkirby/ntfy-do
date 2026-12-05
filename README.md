# ntfy-do

Serverless [ntfy](https://ntfy.sh)-compatible notification broker built on Cloudflare Durable Objects (SQLite storage, WebSocket Hibernation API, and Alarms).

## Architecture

- **One Durable Object per topic** (`env.NTFY_TOPIC.getByName(topic)`): All publishers and subscribers for a topic route to the same isolated DO instance.
- **WebSocket Hibernation (`/topic/ws`)**: Keeps subscriber sockets open with zero compute billing while idle. Text `"ping"` frames receive automatic `"pong"` responses without waking the DO.
- **SQLite message cache**: Stores published and scheduled notifications inside the DO's embedded SQLite database (`new_sqlite_classes`), supporting `?since=` (`all`, `none`, `latest`, message ID, Unix timestamp, or duration like `10m`) and query filters (`?id=`, `?message=`, `?title=`, `?priority=`, `?tags=`).
- **Scheduled delivery (`Delay` / `At` / `In`)**: Persists delayed messages in SQLite (`published = 0`) and wakes the DO at the exact earliest pending timestamp via `ctx.storage.setAlarm()`.
- **No SSE or HTTP streaming**: `/sse`, `/raw`, and non-poll `/json` return `501 Not Implemented` to avoid holding Worker isolates open. Use `/<topic>/ws` for real-time push or `/<topic>/json?poll=1` for short-lived polling.
- **Per-project isolation + Service Bindings**: Deploy a lightweight wrapper Worker per project (e.g. `ntfy.deschutesheights.org`, `ntfy.tokahdo.app`), and let your other Workers publish directly over Cloudflare Service Bindings (`env.NTFY.publish(topic, ...)`).

## Supported Endpoints

| Method & Path | Description |
| --- | --- |
| `GET /v1/health` | Health check (`{"healthy":true}`) |
| `POST /<topic>`, `PUT /<topic>` | Publish a notification (headers/query + plain-text or markdown body) |
| `POST /`, `PUT /` | Publish a JSON notification (`{"topic":"alerts","message":"..."}`) |
| `GET /<topic>/publish` (or `/send`, `/trigger`) | Publish via GET query parameters |
| `GET /<topic>/ws` | Subscribe via WebSocket (supports `?since=`, `?poll=1`, `?scheduled=1`, `?auth=`, and filters) |
| `GET /<topics>/json?poll=1` | Short-lived NDJSON poll across one or comma-separated topics |
| `GET /<topics>/auth` | Verify read credentials (`{"success":true}`) |
| `GET /<topics>/sse`, `/raw`, `/json` (without `poll=1`) | Returns `501 Not Implemented` |

## Per-Project Deployment

1. Install `ntfy-do` (or link it in a workspace) in your project's notification Worker:

```jsonc
// wrangler.jsonc
{
  "name": "ntfy-deschutesheights",
  "main": "src/index.ts",
  "compatibility_date": "2026-08-15",
  "routes": [{ "pattern": "ntfy.deschutesheights.org/*", "zone_name": "deschutesheights.org" }],
  "durable_objects": {
    "bindings": [{ "name": "NTFY_TOPIC", "class_name": "NtfyTopic" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["NtfyTopic"] }]
}
```

2. Export `NtfyTopic` and the configured `createNtfyWorker()` entrypoint (see [`examples/standalone/src/index.ts`](examples/standalone/src/index.ts)):

```ts
import { NtfyTopic, createNtfyWorker, createStaticAuth, type NtfyEnv } from "ntfy-do";

interface ProjectEnv extends NtfyEnv {
  NTFY_PUBLISH_TOKEN: string;
  NTFY_READ_TOKEN: string;
}

export { NtfyTopic };

export default createNtfyWorker<ProjectEnv>({
  authorize: (ctx) =>
    createStaticAuth<ProjectEnv>({
      tokens: [
        { token: ctx.env.NTFY_PUBLISH_TOKEN, access: "write-only" },
        { token: ctx.env.NTFY_READ_TOKEN, access: "read-only" },
      ],
    })(ctx),
});
```

3. Set secrets and deploy:

```sh
wrangler secret put NTFY_PUBLISH_TOKEN
wrangler secret put NTFY_READ_TOKEN
wrangler deploy
```

## Publishing via Cloudflare Service Bindings

Any other Worker in the same Cloudflare account can bind directly to your project's `ntfy-do` Worker and call `publish()` or `poll()` over RPC with zero public round-trip:

```jsonc
// In your backend app's wrangler.jsonc
{
  "services": [
    {
      "binding": "NTFY",
      "service": "ntfy-deschutesheights"
    }
  ]
}
```

```ts
await env.NTFY.publish("board-alerts", {
  title: "Meeting Reminder",
  message: "HOA board meeting starts in 15 minutes",
  priority: "high",
  tags: ["calendar"],
});
```

## iOS App Store App (Instant Push)

To wake the official iOS App Store `ntfy` app when it is backgrounded (without Apple developer credentials or APNs setup), configure `NTFY_BASE_URL` and `NTFY_UPSTREAM_BASE_URL` (or pass `upstream` to `createNtfyWorker`):

```jsonc
// wrangler.jsonc
{
  "vars": {
    "NTFY_BASE_URL": "https://ntfy.deschutesheights.org",
    "NTFY_UPSTREAM_BASE_URL": "https://ntfy.sh"
  }
}
```

Optionally set `NTFY_UPSTREAM_ACCESS_TOKEN` as a Wrangler secret if you need higher rate limits on `ntfy.sh`. When configured:

1. On publish (or when a `Delay` alarm fires), `NtfyTopic` computes `SHA256("<NTFY_BASE_URL>/<topic>")` and sends a zero-payload `POST https://ntfy.sh/<topicHash>` with `X-Poll-ID: <messageId>`. No message content or topic name leaves your Worker.
2. The iOS app wakes up via `ntfy.sh` push and polls `GET https://ntfy.deschutesheights.org/<topic>/json?poll=1&since=<id>` (or `&id=<id>`) to fetch and display the notification.

## Authentication

- **Bearer token**: `Authorization: Bearer <token>`
- **Basic auth**: `Authorization: Basic base64(user:pass)` (or `Basic base64(:token)` treated as a Bearer token, matching ntfy)
- **Browser WebSockets**: `?auth=<base64url("Bearer <token>")>` or `?auth=<base64url("Basic ...")>`
- **Custom callback**: Pass `authorize(ctx)` to `createNtfyWorker` / `createNtfyHandler` to validate JWTs, session cookies, or D1/KV permissions.

## Roadmap (v2)

- Binary file attachments backed by Cloudflare R2 (v1 supports external `Attach` URLs as metadata).

## Development

```sh
pnpm install
pnpm test
pnpm typecheck
pnpm build
```
