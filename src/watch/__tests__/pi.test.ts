import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { parsePiEntry, piSession } from "../pi.js";
import { openWatchSplit, parseWatchArgs, WatchController } from "../watch.js";
import { DEFAULT_CONFIG } from "../config.js";
import { saveCards } from "../persist.js";
import { buildOpenCommand, watchArgv } from "../terminal.js";
import { tailTranscript } from "../sources.js";
import { applyEvent, EMPTY } from "../store.js";
import { groupItems } from "../ui.js";
import type { WatchEvent } from "../events.js";

vi.mock("../persist.js", () => ({
  saveCards: vi.fn(),
  loadSaved: () => [],
  loadLabels: () => ({}),
}));
const brainAsk = vi.hoisted(() =>
  vi.fn(async (_system: string, _user: string) => "because of step two"),
);
vi.mock("../brain.js", () => ({
  makeBrain: () => ({ name: "stub", ask: brainAsk }),
}));
const dir = mkdtempSync(join(tmpdir(), "pi watch "));
const file = join(dir, "session.jsonl");
const header = { type: "session", id: "pi-test", cwd: dir };
const message = (role: string, content: unknown, extra = {}) => ({
  type: "message",
  message: { role, content, ...extra },
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => rmSync(file, { force: true }));

it("only maps public Pi content, including errors and usage; joins calls by ID", () => {
  const events = [
    message("system", "private"),
    message("user", "hello"),
    message(
      "assistant",
      [
        { type: "thinking", thinking: "private" },
        { type: "text", text: "ok", textSignature: "private" },
        {
          type: "toolCall",
          id: "t",
          name: "bash",
          arguments: { command: "pwd" },
        },
      ],
      { usage: { input: 12, output: 4 } },
    ),
    message(
      "toolResult",
      [
        { type: "text", text: "oops" },
        { type: "image", data: "private" },
      ],
      { toolCallId: "t", isError: true },
    ),
    message("assistant", [], { stopReason: "error", errorMessage: "offline" }),
  ].flatMap((e) => parsePiEntry(e));
  expect(JSON.stringify(events)).not.toContain("private");
  expect(events.map((e) => e.kind)).toEqual([
    "prompt",
    "text",
    "tool",
    "usage",
    "tool-error",
    "model-error",
  ]);
  const cards = events.reduce((s, e) => applyEvent(s, e, 100), EMPTY).cards;
  expect(groupItems(cards).map((i) => i.call?.title)).toEqual([
    "you",
    "pi",
    "bash",
    "Pi error",
  ]);
  expect(cards.find((c) => c.key === "t")).toMatchObject({
    status: "error",
    output: "oops",
  });
});

it("binds the split to the exact Pi file and Orca handle, not Claude delivery", () => {
  writeFileSync(file, JSON.stringify(header) + "\n");
  const env = {
    PI_SESSION_FILE: file,
    PI_SESSION_ID: header.id,
    CLAUDE_CODE_SESSION_ID: "wrong",
    ORCA_TERMINAL_HANDLE: "term_abc",
  };
  const args = parseWatchArgs(["--agent", "pi"], env);
  expect(args).toMatchObject({
    session: header.id,
    cwd: dir,
    sessionFile: file,
  });
  expect(() =>
    parseWatchArgs(["--agent", "pi", "--session", "wrong"], env),
  ).toThrow(/match/);
  expect(() =>
    parseWatchArgs(["--agent", "pi", "--install-hooks"], env),
  ).toThrow(/read-only/);
  const launch = {
    ...args,
    session: header.id,
    cwd: dir,
    target: "wrong",
    claudePid: 1,
  };
  const argv = watchArgv("node", "cli", launch);
  expect(argv).not.toContain("--target");
  expect(parseWatchArgs(argv.slice(3), {})).toMatchObject(args);
  const plan = buildOpenCommand(argv, env);
  expect(plan).toMatchObject({
    kind: "orca",
    command: { args: expect.arrayContaining(["term_abc", "vertical"]) },
  });
  const c = new WatchController(launch, DEFAULT_CONFIG);
  c.send("test");
  expect(c.getState().target).toBeUndefined();
  expect(c.getState().cards.at(-1)?.output).toContain("not sent");
});

it("backfills and follows an incomplete Pi line exactly once", async () => {
  writeFileSync(file, JSON.stringify(message("user", "first")) + "\n");
  const abort = new AbortController();
  const events: WatchEvent[] = [];
  const tail = tailTranscript(
    file,
    (e) => events.push(e),
    abort.signal,
    undefined,
    parsePiEntry,
  );
  try {
    const line = JSON.stringify(message("assistant", "second"));
    appendFileSync(file, line.slice(0, 12));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events.map((e) => e.text)).toEqual(["first"]);
    appendFileSync(file, line.slice(12) + "\n");
    await vi.waitFor(
      () => expect(events.map((e) => e.text)).toEqual(["first", "second"]),
      { timeout: 2500 },
    );
  } finally {
    abort.abort();
    await tail;
  }
});

it("reads a long Pi header whole and names what is wrong with a bad one", () => {
  // the two-byte characters straddle the 64 KB read boundary
  const long = { ...header, note: "ż".repeat(70_000) };
  writeFileSync(file, JSON.stringify(long) + "\n" + JSON.stringify(message("user", "hi")));
  expect(piSession(file)).toMatchObject({ session: header.id, cwd: dir });
  const bad: Array<[string, RegExp]> = [
    ["", /no header yet/],
    ["{half", /Invalid Pi session header/],
    ["null\n", /Invalid Pi session header/],
    [JSON.stringify({ ...header, id: "../x" }), /Invalid Pi session header/],
    [JSON.stringify({ ...header, cwd: "relative" }), /Invalid Pi session header/],
    ["x".repeat(1_200_000), /too long/],
  ];
  for (const [content, error] of bad) {
    writeFileSync(file, content);
    expect(() => piSession(file)).toThrow(error);
  }
});

it("puts the selected plan excerpt, not the latest call, in the brain's prompt", async () => {
  writeFileSync(
    file,
    [
      header,
      message("assistant", [
        { type: "toolCall", id: "t", name: "bash", arguments: { command: "pwd" } },
      ]),
    ]
      .map((e) => JSON.stringify(e) + "\n")
      .join(""),
  );
  const c = new WatchController(
    { open: false, agent: "pi", session: header.id, cwd: dir, sessionFile: file },
    DEFAULT_CONFIG,
  );
  c.start();
  try {
    await vi.waitFor(() =>
      expect(c.getState().cards.map((card) => card.key)).toContain("t"),
    );
    brainAsk.mockClear();
    await c.ask("why?", undefined, 'SP · 2. Build\n[active] second "step"');
    const planned = brainAsk.mock.calls[0][1];
    expect(planned).toContain(JSON.stringify('SP · 2. Build\n[active] second "step"'));
    expect(planned).toContain("Question: why?");
    expect(planned).not.toContain("Selected activity:");
    expect(c.getState().cards.at(-1)).toMatchObject({
      type: "answer",
      input: "why?",
      output: "because of step two",
    });
    await c.ask("and now?");
    const plain = brainAsk.mock.calls[1][1];
    expect(plain).toContain("Selected activity:");
    expect(plain).not.toContain("Selected plan excerpt");
  } finally {
    await c.stop();
  }
});

it("sums Pi tokens from messages and standalone usage entries", async () => {
  writeFileSync(
    file,
    [
      header,
      message("assistant", "one", { usage: { input: 12, output: 4 } }),
      { type: "usage", usage: { input: 100 } },
    ]
      .map((e) => JSON.stringify(e) + "\n")
      .join(""),
  );
  const c = new WatchController(
    { open: false, agent: "pi", session: header.id, cwd: dir, sessionFile: file },
    DEFAULT_CONFIG,
  );
  c.start();
  try {
    await vi.waitFor(() => expect(c.getState().piTokens).toBe(116));
  } finally {
    await c.stop();
  }
});

it("carries --plan into the split it opens and into the pane's state", async () => {
  writeFileSync(file, JSON.stringify(header) + "\n");
  const log = join(dir, "orca.log");
  writeFileSync(join(dir, "orca"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n`, { mode: 0o755 });
  const env = { ORCA_TERMINAL_HANDLE: "term_abc", ORCA_CLI_BIN_DIR: dir };
  const base = ["--agent", "pi", "--session-file", file];
  const args = parseWatchArgs([...base, "--plan"], {});
  await openWatchSplit(args, env);
  expect(readFileSync(log, "utf8")).toContain("--plan");
  await openWatchSplit(parseWatchArgs(base, {}), env);
  expect(readFileSync(log, "utf8")).not.toContain("--plan");
  const c = new WatchController({ ...args, session: header.id, cwd: dir }, DEFAULT_CONFIG);
  expect(c.getState().startPlan).toBe(true);
});

it("saves Pi cards under their own key, never over a Claude session's", async () => {
  writeFileSync(file, JSON.stringify(header) + "\n");
  const save = vi.mocked(saveCards);
  const savedAs = async (extra: object) => {
    save.mockClear();
    await new WatchController({ open: false, session: header.id, cwd: dir, ...extra }, DEFAULT_CONFIG).stop();
    return save.mock.calls.map(([key]) => key);
  };
  expect(await savedAs({ agent: "pi", sessionFile: file })).toEqual(["pi-pi-test"]);
  expect(await savedAs({})).toEqual(["pi-test"]);
});
