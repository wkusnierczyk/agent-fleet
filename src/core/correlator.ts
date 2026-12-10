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

/** Where a source takes what it finds. */
export interface SignalSink {
  signal(signal: Signal): Session;
  /** Lowered by a source that lists the running sessions, so that one it does not list is soon seen to be over. */
  silentMs: number;
}

/** Joins the signals about each session, from every source, on its id. */
export class Correlator implements SignalSink {
  readonly #store: Store;
  readonly #exists: (pid: number) => boolean;
  /** For sessions of no account; those of an account have its own. */
  silentMs = silentSessionMs;
  readonly #silentMs = new Map<number, number>();

  constructor(store: Store, exists: (pid: number) => boolean = processExists) {
    this.#store = store;
    this.#exists = exists;
  }

  /** Whether a session is known to run, whatever else is known of it. */
  isRunning: (sessionId: string) => boolean = () => false;

  /** Called with each session a signal was about. */
  onSession: (session: Session) => void = () => {};

  /** The same for what is found in an account's directory: it belongs to that account. */
  forAccount(account: number): SignalSink {
    const silence = this.#silentMs;
    return {
      signal: (signal) => this.signal({ ...signal, account }),
      get silentMs() {
        return silence.get(account) ?? silentSessionMs;
      },
      set silentMs(ms) {
        silence.set(account, ms);
      },
    };
  }

  /** Takes a signal and returns the session as it is now. */
  signal(signal: Signal): Session {
    if (signal.pid != null) this.#replace(signal.pid, signal.sessionId, signal.at);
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
   * A process holds one session at a time. When it is seen with another than before, as after `/clear`,
   * the one before has ended: whatever is done to the process from now on is done to the new one.
   */
  #replace(pid: number, sessionId: string, at: number): void {
    for (const id of this.#store.othersOn(pid, sessionId)) {
      const ended = {
        state: 'ended',
        waitingFor: null,
        waitingAgentId: null,
        endReason: 'replaced',
      } as const;
      this.#store.updateSession({ id, ...ended, stateAt: at, endedAt: at });
    }
  }

  /**
   * Ends the sessions that stopped without saying so: the process is gone, or there is none on record
   * and nothing was heard for `silentMs`.
   */
  sweep(now: number): void {
    for (const { id, pid, lastActivityAt, account } of this.#store.sessions()) {
      const silentMs = account === null ? this.silentMs : (this.#silentMs.get(account) ?? silentSessionMs);
      const gone = pid === null ? now - lastActivityAt > silentMs : !this.#exists(pid);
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
