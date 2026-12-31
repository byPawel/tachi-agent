/** A call the user interrupts is not a failure: Claude Code marks its result `stopped_during_run`. */
import { describe, expect, it } from "vitest";
import { councilPhases } from "../cards.js";
import { parseClaudeEntry, type WatchEvent } from "../events.js";
import { shouldReview } from "../policy.js";
import { applyEvent, EMPTY, stats } from "../store.js";

const call = { type: "assistant", timestamp: "2026-12-30T13:42:15.000Z", message: { content: [{ type: "tool_use", id: "t1", name: "mcp__tachibot-mcp__grok_search", input: { query: "q" } }] } };
const result = (extra: object) => ({
  type: "user", timestamp: "2026-12-30T13:42:30.000Z", ...extra,
  message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "The user doesn't want to proceed with this tool use. STOP what you are doing" }] },
});
const cardOf = (...entries: unknown[]) => entries.flatMap((e) => parseClaudeEntry(e)).reduce((s, e) => applyEvent(s, e), EMPTY);

describe("a call stopped while running", () => {
  const stopped = result({ toolCallEnded: "stopped_during_run", toolDenialKind: "user-rejected" });

  it("is shown as stopped, without the instructions meant for Claude", () => {
    const { cards } = cardOf(call, stopped);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ status: "stopped", ms: 15_000 });
    expect(cards[0].full).toMatch(/^Stopped while running/);
    expect(cards[0].full).not.toContain("STOP what you are doing");
    expect(stats(cards).errors).toBe(0);
  });

  it("does not trigger an error review", () => {
    const events = parseClaudeEntry(stopped);
    expect(events).toHaveLength(1);
    expect(shouldReview(events, events, 1e9)).toBeUndefined();
  });

  it("stays stopped when the trace later reports how the cancelled call ended", () => {
    const span: WatchEvent = { source: "tachibot", kind: "span", id: "tb:1", tool: "grok_search", spanKind: "tool", text: "tool grok_search", ts: Date.parse(call.timestamp) + 50 };
    let state = cardOf(call);
    state = applyEvent(state, span);
    state = applyEvent(state, parseClaudeEntry(stopped)[0]);
    for (const kind of ["model-error", "model"] as const) state = applyEvent(state, { ...span, kind, text: "aborted", ms: 16_000 });
    expect(state.cards[0]).toMatchObject({ status: "stopped", ms: 15_000 });
  });

  it("leaves a real failure an error", () => {
    expect(cardOf(call, result({})).cards[0].status).toBe("error");
  });

  it("marks a council phase stopped only when nothing in it answered", () => {
    const at = (tool: string, status: string, ts: number) => ({ tool, status, ts });
    const rest = [at("grok_reason", "ok", 3), at("nextThought", "ok", 4), at("gemini_judge", "ok", 5)];
    const first = (...search: Array<ReturnType<typeof at>>) => councilPhases([...search, ...rest])[0].status;
    expect(first(at("grok_search", "stopped", 1))).toBe("stopped");
    expect(first(at("grok_search", "stopped", 1), at("grok_search", "ok", 2))).toBe("ok");
  });
});
