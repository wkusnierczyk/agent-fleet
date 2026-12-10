import type { Session } from '../model.ts';
import type { Store } from '../store/store.ts';
import { applySignal, createSession, type Signal } from './session-state.ts';

/** Whether a process exists. One that belongs to another user does, though it cannot be signalled. */
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** With no process on record, a session this long without activity counts as ended. */
export const silentSessionMs = 12 * 60 * 60 * 1000;

const keepEventsMs = 30 * 24 * 60 * 60 * 1000;

/** Joins the signals about each session, from every source, on its id. */
export class Correlator {
  readonly #store: Store;
  readonly #exists: (pid: number) => boolean;
  /** Lowered where a source lists the running sessions, so that one it does not list is soon seen to be over. */
  silentMs = silentSessionMs;

  constructor(store: Store, exists: (pid: number) => boolean = processExists) {
    this.#store = store;
    this.#exists = exists;
  }

  /** Whether a session is known to run, whatever else is known of it. */
  isRunning: (sessionId: string) => boolean = () => false;

  /** Called with each session a signal was about. */
  onSession: (session: Session) => void = () => {};

  /** Takes a signal and returns the session as it is now. */
  signal(signal: Signal): Session {
    const known = this.#store.session(signal.sessionId);
    if (!known) {
      const session = createSession(signal);
      this.#store.insertSession(session);
      this.onSession(session);
      return session;
    }
    const patch = applySignal(known, signal);
    this.#store.updateSession(patch);
    const session = { ...known, ...patch };
    this.onSession(session);
    return session;
  }

  /**
   * Ends the sessions that stopped without saying so: the process is gone, or there is none on record
   * and nothing was heard for `silentMs`.
   */
  sweep(now: number): void {
    for (const { id, pid, lastActivityAt } of this.#store.sessions()) {
      const gone = pid === null ? now - lastActivityAt > this.silentMs : !this.#exists(pid);
      if (!gone || this.isRunning(id)) continue;
      const at = pid === null ? lastActivityAt : now;
      this.#store.updateSession({
        id,
        state: 'ended',
        stateAt: at,
        waitingFor: null,
        waitingAgentId: null,
        endedAt: at,
        endReason: pid === null ? 'silent' : 'process_gone',
      });
    }
    this.#store.pruneEvents(now - keepEventsMs);
    this.#store.pruneLimitReadings(now - keepEventsMs);
  }
}
