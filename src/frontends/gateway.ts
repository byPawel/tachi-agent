#!/usr/bin/env node
/**
 * tachi-agent gateway — deploy the agent as an HTTP service (async job + SSE).
 * Auth: GATEWAY_TOKEN (single tenant) or GATEWAY_TOKENS="t1:tok1,t2:tok2".
 * Builds the runtime ONCE (singleton) and shares it across all runs.
 */
import { buildAgentFromEnv } from "../runtime.js";
import { createGatewayServer, type GatewayControls } from "../gateway/server.js";
import { loadUserEnv } from "../env-bootstrap.js";

/** Finished, unattached runs are evicted from memory after this idle time (ms). Same default as the daemon. */
const DEFAULT_SESSION_TTL_MS = 10 * 60_000;

async function main(): Promise<void> {
  await loadUserEnv(); // ~/.tachi/.env as defaults — real env vars win
  if (!process.env.GATEWAY_TOKEN && !process.env.GATEWAY_TOKENS) {
    console.error("Refusing to start without auth: set GATEWAY_TOKEN or GATEWAY_TOKENS.");
    process.exit(1);
  }
  const runtime = await buildAgentFromEnv(); // singleton — reused across requests
  const port = Number(process.env.GATEWAY_PORT) || 8787;
  // Control surface so the plain binary also sweeps its run registry: without it,
  // finished runs (and their event ring buffers) accumulated until restart.
  const controls: GatewayControls = { draining: false, sinks: new Set() };
  const server = createGatewayServer(runtime, { timeoutMs: 120_000, controls });
  const ttlMs = Number(process.env.TACHI_SESSION_TTL_MS) || DEFAULT_SESSION_TTL_MS;
  const sweep = setInterval(() => { controls.collect?.(ttlMs); }, Math.min(ttlMs, 60_000));
  sweep.unref();

  const shutdown = () => {
    controls.draining = true; // 503 new runs while we close
    clearInterval(sweep);
    server.close(async () => { await runtime.close(); process.exit(0); });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const cors = process.env.GATEWAY_CORS_ORIGINS ? ` · cors ${process.env.GATEWAY_CORS_ORIGINS}` : "";
  server.listen(port, () => console.error(`tachi-agent gateway on :${port} · ${runtime.toolCount} tools${cors}`));
}

main().catch((e) => { console.error(e); process.exit(1); });
