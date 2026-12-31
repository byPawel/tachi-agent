/** The real usePlan, polling a stand-in for the HUD script (a fake `python3` on the PATH). */
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePlan, type Snapshot } from "../plan.js";

vi.setConfig({ testTimeout: 20_000 });
let dir: string;
let seen: Snapshot;
let app: ReturnType<typeof render> | undefined;

const hud = (output: string, code = 0) => {
  writeFileSync(join(dir, "out"), output);
  writeFileSync(join(dir, "code"), String(code));
};
const mount = () => {
  const Probe = () => { seen = usePlan(true, dir, "s-1").snapshot; return null; };
  const stdout = Object.assign(new EventEmitter(), { columns: 80, rows: 24, write: () => true });
  app = render(createElement(Probe), { stdout: stdout as never, patchConsole: false, exitOnCtrlC: false });
};
const good = JSON.stringify({ label: "SP", rows: [["active", "step", "1. Build"]] });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tw-plan-"));
  writeFileSync(join(dir, "python3"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/args'\ncat '${dir}/out'\nexit "$(cat '${dir}/code')"\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
});
afterEach(() => {
  app?.unmount();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("reports a failing HUD, then recovers on a later poll", async () => {
  hud(good, 1); // valid output, but the script failed
  mount();
  await vi.waitFor(() => expect(seen.label).toMatch(/Cannot read Plan HUD/), { timeout: 8000 });
  expect(seen.rows).toEqual([]);
  hud(good);
  await vi.waitFor(() => expect(seen).toEqual(JSON.parse(good)), { timeout: 8000 });
  expect(readFileSync(join(dir, "args"), "utf8").trim().split("\n").slice(1)).toEqual(["--json", "--session", "s-1"]);
});

it.each([
  ["broken JSON", "{half"],
  ["no rows", JSON.stringify({ label: "SP" })],
  ["an unknown step state", JSON.stringify({ label: "SP", rows: [["later", "step", "1. Build"]] })],
])("refuses %s", async (_name, output) => {
  hud(output);
  mount();
  await vi.waitFor(() => expect(seen.label).toMatch(/Cannot read Plan HUD/), { timeout: 8000 });
});
