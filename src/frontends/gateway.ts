#!/usr/bin/env node
/**
 * tachi-agent gateway — deploy the agent as an HTTP service (async job + SSE).
 * Auth: GATEWAY_TOKEN (single tenant) or GATEWAY_TOKENS="t1:tok1,t2:tok2".
 * Builds the runtime ONCE (singleton) and shares it across all runs.
 */
import { buildAgentFromEnv } from "../runtime.js";
import { createGateway } from "../gateway/run.js";
import { loadUserEnv } from "../env-bootstrap.js";

async function main(): Promise<void> {
  await loadUserEnv(); // ~/.tachi/.env as defaults — real env vars win
  if (!process.env.GATEWAY_TOKEN && !process.env.GATEWAY_TOKENS) {
    console.error("Refusing to start without auth: set GATEWAY_TOKEN or GATEWAY_TOKENS.");
    process.exit(1);
  }
  const runtime = await buildAgentFromEnv(); // singleton — reused across requests
  const port = Number(process.env.GATEWAY_PORT) || 8787;
  const gateway = createGateway(runtime, { timeoutMs: 120_000, sessionTtl: process.env.TACHI_SESSION_TTL_MS });

  let stopping = false;
  const stop = async (): Promise<void> => {
    if (stopping) return; // a second signal must not close the runtime twice
    stopping = true;
    await gateway.shutdown();
    try { await runtime.close(); } finally { process.exit(0); }
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());

  const cors = process.env.GATEWAY_CORS_ORIGINS ? ` · cors ${process.env.GATEWAY_CORS_ORIGINS}` : "";
  gateway.server.listen(port, () => console.error(`tachi-agent gateway on :${port} · ${runtime.toolCount} tools${cors}`));
}

main().catch((e) => { console.error(e); process.exit(1); });
