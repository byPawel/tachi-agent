// src/gateway/__tests__/run.test.ts
//
// The plain gateway's lifecycle: registry sweep, TTL parsing, drain flag, shutdown.
import { describe, it, expect, afterEach, vi } from "vitest";
import type { AddressInfo } from "node:net";
import { createGateway, DEFAULT_SESSION_TTL_MS, type Gateway } from "../run.js";
import type { AgentEvent } from "../../types.js";

const AUTH = { Authorization: "Bearer t", "Content-Type": "application/json" };

/** Emits one step, then runs until aborted when `hang`, else finishes. */
function runtime(hang: boolean): Parameters<typeof createGateway>[0] {
  return {
    orchestrator: (opts: { onEvent?: (e: AgentEvent) => void; signal?: AbortSignal }) => ({
      run: async () => {
        opts.onEvent?.({ type: "step", iteration: 1 });
        if (hang) await new Promise<void>((r) => opts.signal?.addEventListener("abort", () => r()));
        return { answer: "OK", iterations: 1, toolCalls: [], haltedBy: "final-answer" as const };
      },
    }),
  } as unknown as Parameters<typeof createGateway>[0];
}

let gw: Gateway | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await gw?.shutdown();
  gw = undefined;
});

async function start(hang: boolean, opts: Parameters<typeof createGateway>[1] = {}): Promise<string> {
  gw = createGateway(runtime(hang), { env: { GATEWAY_TOKEN: "t" }, ...opts });
  await new Promise<void>((r) => gw!.server.listen(0, r));
  return `http://127.0.0.1:${(gw.server.address() as AddressInfo).port}`;
}
async function startRun(base: string): Promise<string> {
  const res = await fetch(`${base}/runs`, { method: "POST", headers: AUTH, body: JSON.stringify({ task: "x" }) });
  return ((await res.json()) as { run_id: string }).run_id;
}

describe("registry sweep", () => {
  /** Swap in a spy for the registry sweep and report the (ttl, count) it sees over `ms`. */
  function sweeps(sessionTtl: string | undefined, ms: number): number[] {
    vi.useFakeTimers();
    gw = createGateway(runtime(false), { env: { GATEWAY_TOKEN: "t" }, sessionTtl });
    const seen: number[] = [];
    gw.controls.collect = (ttl) => { seen.push(ttl); return []; };
    vi.advanceTimersByTime(ms);
    return seen;
  }

  it("runs once a minute with the default TTL", () => {
    expect(sweeps(undefined, 120_000)).toEqual([DEFAULT_SESSION_TTL_MS, DEFAULT_SESSION_TTL_MS]);
  });

  it("uses a valid TTL, sweeping at that pace when it is under a minute", () => {
    expect(sweeps("5000", 10_000)).toEqual([5000, 5000]);
  });

  it.each(["-1", "0", "abc", "", "Infinity", "-Infinity", "NaN"])("falls back to the default for %j", (raw) => {
    expect(sweeps(raw, 60_000)).toEqual([DEFAULT_SESSION_TTL_MS]);
  });

  it("evicts a finished run past the TTL, so GET /runs/:id is then 404", async () => {
    let clock = 0;
    const base = await start(false, { sessionTtl: "1000", now: () => clock });
    const run = await startRun(base);
    const get = async () => (await fetch(`${base}/runs/${run}`, { headers: AUTH })).status;
    await vi.waitFor(async () => {
      const r = await fetch(`${base}/runs/${run}`, { headers: AUTH });
      expect(((await r.json()) as { status: string }).status).toBe("done");
    });
    clock = 1001;
    await vi.waitFor(async () => expect(await get()).toBe(404), { timeout: 3000 });
  });
});

describe("shutdown", () => {
  it("ends an open stream with a shutdown event and closes promptly", async () => {
    const base = await start(true);
    const run = await startRun(base);
    const stream = await fetch(`${base}/runs/${run}/events`, { headers: AUTH });
    const body = stream.text();
    await vi.waitFor(() => expect(gw!.controls.sinks.size).toBe(1));

    const t0 = Date.now();
    await gw!.shutdown();
    expect(Date.now() - t0).toBeLessThan(2000); // well inside the 5s grace: nothing had to be cut
    const text = await body;
    expect(text).toContain("event: step");
    expect(text).toContain("event: shutdown");
    expect(gw!.controls.sinks.size).toBe(0);
    await expect(fetch(`${base}/runs`, { headers: AUTH })).rejects.toThrow();
  });

  it("cuts a connection that is still open after the grace period", async () => {
    const base = await start(true, { shutdownGraceMs: 100 });
    // A request whose body never completes keeps its response open.
    const stuck = fetch(`${base}/runs`, {
      method: "POST", headers: AUTH, body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{")); } }), duplex: "half",
    } as RequestInit).then(() => "answered", () => "cut");
    await new Promise((r) => setTimeout(r, 50));
    await gw!.shutdown();
    expect(await stuck).toBe("cut");
  });

  it("raises the drain flag, stops the sweep, and is idempotent", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await start(false);
    const collect = vi.fn(() => []);
    gw!.controls.collect = collect;
    expect(gw!.controls.draining).toBe(false);
    const first = gw!.shutdown();
    expect(gw!.controls.draining).toBe(true);
    expect(gw!.shutdown()).toBe(first);
    await first;
    vi.advanceTimersByTime(300_000);
    expect(collect).not.toHaveBeenCalled();
  });
});
