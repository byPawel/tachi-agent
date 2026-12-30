// src/gateway/server.ts
import http from "node:http";
import type { AgentRuntime } from "../runtime.js";
import type { AgentEvent, HistoryTurn } from "../types.js";
import type { GatewayEvent } from "./types.js";
import { RunRegistry } from "./registry.js";
import { parseBearer, resolveTenant } from "./auth.js";
import { StreamTickets } from "./ticket.js";
import { formatSse, SSE_HEADERS } from "./sse.js";
import { corsHeadersFor, parseCorsOrigins, CORS_MAX_AGE_SECONDS } from "./cors.js";
import type { RunEventLog } from "../daemon/eventlog.js";
import type { TaskQueue } from "../daemon/queue.js";

const DEFAULT_MAX_BODY_BYTES = 64 * 1024; // request body cap — prevents OOM via giant POST
const DEFAULT_MAX_TASK_CHARS = 32 * 1024; // task string cap

export interface GatewayOptions {
  /** Default + hard ceiling on ReAct iterations per run (a request may lower, never exceed). */
  maxIterations?: number;
  /** Wall-clock cap per run (ms). */
  timeoutMs?: number;
  /** SSE heartbeat interval (ms). Default 15000. */
  heartbeatMs?: number;
  /** Max concurrent running runs per tenant before 429. Default 16. */
  maxConcurrentPerTenant?: number;
  /** Per-run event ring-buffer cap (Last-Event-ID replay depth). Default TACHI_SESSION_BUFFER_MAX ?? 10000. */
  sessionBufferMax?: number;
  /** Injectable clock (ms) for deterministic TTL/GC tests. Defaults to Date.now. */
  now?: () => number;
  /**
   * Optional drain control surface (used by the daemon). When `draining` is true,
   * new `POST /runs` are rejected with 503; the daemon broadcasts a final shutdown
   * frame to every live SSE sink tracked in `sinks` before exiting. The gateway also
   * populates `controls.collect` so the daemon's GC timer can sweep the run registry.
   */
  controls?: GatewayControls;
  /** Token + CORS config source. Defaults to process.env. */
  env?: { GATEWAY_TOKENS?: string; GATEWAY_TOKEN?: string; GATEWAY_CORS_ORIGINS?: string };
  /**
   * Browser origins allowed to call the gateway (CORS). Overrides
   * `env.GATEWAY_CORS_ORIGINS`. Empty/absent = no CORS headers at all (default),
   * which is what every non-browser client has always seen.
   */
  corsOrigins?: string[];
  /** Request body cap in bytes (413 past this). Default 64 KiB. */
  maxBodyBytes?: number;
  /** Task string cap in characters (400 past this). Default 32 KiB. */
  maxTaskChars?: number;
  /** Optional durable event log — every registry append is also persisted (fire-and-forget). */
  eventLog?: RunEventLog;
  /** Optional persistent task queue — enables the /tasks endpoints (daemon mode). */
  queue?: TaskQueue;
}

/** Mutable drain control surface shared between the gateway and its owner (the daemon). */
export interface GatewayControls {
  /** When true, the gateway rejects new runs with 503 (drain mode). */
  draining: boolean;
  /** Every currently-open SSE response (a live event sink). */
  sinks: Set<http.ServerResponse>;
  /**
   * TTL/GC sweep over the gateway's run registry — evicts unattached, finished runs
   * idle past `ttlMs`, returning the evicted ids. The gateway populates this so the
   * daemon's periodic timer can reclaim ring-buffer memory. No-op until the server is
   * created.
   */
  collect?: (ttlMs: number) => string[];
}

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function writeJson(res: http.ServerResponse, status: number, body: unknown, extra?: Record<string, string>): void {
  res.writeHead(status, { "Content-Type": "application/json", ...extra });
  res.end(JSON.stringify(body));
}

/** Parse the request target; some that HTTP allows (e.g. `//`) are not valid URLs → 400. */
function parseTarget(target: string | undefined): URL {
  try { return new URL(target ?? "/", "http://localhost"); } catch { throw new HttpError(400, "invalid request target"); }
}

/** Only the SSE route may authenticate via `?ticket=`: EventSource cannot set headers. */
function isSseRoute(method: string | undefined, parts: string[]): boolean {
  return method === "GET" && parts.length === 3 && parts[0] === "runs" && parts[2] === "events";
}

const TASK_PREVIEW_CHARS = 200;
const LIST_MAX = 200;

/** Read a JSON body with a hard byte cap (throws HttpError 413 if exceeded). */
async function readJson(req: http.IncomingMessage, cap: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    total += (c as Buffer).length;
    if (total > cap) throw new HttpError(413, "request body too large");
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try { return JSON.parse(raw) as Record<string, unknown>; } catch { return {}; }
}

export function createGatewayServer(
  runtime: Pick<AgentRuntime, "orchestrator">,
  opts: GatewayOptions = {},
): http.Server {
  const registry = new RunRegistry({ bufferMax: opts.sessionBufferMax, now: opts.now });
  const env = opts.env ?? process.env;
  const heartbeatMs = opts.heartbeatMs ?? 15000;
  const maxConcurrent = opts.maxConcurrentPerTenant ?? 16;
  const iterationCeiling = opts.maxIterations ?? 50;
  const controls = opts.controls;
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxTaskChars = opts.maxTaskChars ?? DEFAULT_MAX_TASK_CHARS;
  const corsOrigins = opts.corsOrigins ?? parseCorsOrigins(env.GATEWAY_CORS_ORIGINS);
  const now = opts.now ?? Date.now;
  const tickets = new StreamTickets(now);
  // Expose the registry's TTL/GC sweep to the daemon (drives periodic memory reclaim).
  if (controls) controls.collect = (ttlMs: number) => registry.collect(ttlMs);

  return http.createServer(async (req, res) => {
    // Nothing out here may throw: a rejection of this handler is unhandled and exits the process.
    // CORS headers for this request's origin (empty unless CORS is configured).
    const cors = corsHeadersFor(req.headers.origin, corsOrigins);
    const json = (r: http.ServerResponse, status: number, body: unknown) => writeJson(r, status, body, cors);
    try {
      const url = parseTarget(req.url);
      const parts = url.pathname.split("/").filter(Boolean); // e.g. ["runs", "<id>", "events"]

      // Preflight carries no Authorization by design, so it is answered before auth.
      // An unlisted origin gets a 204 with no Allow-* headers: the browser blocks it.
      // With CORS unconfigured there is no preflight to answer: OPTIONS needs auth like the rest.
      if (req.method === "OPTIONS" && corsOrigins.length > 0) {
        const allowed = "Access-Control-Allow-Origin" in cors;
        res.writeHead(204, allowed ? { ...cors, "Access-Control-Max-Age": String(CORS_MAX_AGE_SECONDS) } : cors);
        return void res.end();
      }

      let tenant = resolveTenant(parseBearer(req.headers.authorization), env);
      // A ticket stands in for a missing header only; a header that was sent decides alone.
      const ticket = url.searchParams.get("ticket");
      if (ticket !== null && req.headers.authorization === undefined && isSseRoute(req.method, parts)) {
        const run = registry.get(parts[1]);
        if (run && tickets.verify(ticket, run.tenant, run.id)) tenant = { tenant: run.tenant };
      }
      if (!tenant) return json(res, 401, { error: "unauthorized" });

      // GET /runs  → the tenant's runs, newest first (lets a browser recover after a reload)
      if (req.method === "GET" && parts.length === 1 && parts[0] === "runs") {
        const runs = registry.list(tenant.tenant)
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, LIST_MAX)
          .map((r) => ({
            run_id: r.id,
            status: r.status,
            task: r.task.length > TASK_PREVIEW_CHARS ? r.task.slice(0, TASK_PREVIEW_CHARS) + "…" : r.task,
            created_at: r.createdAt,
            last_activity: r.lastActivity,
            seq: r.nextSeq,
          }));
        return json(res, 200, { runs });
      }

      // POST /runs
      if (req.method === "POST" && parts.length === 1 && parts[0] === "runs") {
        if (controls?.draining) { req.resume(); return json(res, 503, { error: "server draining" }); } // reject new work (drain the body so the socket frees)
        if (Number(req.headers["content-length"] ?? 0) > maxBodyBytes) {
          return json(res, 413, { error: "request body too large" });
        }
        const body = await readJson(req, maxBodyBytes);
        const task = typeof body.task === "string" ? body.task.trim() : "";
        if (!task) return json(res, 400, { error: "task required" });
        if (task.length > maxTaskChars) return json(res, 400, { error: "task too long" });
        if (registry.runningCount(tenant.tenant) >= maxConcurrent) {
          return json(res, 429, { error: "too many concurrent runs" });
        }

        // Validate and extract optional run options: driver, systemPrompt, allowTools.
        const driver = body.driver === undefined ? undefined : body.driver;
        if (driver !== undefined && (typeof driver !== "string" || !driver.trim())) {
          return json(res, 400, { error: "driver must be a string" });
        }
        const systemPrompt = body.systemPrompt === undefined ? undefined : body.systemPrompt;
        if (systemPrompt !== undefined && (typeof systemPrompt !== "string" || systemPrompt.length > 16 * 1024)) {
          return json(res, 400, { error: "systemPrompt must be a string of at most 16KiB" });
        }
        const allowTools = body.allowTools === undefined ? undefined : body.allowTools;
        if (allowTools !== undefined && (!Array.isArray(allowTools) || allowTools.length > 64 || allowTools.some((t) => typeof t !== "string"))) {
          return json(res, 400, { error: "allowTools must be an array of at most 64 strings" });
        }
        // Conversation history (chat continuity): user/assistant turns only,
        // bounded in count and total size. The orchestrator re-caps defensively.
        let history: HistoryTurn[] | undefined;
        if (body.history !== undefined) {
          const raw = body.history;
          const shapeOk = Array.isArray(raw) && raw.length <= 40 &&
            raw.every((t) => t !== null && typeof t === "object" &&
              ((t as { role?: unknown }).role === "user" || (t as { role?: unknown }).role === "assistant") &&
              typeof (t as { content?: unknown }).content === "string");
          const totalChars = shapeOk ? (raw as HistoryTurn[]).reduce((n, t) => n + t.content.length, 0) : 0;
          if (!shapeOk || totalChars > 32 * 1024) {
            return json(res, 400, { error: "history must be at most 40 {role:'user'|'assistant', content} turns totalling at most 32KiB" });
          }
          history = raw as HistoryTurn[];
        }

        // Clamp caller-supplied iterations to [1, ceiling].
        const reqIter =
          typeof body.maxIterations === "number"
            ? Math.min(Math.max(1, Math.floor(body.maxIterations)), iterationCeiling)
            : opts.maxIterations;

        const record = registry.create(tenant.tenant, task);
        const onEvent = (e: AgentEvent) => {
          const seq = registry.append(record.id, e);
          void opts.eventLog?.append(record.id, seq, e).catch(() => { /* logging must never break a run */ });
        };
        runtime
          .orchestrator({ maxIterations: reqIter, timeoutMs: opts.timeoutMs, signal: record.controller.signal, onEvent, systemPrompt, allowTools, history }, typeof driver === "string" ? driver : undefined)
          .run(task)
          .then(
            (result) => registry.finish(record.id, record.controller.signal.aborted ? "aborted" : "done", result),
            (err) => {
              const message = err instanceof Error ? err.message : String(err);
              const seq = registry.append(record.id, { type: "error", message });
              void opts.eventLog?.append(record.id, seq, { type: "error", message }).catch(() => {});
              registry.finish(record.id, "error", undefined, message);
            },
          )
          .catch((fatal) => console.error("[gateway] run finalize error:", fatal));
        return json(res, 202, { run_id: record.id, status: "running" });
      }

      // ── /tasks — persistent queue (only when the owner wired a queue, i.e. daemon mode) ──
      // The queue is single-tenant by design in v1 (any authorized bearer sees all tasks).
      if (opts.queue && parts[0] === "tasks") {
        const queue = opts.queue;

        // POST /tasks  → enqueue (external cron's entry point)
        if (req.method === "POST" && parts.length === 1) {
          if (controls?.draining) { req.resume(); return json(res, 503, { error: "server draining" }); }
          const body = await readJson(req, maxBodyBytes);
          const task = typeof body.task === "string" ? body.task.trim() : "";
          if (!task) return json(res, 400, { error: "task required" });
          if (task.length > maxTaskChars) return json(res, 400, { error: "task too long" });
          const maxAttempts =
            typeof body.maxAttempts === "number" && body.maxAttempts >= 1
              ? Math.floor(body.maxAttempts)
              : undefined;
          // Per-task driver (multi-heart) — explicit opt-in; validated here, resolved
          // (and failed loudly if unknown) by the worker at run time.
          let driver: string | undefined;
          if (body.driver !== undefined) {
            if (typeof body.driver !== "string" || !body.driver.trim()) {
              return json(res, 400, { error: "driver must be a string" });
            }
            driver = body.driver.trim();
          }
          const record = queue.enqueue(task, { maxAttempts, driver });
          await queue.flush().catch((e) => console.error("[gateway] queue flush error:", e));
          return json(res, 202, { task_id: record.id, status: record.status });
        }

        // GET /tasks  → list (id/status/attempts summaries)
        if (req.method === "GET" && parts.length === 1) {
          const tasks = queue.list().map(({ id, status, attempts, maxAttempts, createdAt, updatedAt, driver }) => ({
            id, status, attempts, maxAttempts, createdAt, updatedAt, driver,
          }));
          return json(res, 200, { tasks });
        }

        // GET /tasks/:id  → full record
        if (req.method === "GET" && parts.length === 2) {
          const t = queue.get(parts[1]);
          if (!t) return json(res, 404, { error: "not found" });
          return json(res, 200, t);
        }
      }

      // /runs/:id  and  /runs/:id/events
      if (parts[0] === "runs" && parts[1]) {
        const record = registry.get(parts[1]);
        if (!record || record.tenant !== tenant.tenant) return json(res, 404, { error: "not found" });

        // POST /runs/:id/ticket  → short-lived credential for this run's event stream only
        if (req.method === "POST" && parts.length === 3 && parts[2] === "ticket") {
          const { ticket, expiresAt } = tickets.issue(tenant.tenant, record.id);
          return writeJson(res, 201, { ticket, expires_at: expiresAt }, { ...cors, "Cache-Control": "no-store" });
        }

        // GET /runs/:id/events  → SSE (with Last-Event-ID resume + gap detection)
        if (req.method === "GET" && parts.length === 3 && parts[2] === "events") {
          // Resume point: `Last-Event-ID` header (SSE-native) or `?lastEventId=` fallback.
          const rawLast = (req.headers["last-event-id"] as string | undefined) ?? url.searchParams.get("lastEventId") ?? "";
          const lastEventId = Number.isFinite(Number(rawLast)) && rawLast !== "" ? Math.max(0, Math.floor(Number(rawLast))) : 0;

          // Gap: the next event the client needs (lastEventId+1) was already evicted
          // from the ring (minSeq>0 means some event is buffered). 409 so the client
          // can fall back to a fresh stream / poll instead of silently skipping events.
          const minSeq = registry.minSeq(record.id);
          if (lastEventId > 0 && minSeq > 0 && minSeq > lastEventId + 1) {
            return json(res, 409, { error: "event history gap", min_available: minSeq });
          }

          res.writeHead(200, { ...SSE_HEADERS, ...cors });
          registry.incRef(record.id); // a live SSE sink — refcount guards GC + drain
          controls?.sinks.add(res);   // track for drain-time shutdown broadcast

          // Subscribe-then-replay (no await between) so an append during replay can't
          // be dropped or duplicated: live events arriving before we go live are queued,
          // then flushed by seq once, deduped against what replay already wrote.
          let live = false;
          let closed = false;
          let lastWritten = lastEventId;
          const pending: Array<{ event: GatewayEvent; seq: number; ts: number }> = [];
          const write = (e: GatewayEvent, seq: number, ts: number): boolean => {
            if (res.writableEnded) { cleanup(); return false; } // ended by a shutdown
            try {
              res.write(formatSse(e, seq, ts));
              lastWritten = seq;
              if (e.type === "final" || e.type === "error") { cleanup(); res.end(); return false; }
              return true;
            } catch { cleanup(); res.end(); return false; }
          };

          // Heartbeats carry the run's current max seq as the SSE id: so an idle client
          // keeps its resume cursor fresh (reconnect asks for `> seq` correctly).
          const heartbeat = setInterval(() => {
            if (res.writableEnded) { cleanup(); return; }
            try {
              const cur = registry.maxSeq(record.id);
              res.write(cur > 0 ? formatSse({ type: "heartbeat" }, cur, now()) : formatSse({ type: "heartbeat" }, undefined, now()));
            } catch { cleanup(); res.end(); }
          }, heartbeatMs);
          const cleanup = () => {
            if (closed) return; // idempotent: req close + final can both fire
            closed = true;
            clearInterval(heartbeat);
            unsub();
            registry.decRef(record.id);
            controls?.sinks.delete(res);
          };
          const unsub = registry.subscribe(record.id, (e, seq, ts) => {
            if (!live) { pending.push({ event: e, seq, ts }); return; }
            write(e, seq, ts);
          });
          req.on("close", cleanup);

          // Replay buffered events strictly after the resume point, in seq order.
          for (const { seq, ts, event } of registry.eventsAfter(record.id, lastEventId)) {
            if (!write(event, seq, ts)) return; // settled mid-replay → done
          }
          // Flush anything that arrived during replay (seq beyond what we just wrote), then go live.
          for (const p of pending) if (p.seq > lastWritten) { if (!write(p.event, p.seq, p.ts)) return; }
          live = true;

          // A run that already finished (and emitted no live tail) gets its buffered
          // replay above; close the stream now since no more events will come.
          if (record.status !== "running") { cleanup(); return void res.end(); }
          return;
        }

        // GET /runs/:id  → state (+ enough metadata for a UI to render a run card without the stream)
        if (req.method === "GET" && parts.length === 2) {
          return json(res, 200, {
            run_id: record.id,
            status: record.status,
            result: record.result?.answer,
            error: record.error,
            task: record.task,
            created_at: record.createdAt,
            last_activity: record.lastActivity,
            seq: record.nextSeq,
            iterations: record.result?.iterations,
            tool_calls: record.result?.toolCalls?.length,
            halted_by: record.result?.haltedBy,
          });
        }

        // DELETE /runs/:id  → cancel
        if (req.method === "DELETE" && parts.length === 2) {
          registry.abort(record.id);
          return json(res, 202, { run_id: record.id, status: "aborted" });
        }

        // POST /runs/:id/cancel  → wire-cancel (the client maps an aborted signal here)
        if (req.method === "POST" && parts.length === 3 && parts[2] === "cancel") {
          registry.abort(record.id);
          return json(res, 202, { run_id: record.id, status: "aborted" });
        }
      }

      return json(res, 404, { error: "not found" });
    } catch (e) {
      if (res.headersSent) { res.end(); return; }
      if (e instanceof HttpError) return json(res, e.status, { error: e.message });
      return json(res, 500, { error: "internal error" });
    }
  });
}
