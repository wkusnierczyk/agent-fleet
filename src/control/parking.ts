import { existsSync } from 'node:fs';
import type { ParkResult, ResumeResult } from '../model.ts';
import type { Store } from '../store/store.ts';
import type { Dispatcher } from './dispatcher.ts';
import type { Run } from './run.ts';

export interface ParkingOptions {
  store: Store;
  dispatcher: Dispatcher;
  run: Run;
  exists?: (directory: string) => boolean;
  now?: () => number;
}

/** A path as one word for a shell. */
const quoted = (path: string): string =>
  /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;

/**
 * Parks a project: stops every session it has, and remembers which, so that they can be taken up
 * again. Claude Code has no pause; a stopped session goes on from its transcript when it is resumed.
 */
export class Parking {
  readonly #options: Required<ParkingOptions>;

  constructor(options: ParkingOptions) {
    this.#options = { exists: existsSync, now: Date.now, ...options };
  }

  async park(projectId: number): Promise<ParkResult> {
    const { store, dispatcher, now } = this.#options;
    const sessions = store.sessions().filter((session) => session.projectId === projectId);
    store.markParked(projectId);
    const result: ParkResult = { stopped: [], running: [] };
    await Promise.all(
      sessions.map(async ({ id }) => {
        // Remembered first: should the daemon end in the middle, nothing is lost.
        store.parkSession(id, projectId, now());
        const action = await dispatcher.send('stop', id);
        if (action?.outcome === 'done' || store.session(id)?.state === 'ended') {
          // The next look at its process would show it too; whoever asks now is to see it.
          if (store.session(id)?.state !== 'ended') {
            const ended = {
              state: 'ended',
              waitingFor: null,
              waitingAgentId: null,
              endReason: 'parked',
            } as const;
            store.updateSession({ id, ...ended, stateAt: now(), endedAt: now() });
          }
          result.stopped.push(id);
        } else {
          result.running.push({ sessionId: id, reason: action?.reason ?? 'It could not be stopped.' });
        }
      }),
    );
    return result;
  }

  /** Starts the parked sessions in new tmux windows, or says what starts each. */
  async resume(projectId: number): Promise<ResumeResult[]> {
    const { store, run, exists } = this.#options;
    store.unmarkParked(projectId);
    const parked = store.parkedSessions(projectId);
    const tmux = parked.length > 0 && (await run('tmux', ['has-session'])).code === 0;
    const results: ResumeResult[] = [];
    for (const { sessionId, directory } of parked) {
      // The id came in from outside, and goes into a command.
      const usable = /^[\w-]+$/.test(sessionId) && !sessionId.startsWith('-');
      if (!usable || directory === null || !exists(directory)) {
        const reason = usable
          ? `Its directory is not there any more${directory ? `: ${directory}` : ''}.`
          : 'Its id is not one.';
        results.push({ sessionId, started: false, command: null, reason });
        continue;
      }
      const command = `cd ${quoted(directory)} && claude --resume ${sessionId}`;
      const window = ['new-window', '-d', '-c', directory, 'claude', '--resume', sessionId];
      const { code, err } = tmux ? await run('tmux', window) : { code: null, err: '' };
      const started = code === 0;
      const reason = started
        ? null
        : tmux
          ? `tmux did not start it: ${err.trim()}`
          : 'No tmux is running to start it in.';
      results.push({ sessionId, started, command, reason });
    }
    return results;
  }
}
