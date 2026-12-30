// src/gateway/run.ts
//
// Lifecycle of the plain gateway binary: server + registry sweep + shutdown. Kept apart
// from the entry point (which runs on import) so it can be tested.
import type { Server } from "node:http";
import type { AgentRuntime } from "../runtime.js";
import { num, gcInterval } from "../daemon/config.js";
import { createGatewayServer, type GatewayControls, type GatewayOptions } from "./server.js";
import { formatSse } from "./sse.js";

/** Finished, unattached runs are evicted from memory after this idle time (ms). Same default as the daemon. */
export const DEFAULT_SESSION_TTL_MS = 10 * 60_000;
/** Connections still open this long after shutdown began are cut. */
const SHUTDOWN_GRACE_MS = 5_000;

export interface Gateway {
  server: Server;
  controls: GatewayControls;
  /** Refuse new runs, end open streams, and resolve once the server has closed. Idempotent. */
  shutdown: () => Promise<void>;
}

export function createGateway(
  runtime: Pick<AgentRuntime, "orchestrator">,
  opts: Omit<GatewayOptions, "controls"> & { sessionTtl?: string; shutdownGraceMs?: number } = {},
): Gateway {
  const { sessionTtl, shutdownGraceMs = SHUTDOWN_GRACE_MS, ...serverOpts } = opts;
  const controls: GatewayControls = { draining: false, sinks: new Set() };
  const server = createGatewayServer(runtime, { ...serverOpts, controls });

  // Without a sweep, finished runs (and their event ring buffers) accumulate until restart.
  const ttlMs = num(sessionTtl, DEFAULT_SESSION_TTL_MS);
  const sweep = setInterval(() => { controls.collect?.(ttlMs); }, gcInterval(ttlMs));
  sweep.unref();

  let closing: Promise<void> | undefined;
  const shutdown = (): Promise<void> => closing ??= new Promise<void>((resolve) => {
    controls.draining = true; // 503 new runs while we close
    clearInterval(sweep);
    const cut = setTimeout(() => server.closeAllConnections(), shutdownGraceMs);
    server.close(() => { clearTimeout(cut); resolve(); });
    // server.close() waits for open responses, and an SSE stream stays open as long as its
    // run does. Say goodbye and end each one; its keep-alive socket is then idle, so drop it.
    const frame = formatSse({ type: "shutdown", reason: "server shutting down" });
    for (const sink of controls.sinks) sink.end(frame, () => setImmediate(() => server.closeIdleConnections()));
  });

  return { server, controls, shutdown };
}
