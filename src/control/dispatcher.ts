import type { Action, ControlPlan, Mechanism, Operation, Session } from '../model.ts';
import type { Store } from '../store/store.ts';
import { type LiveStatus, planControl } from './plan.ts';

export interface DriverResult {
  /** `next` did its part, and leaves the rest to the next way. `pending` is finished by the driver. */
  outcome: 'done' | 'pending' | 'failed' | 'next';
  reason?: string;
}

/** One way of reaching sessions. It does an operation it was planned for, and says how that went. */
export interface Driver {
  send(operation: Operation, session: Session, action: Action, text: string): Promise<DriverResult>;
}

export interface DispatcherOptions {
  store: Store;
  drivers: Partial<Record<Mechanism, Driver>>;
  /** Asks the session's process what it is doing at this moment. */
  live: (sessionId: string) => LiveStatus | null;
  /** Whether the console runs a session itself. */
  managed?: (sessionId: string) => boolean;
  now?: () => number;
}

/**
 * The one way by which the console does anything to a session. It chooses how, does one thing at a time
 * to each session, and logs everything, what it refuses included.
 */
export class Dispatcher {
  readonly #store: Store;
  readonly #drivers: Partial<Record<Mechanism, Driver>>;
  readonly #live: (sessionId: string) => LiveStatus | null;
  readonly #managed: (sessionId: string) => boolean;
  readonly #now: () => number;
  /** The last thing asked of each session; the next waits for it. */
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor({ store, drivers, live, managed = () => false, now = Date.now }: DispatcherOptions) {
    this.#store = store;
    this.#drivers = drivers;
    this.#live = live;
    this.#managed = managed;
    this.#now = now;
  }

  /** Closes what a daemon that has ended left waiting: the replies were lost with it. */
  recover(): void {
    for (const action of this.#store.actions()) {
      if (action.outcome === 'pending') this.#finish(action, 'failed', 'The daemon was restarted first.');
    }
  }

  /** What would be done now. Undefined for a session that is not known. */
  plan(operation: Operation, sessionId: string): ControlPlan | undefined {
    // Asked first, because asking can bring news of the session.
    const live = this.#live(sessionId);
    const session = this.#store.session(sessionId);
    if (!session) return undefined;
    const hooked = this.#drivers.hook !== undefined && this.#store.hasHooks(sessionId);
    const plan = planControl(operation, session, { live, hooked, managed: this.#managed(sessionId) });
    if ('refused' in plan) return plan;
    const mechanisms = plan.mechanisms.filter((mechanism) => this.#drivers[mechanism]);
    return mechanisms.length > 0 ? { mechanisms } : { refused: 'This version has no way to do that.' };
  }

  /** Does it, and resolves to its entry in the log. Undefined for a session that is not known. */
  send(operation: Operation, sessionId: string, text = ''): Promise<Action | undefined> {
    const before = this.#queues.get(sessionId) ?? Promise.resolve();
    const sent = before.then(() => this.#send(operation, sessionId, text));
    const settled = sent.catch(() => {});
    this.#queues.set(sessionId, settled);
    void settled.then(() => {
      if (this.#queues.get(sessionId) === settled) this.#queues.delete(sessionId);
    });
    return sent;
  }

  /** Resolves when nothing asked for so far is still being done. */
  async settled(): Promise<void> {
    await Promise.all(this.#queues.values());
  }

  async #send(operation: Operation, sessionId: string, text: string): Promise<Action | undefined> {
    const first = this.plan(operation, sessionId);
    if (!first) return undefined;
    const action = this.#store.addAction({
      ...{ sessionId, operation, mechanism: null, reason: null },
      ...{ outcome: 'pending', requestedAt: this.#now(), finishedAt: null },
    });
    if ('refused' in first) return this.#finish(action, 'refused', first.refused);

    let failure = '';
    const tried = new Set<Mechanism>();
    for (;;) {
      // Planned again for each way: what was right for the first may not be for the second.
      const plan = this.plan(operation, sessionId);
      const mechanism =
        plan && 'mechanisms' in plan ? plan.mechanisms.find((each) => !tried.has(each)) : undefined;
      const session = this.#store.session(sessionId);
      if (!mechanism || !session) {
        const why = failure || (plan && 'refused' in plan ? plan.refused : 'It could not be reached.');
        return this.#finish(action, 'failed', why);
      }
      tried.add(mechanism);
      action.mechanism = mechanism;
      this.#store.updateAction(action);
      let result: DriverResult;
      try {
        result = (await this.#drivers[mechanism]?.send(operation, session, action, text)) ?? {
          outcome: 'failed',
        };
      } catch (error) {
        result = { outcome: 'failed', reason: (error as Error).message };
      }
      if (result.outcome === 'pending') return action; // its driver finishes it
      if (result.outcome === 'done') return this.#finish(action, 'done', result.reason ?? null);
      failure = [failure, result.reason].filter(Boolean).join(' ');
    }
  }

  #finish(action: Action, outcome: Action['outcome'], reason: string | null): Action {
    Object.assign(action, { outcome, reason, finishedAt: this.#now() });
    this.#store.updateAction(action);
    return action;
  }
}
