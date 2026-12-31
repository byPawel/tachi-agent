import { closeSync, openSync, readSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  clip,
  formatArgs,
  fullText,
  summarizeToolInput,
  type WatchEvent,
} from "./events.js";

const MAX_HEADER_BYTES = 1024 * 1024;

/** The first line, however many reads it takes; decoded whole, so no character is cut. */
function firstLine(fd: number): string {
  const chunks: Buffer[] = [];
  let size = 0;
  while (size <= MAX_HEADER_BYTES) {
    const buf = Buffer.alloc(65536);
    const chunk = buf.subarray(0, readSync(fd, buf));
    const end = chunk.indexOf(10);
    chunks.push(end < 0 ? chunk : chunk.subarray(0, end));
    size += chunk.length;
    if (end >= 0 || !chunk.length) return Buffer.concat(chunks).toString("utf8");
  }
  throw Error("Pi session header is too long");
}

function parseHeader(line: string) {
  if (!line.trim()) throw Error("Pi session file has no header yet");
  try {
    return JSON.parse(line);
  } catch {
    throw Error("Invalid Pi session header");
  }
}

export function piSession(file?: string, expected?: string) {
  if (!file)
    throw Error(
      "Pi needs --session-file or PI_SESSION_FILE (use tw pi --list).",
    );
  const sessionFile = resolve(file);
  const fd = openSync(sessionFile, "r");
  try {
    const h = parseHeader(firstLine(fd));
    if (
      h?.type !== "session" ||
      typeof h.id !== "string" ||
      !/^[\w-]+$/.test(h.id) ||
      typeof h.cwd !== "string" ||
      !isAbsolute(h.cwd)
    )
      throw Error("Invalid Pi session header");
    if (expected && expected !== h.id)
      throw Error("Pi session ID does not match the file");
    return { sessionFile, session: h.id as string, cwd: h.cwd as string };
  } finally {
    closeSync(fd);
  }
}

type Block = {
  type?: string;
  text?: string;
  name?: string;
  id?: string;
  arguments?: unknown;
};

/** An append-only activity feed, not a reconstruction of Pi's current context tree. */
export function parsePiEntry(entry: unknown, now = Date.now()): WatchEvent[] {
  const e = entry as {
    type?: string;
    timestamp?: string;
    message?: {
      role?: string;
      content?: unknown;
      timestamp?: number;
      toolCallId?: string;
      isError?: boolean;
      stopReason?: string;
      errorMessage?: string;
      usage?: { input?: number; output?: number };
    };
    usage?: { input?: number; output?: number };
  };
  const m = e?.message;
  if (
    e?.type !== "usage" &&
    (e?.type !== "message" ||
      !m ||
      !["user", "assistant", "toolResult"].includes(m.role ?? ""))
  )
    return [];
  const ts = Date.parse(e.timestamp ?? "") || m?.timestamp || now;
  const base = { source: "pi" as const, ts };
  const events: WatchEvent[] = [];
  const blocks: Block[] =
    typeof m?.content === "string"
      ? [{ type: "text", text: m.content }]
      : Array.isArray(m?.content)
        ? m.content
        : [];
  const text = blocks
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
  if (m?.role === "toolResult" && typeof m.toolCallId === "string") {
    events.push({
      ...base,
      kind: m.isError ? "tool-error" : "tool-ok",
      id: m.toolCallId,
      text: clip(text),
      output: clip(text),
      outputFull: fullText(text, 20000),
    });
  } else if (m?.role === "user" || m?.role === "assistant") {
    if (text.trim())
      events.push({
        ...base,
        kind: m.role === "user" ? "prompt" : "text",
        text: clip(text),
        outputFull: fullText(text, 20000),
      });
    if (m.role === "assistant") {
      for (const b of blocks) {
        if (
          b?.type !== "toolCall" ||
          typeof b.name !== "string" ||
          typeof b.id !== "string"
        )
          continue;
        const input = summarizeToolInput(b.name, b.arguments);
        const tool = /^mcp__tachibot[-_]mcp__(.+)$/.exec(b.name)?.[1];
        events.push({
          ...base,
          kind: "tool",
          id: b.id,
          tool: tool ?? b.name,
          via: tool ? "tachibot" : undefined,
          input,
          inputFull: formatArgs(b.arguments),
          text: `${clip(b.name)}: ${input}`,
        });
      }
      if (m.stopReason === "error")
        events.push({
          ...base,
          kind: "model-error",
          text: clip(m.errorMessage || "Pi model error"),
        });
    }
  }
  const usage = e.type === "usage" ? e.usage : m?.usage;
  if (usage)
    events.push({
      ...base,
      kind: "usage",
      text: "Pi usage",
      tokensIn: usage.input,
      tokensOut: usage.output,
    });
  return events;
}
