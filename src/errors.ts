export function corsHeaders(origin = "*"): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "*",
  };
}

/**
 * ntfy-compatible HTTP error carrying ntfy's `{ code, http, error, link? }` payload.
 */
export class NtfyHttpError extends Error {
  readonly status: number;
  readonly code: number;
  readonly link?: string;

  constructor(status: number, code: number, message: string, link?: string) {
    super(message);
    this.name = "NtfyHttpError";
    this.status = status;
    this.code = code;
    this.link = link;
  }

  toJSON(): { code: number; http: number; error: string; link?: string } {
    return {
      code: this.code,
      http: this.status,
      error: this.message,
      ...(this.link ? { link: this.link } : {}),
    };
  }

  toResponse(corsOrigin = "*"): Response {
    const extraHeaders =
      this.status === 401
        ? { "WWW-Authenticate": 'Basic realm="ntfy-do"' }
        : undefined;
    return jsonResponse(this.toJSON(), this.status, corsOrigin, extraHeaders);
  }
}

export function jsonResponse(
  data: unknown,
  status = 200,
  corsOrigin = "*",
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify(data) + "\n", {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(corsOrigin),
      ...extraHeaders,
    },
  });
}
