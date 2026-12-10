import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Operation, Session } from '../model.ts';
import type { Driver, DriverResult } from './dispatcher.ts';
import { type ProcessRow, psColumns, readProcesses } from './process-table.ts';
import type { Run } from './run.ts';

export interface StopOptions {
  run: Run;
  /** The session as it is on record now. */
  current: (sessionId: string) => Session | undefined;
  kill?: (pid: number, signal: 'SIGTERM') => void;
  /** How often the process table is read while waiting. */
  lookMs?: number;
  /** How long a running git is waited for. */
  gitMs?: number;
  /** How long the session has to end after the signal. */
  exitMs?: number;
}

/** Start times are told to the second, and rounded one way or the other. */
const sameStartMs = 2000;
/** Between two git commands of one line there is a moment without git. */
const quietLooks = 3;

/** Whether git runs anywhere below a process. */
export function runsGit(processes: Map<number, ProcessRow>, pid: number): boolean {
  for (const row of processes.values()) {
    if (basename(row.command) !== 'git') continue;
    const seen = new Set<number>();
    for (let up: ProcessRow | undefined = row; up && !seen.has(up.pid); up = processes.get(up.parent)) {
      if (up.pid === pid) return true;
      seen.add(up.pid);
    }
  }
  return false;
}

/**
 * Ends a session's process with SIGTERM, which Claude Code answers by closing the session; it can be
 * resumed later. The signal goes only to the very process on record, by number and start, and not while
 * git is at work under it, which could leave a repository locked or half written.
 */
export class StopDriver implements Driver {
  readonly #options: Required<StopOptions>;

  constructor(options: StopOptions) {
    const kill = (pid: number, signal: 'SIGTERM') => void process.kill(pid, signal);
    this.#options = { kill, lookMs: 250, gitMs: 30_000, exitMs: 10_000, ...options };
  }

  /** The processes as they are, when the session's own is among them. */
  async #look({ pid, pidStartedAt }: Session): Promise<Map<number, ProcessRow> | 'gone' | 'unknown'> {
    const { code, out } = await this.#options.run('ps', psColumns);
    const processes = readProcesses(code === 0 ? out : '');
    if (processes.size === 0 || pid === null || pidStartedAt === null) return 'unknown';
    const row = processes.get(pid);
    return row && Math.abs(row.startedAt - pidStartedAt) <= sameStartMs ? processes : 'gone';
  }

  async send(operation: Operation, session: Session): Promise<DriverResult> {
    if (operation !== 'stop') return { outcome: 'failed', reason: 'A signal only stops a session.' };
    const { lookMs, gitMs, exitMs, kill, current } = this.#options;

    let waited = 0;
    for (let quiet = 0; quiet < quietLooks; ) {
      const processes = await this.#look(session);
      if (processes === 'gone') return { outcome: 'done', reason: 'It had ended already.' };
      if (processes === 'unknown') {
        return { outcome: 'failed', reason: 'Its process could not be made sure of, so no signal was sent.' };
      }
      const busy = session.pid !== null && runsGit(processes, session.pid);
      if (!busy && waited === 0) break; // no git to begin with
      quiet = busy ? 0 : quiet + 1;
      if (waited >= gitMs) break;
      await sleep(lookMs);
      waited += lookMs;
    }
    // The last look was just now: the number is still that of the process. It has to hold this session
    // still, too, and not one that took its place while git was waited for.
    const now = current(session.id);
    if (!now || now.state === 'ended' || now.pid !== session.pid) {
      return { outcome: 'done', reason: 'It had ended already.' };
    }
    try {
      kill(session.pid as number, 'SIGTERM');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return { outcome: 'done' };
      return { outcome: 'failed', reason: 'The signal could not be sent.' };
    }
    for (let left = exitMs; left > 0; left -= lookMs) {
      await sleep(lookMs);
      if ((await this.#look(session)) === 'gone') return { outcome: 'done' };
    }
    return { outcome: 'failed', reason: 'It was asked to end and is still running. It was not forced.' };
  }
}
