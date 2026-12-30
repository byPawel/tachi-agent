// src/gateway/cors.ts
//
// Opt-in CORS so a browser page on another origin (a Vite dev server, a hosted
// run inspector) can call the gateway. Nothing is emitted unless origins are
// configured, so existing non-browser clients see no change.

export const CORS_ALLOW_METHODS = "GET, POST, DELETE, OPTIONS";
/** Authorization for bearer auth, Last-Event-ID for SSE resume, Content-Type for JSON bodies. */
export const CORS_ALLOW_HEADERS = "Authorization, Content-Type, Last-Event-ID";
export const CORS_MAX_AGE_SECONDS = 600;

/** Parse `GATEWAY_CORS_ORIGINS="http://localhost:5173, https://app.example"` into a list. `*` allows any origin. */
export function parseCorsOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

/**
 * Headers to attach to a response for `origin`: none when CORS is not configured, and
 * only `Vary: Origin` when the origin is absent or not allowed (the browser then blocks
 * the response itself, and a shared cache must not serve that copy to an allowed origin).
 * The specific origin is always echoed, never a literal `*`, so the allow-list stays
 * the single gate.
 */
export function corsHeadersFor(origin: string | undefined, allowed: string[]): Record<string, string> {
  if (allowed.length === 0) return {};
  if (!origin) return { Vary: "Origin" };
  const lower = origin.toLowerCase();
  const ok = allowed.some((a) => a === "*" || a.toLowerCase() === lower);
  if (!ok) return { Vary: "Origin" };
  return {
    "Access-Control-Allow-Origin": origin,
    Vary: "Origin",
    "Access-Control-Allow-Methods": CORS_ALLOW_METHODS,
    "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
    "Access-Control-Expose-Headers": "Content-Type",
  };
}
