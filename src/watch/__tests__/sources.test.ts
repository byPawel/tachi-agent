/** The transcript tail against a real file: what a read boundary or a truncation must not lose. */
import fs, { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tailClaudeTranscript } from "../sources.js";

let dir: string;
let file: string;
let texts: string[];
let abort: AbortController;
let tail: Promise<void> | undefined;

const line = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n";
const follow = (backfill?: number) => {
  tail = tailClaudeTranscript(file, (e) => texts.push(e.text), abort.signal, backfill);
};
/** Resolves once the tail has read the file up to its current end. */
async function caughtUp(): Promise<void> {
  const size = fs.statSync(file).size;
  await vi.waitFor(() => expect(readTo).toBe(size), { timeout: 3000 });
}
let readTo = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tw-tail-"));
  file = join(dir, "s.jsonl");
  texts = [];
  readTo = 0;
  abort = new AbortController();
  const read = fs.readSync as (fd: number, buf: Buffer, at: number, length: number, position: number) => number;
  vi.spyOn(fs, "readSync").mockImplementation(((fd: number, buf: Buffer, at: number, length: number, position: number) => {
    const n = read(fd, buf, at, length, position);
    readTo = position + n;
    return n;
  }) as typeof fs.readSync);
});
afterEach(async () => {
  abort.abort();
  await tail;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it("keeps a character whose bytes arrive in two reads", async () => {
  writeFileSync(file, line("first"));
  follow();
  const bytes = Buffer.from(line("zażółć"));
  const middle = bytes.indexOf(Buffer.from("ż")) + 1;
  appendFileSync(file, bytes.subarray(0, middle));
  await caughtUp();
  expect(texts).toEqual(["first"]);
  appendFileSync(file, bytes.subarray(middle));
  await vi.waitFor(() => expect(texts).toEqual(["first", "zażółć"]), { timeout: 3000 });
});

it("reads the first line of a truncated file, though the old one ended mid-line", async () => {
  writeFileSync(file, line("first") + line("an unfinished one").slice(0, -9));
  follow();
  await caughtUp();
  writeFileSync(file, line("new"));
  await vi.waitFor(() => expect(texts).toEqual(["first", "new"]), { timeout: 3000 });
});

it("drops only the line the backfill starts in", async () => {
  writeFileSync(file, line("old") + line("cut") + line("whole"));
  follow(line("whole").length + 5);
  await vi.waitFor(() => expect(texts).toEqual(["whole"]), { timeout: 3000 });
});
