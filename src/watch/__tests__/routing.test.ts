/**
 * Key routing and state isolation — the real pane rendered headless, driven by key
 * bytes. Each case asserts what the footer (the active tab) and the screen show.
 */
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import * as plan from "../plan.js";
import { render } from "ink";
import { useState } from "react";
import { renderWatchUi } from "../ui.js";
import type { Card } from '../store.js';

vi.setConfig({ testTimeout: 30_000 }); // many panes per test, and a busy machine

const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";
const ESC = "\x1b";
const CTRL_F = "\x06";

function state() {
  const now = Date.now();
  return {
    cards: [
      { key: "c1", type: "tool", via: "tachibot", tool: "grok_search", title: "tachibot · grok_search", source: "claude", depth: 0, status: "ok", ts: now - 60_000, ms: 1000, input: "alpha query", full: "alpha answer" },
      { key: "c2", type: "tool", via: "tachibot", tool: "kimi_thinking", title: "tachibot · kimi_thinking", source: "claude", depth: 0, status: "ok", ts: now - 30_000, ms: 2000, input: "beta problem", full: "beta answer" },
      { key: "a1", type: "answer", source: "watch", depth: 0, ts: now - 20_000, status: "info", title: "watch", input: "why beta?", output: "because beta" },
    ] as Card[],
    startedAt: now, untilReview: 3, session: "18d7a7df-test", cwd: "/tmp", brain: "codex", tachibot: "connected", memory: "1 files",
    reviewing: false, thinking: false, configFrom: [], layout: "stack", prompts: [], labels: {}, memoryList: [], dokoroSearch: false, mouse: false,
  };
}

/** Render, press keys one by one, return the last frame as plain text. */
async function run(keys: string[], cols = 100, rows = 34): Promise<string> {
  return runWith(state(), keys, cols, rows);
}
async function runWith(s: ReturnType<typeof state>, keys: string[], cols = 100, rows = 34): Promise<string> {
  const lines: string[] = [];
  const controller = {
    getState: () => s, subscribe: () => () => {},
    handleLine: (l: string) => { lines.push(l); return true; },
    ask: (q: string, key?: string, excerpt?: string) => { lines.push(q, excerpt ?? key ?? ''); },
    send() {}, cancelProposal() {}, loadTechniques: async () => {}, recommendTechniques: async () => {}, proposeTechnique() {},
  };
  const out = new EventEmitter() as EventEmitter & { columns: number; rows: number; isTTY: boolean; last: string; write: (s: string) => boolean };
  Object.assign(out, { columns: cols, rows, isTTY: true, last: "", write(t: string) { this.last = t; writes++; return true; } });
  // a key is handled once the pane stops drawing, however slow the machine is
  let writes = 0;
  const settled = async (quiet: number) => {
    for (let i = 0, seen = -1; i < 40 && seen !== writes; i++) {
      seen = writes;
      await new Promise((r) => setTimeout(r, quiet));
    }
  };
  const stdin = new EventEmitter();
  const q: string[] = [];
  Object.assign(stdin, { isTTY: true, setRawMode() {}, setEncoding() {}, ref() {}, unref() {}, read: () => q.shift() ?? null, resume() {}, pause() {} });
  const closed = renderWatchUi(controller as never, { stdout: out as never, stdin: stdin as never, debug: true, patchConsole: false, exitOnCtrlC: false });
  await vi.waitFor(() => expect(writes).toBeGreaterThan(0), { timeout: 10_000 });
  await settled(60);
  for (const k of keys) {
    q.push(k);
    stdin.emit("readable");
    await settled(25);
  }
  await settled(80);
  (run as unknown as { lines: string[] }).lines = lines;
  const frame = out.last;
  // close the pane (Ink hands back the instance of this stdout), or it would keep rendering
  // after the test took its mocks away
  render(null, { stdout: out as never }).unmount();
  await closed;
  return frame.replace(/\x1b\[[0-9;]*m|\x1b\]8;;[^\x07]*\x07/g, "");
}
const footer = (frame: string) => frame.trimEnd().split("\n").pop()!.trim().split(" ")[0];

describe('Pi Watch learning feed', () => {
  function session() {
    const s = { ...state(), agent: 'pi' };
    for (const card of s.cards) if (card.type === 'tool') card.source = 'pi';
    s.cards.push({ ...s.cards[0], key: 'pi-bash', via: undefined, source: 'pi', title: 'bash', tool: 'bash', input: 'pwd', full: 'pi-output-only', ts: Date.now() });
    return s;
  }
  it('separates native tools from TachiBot, with independent search and tab counts', async () => {
    const s = session();
    const first = await runWith(s, []);
    expect(first).toContain('CALLS 2');
    expect(first).toContain('PI WATCH 1');
    expect(first).not.toContain('pi-output-only');
    const pi = await runWith(s, [CTRL_F, 'beta', '\r', TAB]);
    expect(pi).toContain('pi-output-only');
    expect(pi).toContain('Explain ^L');
    expect(pi).not.toContain('beta answer');
    expect(footer(await runWith(s, [TAB, TAB]))).toBe('chat');
    expect(await run([TAB])).not.toContain('PI WATCH');
  });
  it('browses earlier Pi questions and folds details in a stacked pane', async () => {
    const s = session();
    const t = s.cards.at(-1)!.ts;
    s.cards.push({ ...s.cards.at(-1)!, key: 'pi-old', title: 'read', tool: 'read', input: 'older-file', full: 'older-result', ts: t-5000 });
    Object.assign(s, {prompts: [{ts:t-6000,text:'Older request'}, {ts:t-1000,text:'Latest request'}]});
    const click = (row:number) => `\x1b[<0;4;${row}M`;
    const frame = await runWith(s, [TAB], 80, 24);
    expect(frame).toContain('2/2 calls');
    expect(frame).toContain('older-file');
    expect(frame).not.toContain('model trace off');
    const closed = await runWith(s, [TAB, click(4)], 80, 24);
    expect(closed).toContain('▸ Details');
    expect(closed).not.toContain('pi-output-only');
    const old = await runWith(s, [TAB, click(4), click(5)], 80, 24);
    expect(old).toContain('1/2 calls');
    expect(old).toContain('Older request');
    expect(old).toContain('older-result');
    expect(await runWith(s, [TAB, '\x1b[<64;4;5M'], 80, 24)).toContain('older-result');
    expect(await runWith(s, [TAB, '\r'], 80, 24)).toContain('▸ Details');
  });
  it('opens by mouse and asks the reviewer about exactly the selected tool', async () => {
    const click = (x:number,y:number) => `\x1b[<0;${x};${y}M`;
    const s = session();
    const frame = await runWith(s, [click(20,3),click(4,2)]);
    expect(footer(frame)).toBe('chat');
    expect((run as unknown as {lines:string[]}).lines).toEqual([expect.stringContaining('Explain this Pi bash'), 'pi-bash']);
    expect(footer(await runWith(s, [TAB, '\x0c']))).toBe('chat');
  });
});

describe("key routing", () => {
  it("Tab rings forward and Shift+Tab back", async () => {
    expect(footer(await run([TAB]))).toBe("calls");
    expect(footer(await run([TAB, TAB, TAB, TAB, TAB]))).toBe("memory");
    expect(footer(await run([TAB, TAB, TAB, TAB, TAB, TAB]))).toBe("home");
    expect(footer(await run([SHIFT_TAB]))).toBe("memory");
    expect(footer(await run([TAB, TAB, SHIFT_TAB]))).toBe("calls");
  });

  it("Esc backs out exactly one layer", async () => {
    // search with a query → Esc clears the search, stays in CALLS
    expect(footer(await run([TAB, CTRL_F, "a", "l", "p", "h", "a", ESC]))).toBe("calls");
    // a second Esc goes HOME
    expect(footer(await run([TAB, CTRL_F, "a", ESC, ESC]))).toBe("home");
    // typed text: Esc clears it first, the tab stays
    const typed = await run([TAB, TAB, "h", "i", ESC]);
    expect(footer(typed)).toBe("chat");
  });

  it("a search in CALLS never filters CHAT", async () => {
    const frame = await run([TAB, CTRL_F, "a", "l", "p", "h", "a", "\r", TAB]);
    expect(footer(frame)).toBe("chat");
    expect(frame).toContain("because beta"); // the chat is unfiltered
    expect(frame).not.toContain("filter ›");
  });

  it("the CALLS search filters the calls", async () => {
    const frame = await run([TAB, CTRL_F, "b", "e", "t", "a", "\r"]);
    expect(frame).toContain("kimi_thinking");
    expect(frame).toContain("1 of 2 calls");
  });

  it("the help overlay owns the keys while open", async () => {
    const frame = await run(["?", TAB]);
    expect(frame).toContain("KEYS · HOME");
    expect(footer(frame)).toBe("home"); // Tab did not switch tabs under the overlay
    expect(await run(["?", ESC])).not.toContain("KEYS ·");
  });

  it("letters typed into the ask input never trigger shortcuts", async () => {
    const frame = await run([TAB, TAB, "g", "?", "G"]);
    expect(footer(frame)).toBe("chat");
    expect(frame).not.toContain("KEYS ·");
    expect(frame).toContain("g?G");
  });
});

describe("PLAN accordion", () => {
  it("clicks a task and the whole-plan header in the real pane", async () => {
    const mock = vi.spyOn(plan, 'usePlan').mockImplementation(() => {
      const [opened, setOpened] = useState(new Set<string>());
      const [offset, setOffset] = useState(0);
      return { snapshot: { label: 'SP', activity: 'Claude working', rows: [['done', 'first step', '1. Prepare'], ['active', 'second step', '2. Build']] }, opened, setOpened, offset, setOffset };
    });
    try {
      const open = [TAB, TAB, TAB];
      const frame = await run(open);
      expect(footer(frame)).toBe('plan');
      expect(frame).toContain('Claude working');
      const y = frame.split('\n').findIndex(line => line.includes('Expand all')) + 1;
      expect(y).toBeGreaterThan(0);
      const click = (row: number) => `\x1b[<0;4;${row}M`;
      const one = await run([...open, click(y + 1)]);
      expect(one).toContain('first step');
      expect(one).not.toContain('second step');
      const all = await run([...open, click(y)]);
      expect(all).toContain('second step');
      expect(all).toContain('Collapse all');
      expect(await run([...open, click(y), click(y)])).not.toContain('first step');
      const ask = `\x1b[<0;7;${y + 2}M`;
      expect(footer(await run([...open, ask, 'why?', '\r']))).toBe('chat');
      const sent = () => (run as unknown as { lines: string[] }).lines;
      expect(sent()).toEqual(['why?', 'SP · 2. Build\n[active] second step']);
      await run([...open, click(y + 1), click(y + 2), 'how?', '\r']);
      expect(sent()).toEqual(['how?', 'SP · 1. Prepare\n[done] first step']);
      const openCol = frame.split('\n')[y - 1].indexOf('Open') + 1;
      const filtered = await run([...open, `\x1b[<0;${openCol};${y}M`]);
      expect(filtered).not.toContain('1. Prepare');
      expect(filtered).toContain('2. Build');
    } finally { mock.mockRestore(); }
  });

  it("does not present a plan nobody is working on as current", async () => {
    const mock = vi.spyOn(plan, 'usePlan').mockImplementation(() => {
      const [opened, setOpened] = useState(new Set<string>());
      const [offset, setOffset] = useState(0);
      return { snapshot: { label: 'SP latest', title: 'mini agents', visible: false, activity: 'Preview', rows: [['todo', 'first step', '1. Format']] }, opened, setOpened, offset, setOffset };
    });
    try {
      const open = [TAB, TAB, TAB];
      const idle = await run(open);
      expect(idle).toContain('No plan in progress');
      expect(idle).not.toContain('mini agents');
      expect(idle).not.toContain('1. Format');
      const shown = await run([...open, '\r']);
      expect(shown).toContain('mini agents (not in progress)');
      expect(shown).toContain('1. Format');
      const rows = shown.split('\n');
      const y = rows.findIndex(line => line.trimEnd().endsWith(' Hide')) + 1;
      const click = `\x1b[<0;${rows[y - 1].indexOf('Hide') + 1};${y}M`;
      expect(await run([...open, '\r', click])).not.toContain('mini agents');
    } finally { mock.mockRestore(); }
  });

  it("opens on PLAN when asked to, and Clear clears a finished plan for this session", async () => {
    const mock = vi.spyOn(plan, 'usePlan').mockImplementation(() => {
      const [opened, setOpened] = useState(new Set<string>());
      const [offset, setOffset] = useState(0);
      return { snapshot: { label: 'SP', rows: [['done', 'only step', '1. Ship']] }, opened, setOpened, offset, setOffset };
    });
    let works = true;
    const clear = vi.spyOn(plan, 'clearFinished').mockImplementation((_cwd, _session, done) => done(works));
    try {
      const s = { ...state(), startPlan: true };
      const frame = await runWith(s, []);
      expect(footer(frame)).toBe('plan');
      const rows = frame.split('\n');
      const y = rows.findIndex(line => line.includes(' Clear ')) + 1;
      expect(y).toBeGreaterThan(0);
      const click = `\x1b[<0;${rows[y - 1].indexOf('Clear') + 1};${y}M`;
      expect(await runWith(s, [click])).toContain('Cleared from Watch');
      expect(clear).toHaveBeenCalledWith('/tmp', '18d7a7df-test', expect.any(Function));
      works = false;
      expect(await runWith(s, [click])).toContain('Could not clear');
    } finally { mock.mockRestore(); clear.mockRestore(); }
  });

  it("clearFinished runs the HUD's clear for the session and reports its exit code", async () => {
    const fs = await import("node:fs");
    const dir = fs.mkdtempSync("/tmp/tw-clear-");
    const python = (code: number) => fs.writeFileSync(`${dir}/python3`, `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/args'\nexit ${code}\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
    try {
      const cleared = () => new Promise<boolean>(resolve => plan.clearFinished(dir, "s-1", resolve));
      python(0);
      expect(await cleared()).toBe(true);
      const args = fs.readFileSync(`${dir}/args`, "utf8").trim().split("\n");
      expect(args[0]).toMatch(/\.claude\/plan_hud\.py$/);
      expect(args.slice(1)).toEqual(["clear", "--session", "s-1"]);
      python(1);
      expect(await cleared()).toBe(false);
    } finally { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("mouse in MEMORY", () => {
  it("the wheel over the document scrolls it, even in the wide layout", async () => {
    const s = state();
    // a real file to read
    (s as { memoryList: string[] }).memoryList = ["long.md"];
    const fs = await import("node:fs");
    const dir = fs.mkdtempSync("/tmp/tw-");
    fs.writeFileSync(`${dir}/long.md`, Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join("\n\n"));
    (s as { cwd: string }).cwd = dir;
    (s as { layout: string }).layout = "split";
    const frame = await runWith(s, [SHIFT_TAB, "\x1b[<65;120;15M", "\x1b[<65;120;15M"], 160);
    expect(frame).toMatch(/7–[0-9]+ \/ [0-9]+ · [0-9]+%/);
    expect(footer(frame)).toBe("memory");
  });
});

describe("MEMORY reader keys", () => {
  it("^O jumps to the next heading and ^R shows the raw markdown", async () => {
    const fs = await import("node:fs");
    const dir = fs.mkdtempSync("/tmp/tw-o-");
    fs.writeFileSync(`${dir}/doc.md`, ["# Top", "", ...Array.from({ length: 40 }, (_, i) => `para ${i}`), "## Second part", "", ...Array.from({ length: 40 }, (_, i) => `more ${i}`)].join("\n"));
    const s = state();
    Object.assign(s, { cwd: dir, memoryList: ["doc.md"] });
    const jumped = await runWith(s, [SHIFT_TAB, "\x0f"], 120, 30);
    expect(jumped).toMatch(/▍ Second part/);
    const raw = await runWith(state() && Object.assign(state(), { cwd: dir, memoryList: ["doc.md"] }), [SHIFT_TAB, "\x12"], 120, 30);
    expect(raw).toContain("# Top");
    expect(raw).toContain("RAW");
  });
});

describe("card tabs", () => {
  it("opens on OUTPUT; clicking INPUT shows the input", async () => {
    const s = state();
    const f1 = await runWith(s, [TAB], 100, 34);
    expect(f1).toMatch(/ OUTPUT +INPUT \d+ /);
    expect(f1).toContain("beta answer");
    const count = (f: string) => f.split("beta problem").length - 1; // the call list shows it once as the row hint
    expect(count(f1)).toBe(1);
    const rows = f1.split("\n");
    const y = rows.findIndex((l) => / INPUT \d+ /.test(l));
    const x = rows[y].indexOf(" INPUT") + 3;
    const f2 = await runWith(state(), [TAB, `\x1b[<0;${x};${y + 1}M`, "\x1b[<0;1;1m"], 100, 34);
    expect(count(f2)).toBe(2);
    expect(f2).not.toContain("beta answer");
  });
});

describe("a stopped call", () => {
  it("reads as stopped, not as an error", async () => {
    const s = state();
    Object.assign(s.cards[1], { status: "stopped", full: "Stopped while running, so there is no result." });
    const frame = await runWith(s, [TAB]);
    expect(frame).toMatch(/■ .*kimi_thinking/);
    expect(frame).toContain(" stopped ");
    expect(frame).toContain("so there is no result");
    expect(frame).not.toContain("✗ tachibot");
  });
});

describe("models carousel", () => {
  it("MODELS shows one juror answer at a time; ] flips to the next", async () => {
    const now = Date.now();
    const s = state();
    s.cards = [
      { key: "j1", type: "tool", via: "tachibot", tool: "jury", title: "tachibot · jury", source: "claude", depth: 0, status: "ok", ts: now - 9000, ms: 8000, input: "q", full: "JURY PANEL (3/3 responded)\n- A: grok\n\nVERDICT\nShip it." },
      { key: "m1", type: "span", title: "openrouter:x-ai/grok-4.7", source: "tachibot", depth: 1, status: "ok", ts: now - 8800, ms: 3000, output: "GROK SAYS ship", full: "GROK SAYS ship" },
      { key: "m2", type: "span", title: "openrouter:moonshotai/kimi-k3", source: "tachibot", depth: 1, status: "ok", ts: now - 8700, ms: 4000, output: "KIMI SAYS wait", full: "KIMI SAYS wait" },
      { key: "m3", type: "span", title: "openai:gpt-6.1-sol", source: "tachibot", depth: 1, status: "ok", ts: now - 8600, ms: 5000, output: "SOL SAYS ship", full: "SOL SAYS ship" },
    ] as never;
    const f1 = await runWith(s, [TAB], 110, 34);
    const rows = f1.split("\n");
    const y = rows.findIndex((l) => / MODELS \d+ /.test(l));
    expect(y).toBeGreaterThan(0);
    const x = rows[y].indexOf(" MODELS") + 3;
    const s2 = { ...s };
    const f2 = await runWith(s2, [TAB, `\x1b[<0;${x};${y + 1}M`, "\x1b[<0;1;1m"], 110, 34);
    expect(f2).toMatch(/◂ 1 \/ 3 ▸/);
    expect(f2).toContain("GROK SAYS ship");
    expect(f2).not.toContain("KIMI SAYS wait");
    const f3 = await runWith({ ...s }, [TAB, `\x1b[<0;${x};${y + 1}M`, "]", "\x1b[<0;1;1m"], 110, 34);
    expect(f3).toMatch(/◂ 2 \/ 3 ▸/);
    expect(f3).toContain("KIMI SAYS wait");
  });
});
