// src/gateway/__tests__/browser-client.test.ts
//
// What a browser needs to subscribe to a run from another origin (e.g. a Vite dev
// server on :5173): CORS preflight before auth, a header-free ticket path for
// EventSource (which cannot set Authorization), a way to enumerate runs after a
// reload, and timestamps on the wire so a timeline can show elapsed time.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createGatewayServer } from "../server.js";
import { formatSse } from "../sse.js";
import { STREAM_TICKET_TTL_MS } from "../ticket.js";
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

  it("sends Vary: Origin whether or not the origin is allowed", async () => {
    const run = await startRun(base);
    for (const origin of [ORIGIN, "http://evil.example", undefined]) {
      const headers = { ...AUTH, ...(origin ? { Origin: origin } : {}) };
      for (const path of ["/runs", `/runs/${run}/events`]) {
        const res = await fetch(`${base}${path}`, { headers });
        await res.text();
        expect(res.headers.get("vary")).toBe("Origin");
        expect(res.headers.get("access-control-allow-origin")).toBe(origin === ORIGIN ? ORIGIN : null);
      }
    }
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

  it("sends no CORS headers, and OPTIONS needs auth like any other request", async () => {
    const res = await fetch(`${base}/runs`, { method: "OPTIONS", headers: { Origin: ORIGIN } });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("vary")).toBeNull();
    const authed = await fetch(`${base}/runs`, { method: "OPTIONS", headers: { ...AUTH, Origin: ORIGIN } });
    expect(authed.status).toBe(404);
    const unauth = await fetch(`${base}/runs`, { method: "POST", body: "{}" });
    expect(unauth.status).toBe(401);
  });
});

describe("?ticket= for EventSource (header-free auth on one run's SSE route only)", () => {
  let clock: number;
  const alice = { Authorization: "Bearer tokA", "Content-Type": "application/json" };
  const bob = { Authorization: "Bearer tokB", "Content-Type": "application/json" };

  beforeEach(async () => {
    clock = 1_000_000;
    base = await listen({ env: { GATEWAY_TOKENS: "alice:tokA,bob:tokB" }, heartbeatMs: 50, now: () => clock });
  });

  async function issue(run: string, auth: Record<string, string> = alice): Promise<{ ticket: string; expires_at: number }> {
    const res = await fetch(`${base}/runs/${run}/ticket`, { method: "POST", headers: auth });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    return (await res.json()) as { ticket: string; expires_at: number };
  }
  const status = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${base}${path}`, init);
    await res.text();
    return res.status;
  };

  it("issues a ticket to a bearer and accepts it on that run's stream", async () => {
    const run = await startRun(base, "x", alice);
    const { ticket, expires_at } = await issue(run);
    expect(expires_at).toBe(clock + STREAM_TICKET_TTL_MS);
    const res = await fetch(`${base}/runs/${run}/events?ticket=${ticket}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(await res.text()).toContain("event: final");
  });

  it("never accepts the bearer in the URL, as token or as ticket", async () => {
    const run = await startRun(base, "x", alice);
    expect(await status(`/runs/${run}/events?token=tokA`)).toBe(401);
    expect(await status(`/runs/${run}/events?ticket=tokA`)).toBe(401);
  });

  it("issues only to an authenticated caller of the tenant that owns the run", async () => {
    const run = await startRun(base, "x", alice);
    const { ticket } = await issue(run);
    expect(await status(`/runs/${run}/ticket`, { method: "POST" })).toBe(401);
    expect(await status(`/runs/${run}/ticket?ticket=${ticket}`, { method: "POST" })).toBe(401);
    expect(await status(`/runs/${run}/ticket`, { method: "POST", headers: bob })).toBe(404);
  });

  it("expires", async () => {
    const run = await startRun(base, "x", alice);
    const { ticket } = await issue(run);
    clock += STREAM_TICKET_TTL_MS - 1;
    expect(await status(`/runs/${run}/events?ticket=${ticket}`)).toBe(200);
    clock += 1;
    expect(await status(`/runs/${run}/events?ticket=${ticket}`)).toBe(401);
  });

  it("is refused for another run, another tenant's run, or an altered expiry", async () => {
    const run = await startRun(base, "x", alice);
    const { ticket, expires_at } = await issue(run);
    const sibling = await startRun(base, "y", alice);
    const foreign = await startRun(base, "z", bob);
    expect(await status(`/runs/${sibling}/events?ticket=${ticket}`)).toBe(401);
    expect(await status(`/runs/${foreign}/events?ticket=${ticket}`)).toBe(401);
    const extended = ticket.replace(String(expires_at), String(expires_at + 60_000));
    expect(await status(`/runs/${run}/events?ticket=${extended}`)).toBe(401);
  });

  it("authorizes no other route", async () => {
    const run = await startRun(base, "x", alice);
    const { ticket } = await issue(run);
    const q = `?ticket=${ticket}`;
    expect(await status(`/runs${q}`)).toBe(401);
    expect(await status(`/runs${q}`, { method: "POST", body: JSON.stringify({ task: "x" }) })).toBe(401);
    expect(await status(`/runs/${run}${q}`)).toBe(401);
    expect(await status(`/runs/${run}${q}`, { method: "DELETE" })).toBe(401);
    expect(await status(`/runs/${run}/cancel${q}`, { method: "POST" })).toBe(401);
    // Nor does it work as a bearer.
    expect(await status(`/runs`, { headers: { Authorization: `Bearer ${ticket}` } })).toBe(401);
  });

  it("lets the Authorization header decide alone when both are sent", async () => {
    const run = await startRun(base, "x", alice);
    const { ticket } = await issue(run);
    const path = `/runs/${run}/events?ticket=${ticket}`;
    expect(await status(path, { headers: { Authorization: "Bearer wrong" } })).toBe(401);
    expect(await status(path, { headers: { Authorization: "Basic abc" } })).toBe(401);
    expect(await status(path, { headers: { Authorization: "Bearer tokB" } })).toBe(404);
    expect(await status(`/runs/${run}/events?ticket=junk`, { headers: { Authorization: "Bearer tokA" } })).toBe(200);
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
