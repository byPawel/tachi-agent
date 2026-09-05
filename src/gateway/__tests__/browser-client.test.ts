// src/gateway/__tests__/browser-client.test.ts
//
// What a browser needs to subscribe to a run from another origin (e.g. a Vite dev
// server on :5173): CORS preflight before auth, a header-free token path for
// EventSource (which cannot set Authorization), a way to enumerate runs after a
// reload, and timestamps on the wire so a timeline can show elapsed time.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createGatewayServer } from "../server.js";
import { formatSse } from "../sse.js";
import { RunRegistry } from "../registry.js";
import type { AgentEvent } from "../../types.js";

const runtime = {
  orchestrator(opts: { onEvent?: (e: AgentEvent) => void }) {
    return {
      run: async (_task: string) => {
        opts.onEvent?.({ type: "step", iteration: 1 });
        opts.onEvent?.({ type: "final", answer: "OK", haltedBy: "final-answer" as const });
        return { answer: "OK", iterations: 1, toolCalls: [], haltedBy: "final-answer" as const };
      },
    };
  },
} as unknown as Parameters<typeof createGatewayServer>[0];

const AUTH = { Authorization: "Bearer s3cret", "Content-Type": "application/json" };
const ORIGIN = "http://localhost:5173";

let server: Server;
let base: string;

async function listen(opts: Parameters<typeof createGatewayServer>[1]): Promise<string> {
  server = createGatewayServer(runtime, opts);
  await new Promise<void>((r) => server.listen(0, r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function startRun(b: string, task = "x", auth: Record<string, string> = AUTH): Promise<string> {
  const res = await fetch(`${b}/runs`, { method: "POST", headers: auth, body: JSON.stringify({ task }) });
  expect(res.status).toBe(202);
  return ((await res.json()) as { run_id: string }).run_id;
}

afterEach(() => new Promise<void>((r) => server.close(() => r())));

describe("CORS for a browser client", () => {
  beforeEach(async () => {
    base = await listen({ env: { GATEWAY_TOKEN: "s3cret" }, corsOrigins: [ORIGIN], heartbeatMs: 50 });
  });

  it("answers an unauthenticated preflight from an allowed origin with 204 + CORS headers", async () => {
    const res = await fetch(`${base}/runs`, {
      method: "OPTIONS",
      headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(res.headers.get("access-control-allow-methods")).toContain("POST");
    expect(res.headers.get("access-control-allow-methods")).toContain("DELETE");
    const allowHeaders = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase();
    expect(allowHeaders).toContain("authorization");
    expect(allowHeaders).toContain("last-event-id");
    expect(res.headers.get("vary")).toContain("Origin");
  });

  it("answers a preflight from an unlisted origin without CORS headers", async () => {
    const res = await fetch(`${base}/runs`, { method: "OPTIONS", headers: { Origin: "http://evil.example" } });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("adds Access-Control-Allow-Origin to authenticated JSON and SSE responses", async () => {
    const run = await startRun(base);
    const state = await fetch(`${base}/runs/${run}`, { headers: { ...AUTH, Origin: ORIGIN } });
    expect(state.status).toBe(200);
    expect(state.headers.get("access-control-allow-origin")).toBe(ORIGIN);

    const sse = await fetch(`${base}/runs/${run}/events`, { headers: { Authorization: "Bearer s3cret", Origin: ORIGIN } });
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    expect(sse.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    await sse.text();
  });

  it("reads GATEWAY_CORS_ORIGINS from env when corsOrigins is not passed", async () => {
    await new Promise<void>((r) => server.close(() => r()));
    base = await listen({ env: { GATEWAY_TOKEN: "s3cret", GATEWAY_CORS_ORIGINS: `http://a.test, ${ORIGIN}` } });
    const res = await fetch(`${base}/runs`, { method: "OPTIONS", headers: { Origin: ORIGIN } });
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
  });
});

describe("no CORS unless configured (backward compatible)", () => {
  beforeEach(async () => {
    base = await listen({ env: { GATEWAY_TOKEN: "s3cret" } });
  });

  it("sends no CORS headers and still 401s an unauthenticated preflight-less request", async () => {
    const res = await fetch(`${base}/runs`, { method: "OPTIONS", headers: { Origin: ORIGIN } });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    const unauth = await fetch(`${base}/runs`, { method: "POST", body: "{}" });
    expect(unauth.status).toBe(401);
  });
});

describe("?token= for EventSource (header-free auth on the SSE route only)", () => {
  beforeEach(async () => {
    base = await listen({ env: { GATEWAY_TOKEN: "s3cret" }, heartbeatMs: 50 });
  });

  it("accepts a valid ?token= on GET /runs/:id/events", async () => {
    const run = await startRun(base);
    const res = await fetch(`${base}/runs/${run}/events?token=s3cret`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("event: final");
  });

  it("rejects a wrong ?token= on the SSE route", async () => {
    const run = await startRun(base);
    const res = await fetch(`${base}/runs/${run}/events?token=nope`);
    expect(res.status).toBe(401);
  });

  it("ignores ?token= on every other route", async () => {
    const run = await startRun(base);
    expect((await fetch(`${base}/runs/${run}?token=s3cret`)).status).toBe(401);
    expect((await fetch(`${base}/runs?token=s3cret`)).status).toBe(401);
    expect((await fetch(`${base}/runs?token=s3cret`, { method: "POST", body: JSON.stringify({ task: "x" }) })).status).toBe(401);
  });
});

describe("GET /runs lists the tenant's runs", () => {
  beforeEach(async () => {
    base = await listen({ env: { GATEWAY_TOKENS: "alice:tokA,bob:tokB" } });
  });

  it("returns run summaries newest first, scoped to the caller's tenant", async () => {
    const alice = { Authorization: "Bearer tokA", "Content-Type": "application/json" };
    const bob = { Authorization: "Bearer tokB", "Content-Type": "application/json" };
    const first = await startRun(base, "first task", alice);
    await new Promise((r) => setTimeout(r, 5));
    const second = await startRun(base, "second task", alice);
    await startRun(base, "bob's task", bob);

    const res = await fetch(`${base}/runs`, { headers: alice });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: Array<Record<string, unknown>> };
    expect(body.runs.map((r) => r.run_id)).toEqual([second, first]);
    for (const r of body.runs) {
      expect(typeof r.status).toBe("string");
      expect(typeof r.task).toBe("string");
      expect(typeof r.created_at).toBe("number");
      expect(typeof r.last_activity).toBe("number");
      expect(typeof r.seq).toBe("number");
    }
    expect(body.runs.some((r) => r.task === "bob's task")).toBe(false);

    const bobList = (await (await fetch(`${base}/runs`, { headers: bob })).json()) as { runs: unknown[] };
    expect(bobList.runs).toHaveLength(1);
  });

  it("GET /runs/:id also carries task, created_at and seq", async () => {
    const alice = { Authorization: "Bearer tokA", "Content-Type": "application/json" };
    const run = await startRun(base, "detail task", alice);
    const state = (await (await fetch(`${base}/runs/${run}`, { headers: alice })).json()) as Record<string, unknown>;
    expect(state.task).toBe("detail task");
    expect(typeof state.created_at).toBe("number");
    expect(typeof state.seq).toBe("number");
  });
});

describe("timestamps on the wire", () => {
  it("formatSse puts ts inside data when given", () => {
    const frame = formatSse({ type: "step", iteration: 2 }, 7, 1_700_000_000_000);
    expect(frame).toContain("id: 7\n");
    expect(frame).toContain('"ts":1700000000000');
    expect(frame).toContain('"iteration":2');
  });

  it("formatSse leaves data untouched when ts is omitted", () => {
    const frame = formatSse({ type: "heartbeat" });
    expect(frame).toBe('event: heartbeat\ndata: {"type":"heartbeat"}\n\n');
  });

  it("registry stamps every appended event with the injected clock", () => {
    let t = 1000;
    const reg = new RunRegistry({ now: () => t });
    const rec = reg.create("default", "x");
    expect(rec.createdAt).toBe(1000);
    t = 1500;
    reg.append(rec.id, { type: "step", iteration: 1 });
    const [entry] = reg.eventsAfter(rec.id, 0);
    expect(entry.ts).toBe(1500);
  });

  it("every SSE data frame carries a numeric ts", async () => {
    base = await listen({ env: { GATEWAY_TOKEN: "s3cret" }, heartbeatMs: 50 });
    const run = await startRun(base);
    const text = await (await fetch(`${base}/runs/${run}/events`, { headers: { Authorization: "Bearer s3cret" } })).text();
    const datas = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)) as { ts?: unknown });
    expect(datas.length).toBeGreaterThanOrEqual(2);
    for (const d of datas) expect(typeof d.ts).toBe("number");
  });
});
