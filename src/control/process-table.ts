import { basename } from 'node:path';
import type { Surface } from '../model.ts';
import type { Store } from '../store/store.ts';
import type { Run } from './run.ts';

export interface ProcessRow {
  pid: number;
  parent: number;
  startedAt: number;
  /** Such as `ttys003`; null for a process with no terminal. */
  tty: string | null;
  command: string;
}

/** What `ps` is asked for. */
export const psColumns = ['-axo', 'pid=,ppid=,stat=,lstart=,tty=,comm='];

/**
 * Reads what `ps` gives for `psColumns`, as macOS and Linux write it. A process that has ended, and only
 * waits for its parent to take note, is left out.
 */
export function readProcesses(text: string): Map<number, ProcessRow> {
  const rows = new Map<number, ProcessRow>();
  for (const line of text.split('\n')) {
    const found =
      /^\s*(\d+)\s+(\d+)\s+([^\sZ]\S*)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(\S+)\s+(.*\S)\s*$/.exec(
        line,
      );
    if (!found) continue;
    const [, pid, parent, , started = '', tty = '', command = ''] = found;
    rows.set(Number(pid), {
      pid: Number(pid),
      parent: Number(parent),
      startedAt: Date.parse(`${started} UTC`), // see `run`
      tty: /^(\?+|-)$/.test(tty) ? null : tty,
      command,
    });
  }
  return rows;
}

/** Reads `tmux list-panes -a -F '#{pane_tty} #{pane_id}'`: the pane on each terminal. */
export function readPanes(text: string): Map<string, string> {
  const panes = new Map<string, string>();
  for (const line of text.split('\n')) {
    const found = /^\/dev\/(\S+) (%\d+)$/.exec(line.trim());
    if (found?.[1] && found[2]) panes.set(found[1], found[2]);
  }
  return panes;
}

/** Where a process can be reached: its tmux pane, its iTerm2 tab, or neither. */
export function findSurface(
  processes: Map<number, ProcessRow>,
  panes: Map<string, string>,
  pid: number,
): { surface: Surface | null; tty: string | null; pane: string | null } {
  const tty = processes.get(pid)?.tty ?? null;
  if (tty === null) return { surface: null, tty, pane: null };
  const pane = panes.get(tty);
  if (pane) return { surface: 'tmux', tty, pane };
  // A tmux server may itself have been started from an iTerm2 tab; its panes were dealt with above.
  const seen = new Set<number>();
  for (let row = processes.get(pid); row && !seen.has(row.pid); row = processes.get(row.parent)) {
    seen.add(row.pid);
    const name = basename(row.command);
    if (name.startsWith('tmux')) break;
    if (name === 'iTerm2' || name.startsWith('iTermServer')) return { surface: 'iterm2', tty, pane: null };
  }
  return { surface: 'terminal', tty, pane: null };
}

/** Start times are told to the second, and rounded one way or the other. */
const sameStartMs = 2000;

/** Keeps each running session's process, terminal and surface, and notices when its process is another. */
export class ProcessTable {
  readonly #store: Store;
  readonly #run: Run;

  constructor(store: Store, run: Run) {
    this.#store = store;
    this.#run = run;
  }

  async poll(now: () => number = Date.now): Promise<void> {
    const sessions = this.#store.sessions().filter(({ pid }) => pid !== null);
    if (sessions.length === 0) return;
    const ps = await this.#run('ps', psColumns);
    if (ps.code !== 0) return;
    const processes = readProcesses(ps.out);
    if (!processes.has(process.pid)) return; // not a list to draw conclusions from
    // Without tmux, or with no server running, there are no panes.
    const tmux = await this.#run('tmux', ['list-panes', '-a', '-F', '#{pane_tty} #{pane_id}']);
    const panes = readPanes(tmux.code === 0 ? tmux.out : '');

    for (const { id, pid } of sessions) {
      const session = this.#store.session(id);
      if (!session || session.state === 'ended' || pid === null || session.pid !== pid) continue;
      const row = processes.get(pid);
      const another =
        row && session.pidStartedAt !== null && Math.abs(row.startedAt - session.pidStartedAt) > sameStartMs;
      if (!row || another) {
        const ended = {
          state: 'ended',
          waitingFor: null,
          waitingAgentId: null,
          endReason: 'process_gone',
        } as const;
        this.#store.updateSession({ id, ...ended, stateAt: now(), endedAt: now() });
        continue;
      }
      const found = { pidStartedAt: row.startedAt, ...findSurface(processes, panes, pid) };
      const changed = Object.entries(found).some(
        ([key, value]) => session[key as keyof typeof found] !== value,
      );
      if (changed) this.#store.updateSession({ id, ...found });
    }
  }
}
