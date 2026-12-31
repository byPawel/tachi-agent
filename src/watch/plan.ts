import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { useEffect, useState } from 'react';
import wrapAnsi from 'wrap-ansi';

type Step = ['done' | 'active' | 'todo', string, string];
export interface Snapshot { label: string; rows: Step[]; title?: string; id?: string; activity?: string; visible?: boolean }
export type PlanFilter = 'All' | 'Open' | 'Done';
export interface PlanLine { text: string; target?: string; state: Step[0]; first: boolean; excerpt: string; prefix: string }
const marks = { done: '✓', active: '▶', todo: '○' };

// Keep the watcher read-only. Plan selection and checkbox parsing belong to the HUD.
export function usePlan(enabled: boolean, cwd: string, session: string) {
  const [snapshot, setSnapshot] = useState<Snapshot>({ label: 'Loading…', rows: [] });
  const [opened, setOpened] = useState(new Set<string>());
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = () => {
      execFile('python3', [join(homedir(), '.claude/plan_hud.py'), '--json', '--session', session],
        { cwd, timeout: 4000, signal: abort.signal, maxBuffer: 4 * 1024 * 1024 }, (err, output) => {
          if (abort.signal.aborted) return;
          try {
            if (err) throw err;
            const next = JSON.parse(output) as Snapshot;
            if (!Array.isArray(next.rows) || typeof next.label !== 'string' || !next.rows.every(r => Array.isArray(r) && r.length === 3 && r.every(v => typeof v === 'string') && Object.hasOwn(marks, r[0]))) throw Error();
            setSnapshot(next);
          } catch {
            setSnapshot({ label: 'Cannot read Plan HUD · check ~/.claude/plan_hud.py --json', rows: [] });
          }
          timer = setTimeout(poll, 2500);
        });
    };
    poll();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [enabled, cwd, session]);
  return { snapshot, opened, setOpened, offset, setOffset };
}

export function clearFinished(cwd: string, session: string, callback: (success: boolean) => void) {
  execFile('python3', [join(homedir(), '.claude/plan_hud.py'), 'clear', '--session', session], { cwd, timeout: 4000 }, err => callback(!err));
}

/** `showIdle`: also list a plan the HUD found on disk but nobody is working on. */
export function planLines(found: Snapshot, opened: Set<string>, width: number, filter: PlanFilter = 'All', showIdle = false) {
  // An older HUD sends no `visible`; its plans are shown as before.
  const idle = found.visible === false && found.rows.length > 0;
  const hidden = idle && !showIdle;
  const plan = hidden ? { ...found, rows: [] } : found;
  const groups = new Map<string, Step[]>();
  for (const step of plan.rows) {
    const group = step[2] || 'Checklist';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(step);
  }
  const lines: PlanLine[] = [];
  const headings: string[] = [];
  const add = (prefix: string, text: string, state: Step[0], excerpt: string, target?: string) => {
    const indent = prefix.length + (target ? 6 : 0);
    const parts = wrapAnsi(text, Math.max(6, width - indent - 2), { hard: true }).split('\n');
    parts.forEach((part, i) => lines.push({ text: part, prefix: i ? ' '.repeat(indent) : prefix, first: !i, state, target, excerpt }));
  };
  for (const [heading, steps] of groups) {
    const done = steps.filter(s => s[0] === 'done').length;
    const state = done === steps.length ? 'done' : steps.some(s => s[0] === 'active') ? 'active' : 'todo';
    const mark = done && state === 'todo' ? '◐' : marks[state];
    const open = opened.has(heading);
    const visible = steps.filter(([s]) => filter === 'All' || (filter === 'Done') === (s === 'done'));
    if (!visible.length) continue;
    headings.push(heading);
    const context = `${plan.title || plan.label} · ${heading}`;
    const excerpt = [context, ...steps.map(([s, text]) => `[${s}] ${text}`)].join('\n');
    const n = Math.floor(5 * done / steps.length);
    const bar = width >= 58 ? '━'.repeat(n) + '─'.repeat(5 - n) + ' ' : '';
    add(`${open ? '▾' : '▸'} ${mark} `, `${bar}${done}/${steps.length}   ${heading}`, state, excerpt, heading);
    if (open) for (const [status, text] of visible) add(`  │ ${marks[status]} `, text, status, `${context}\n[${status}] ${text}`);
  }
  const done = plan.rows.filter(r => r[0] === 'done').length;
  const total = plan.rows.length;
  const all = headings.length > 0 && headings.every(h => opened.has(h));
  const pct = total ? Math.floor(done * 100 / total) : 0;
  const size = Math.max(4, Math.min(20, width - 34));
  const filled = Math.floor(size * pct / 100);
  const progress = `${'━'.repeat(filled)}${'─'.repeat(size-filled)}  ${pct}%  ·  ${done}/${total} steps`;
  const labels = [all ? 'Collapse all' : 'Expand all', 'All', 'Open', 'Done'];
  if (total && total === done) labels.unshift('Clear');
  if (hidden) labels.splice(0, labels.length, 'Show last plan');
  else if (idle) labels.push('Hide');
  let x = 1;
  const controls = labels.map(label => {
    const text = ` ${label} `;
    const from = x;
    x += text.length + 1;
    return { label, text, from, to: x - 2 };
  });
  const name = found.title || found.label;
  return { lines, headings, all, controls, progress, title: hidden ? 'No plan in progress' : idle ? `${name} (not in progress)` : name, total, done, hidden };
}

export function togglePlan(opened: Set<string>, heading: string) {
  const next = new Set(opened);
  if (next.has(heading)) next.delete(heading); else next.add(heading);
  return next;
}
