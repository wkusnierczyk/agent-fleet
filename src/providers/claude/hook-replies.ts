import type { DriverResult } from '../../control/dispatcher.ts';
import type { Replies } from '../../core/provider.ts';
import { isAsking } from '../../core/session-state.ts';
import type { Action, Operation, Session } from '../../model.ts';
import type { Store } from '../../store/store.ts';

import type { HookEvent } from './hook-event.ts';

/** How long a message or an interrupt waits for a tool call to answer. */
const patienceMs = 10 * 60 * 1000;
/** How long a stop waits for one before the process is signalled. */
const stopPatienceMs = 10 * 1000;
/** A session may look idle for a moment before the turn it was asked in shows. */
const settleMs = 3000;

const stopReason = 'Interrupted from the agent-fleet console.';

/** The calls of one message are announced one by one; this long after the first, the last has been. */
const sameMessageMs = 5000;

/** The reply that ends a turn. */
function halt(event: string): object {
  const denied = { permissionDecision: 'deny', permissionDecisionReason: stopReason };
  // `continue` alone would still let the call run.
  return {
    continue: false,
    stopReason,
    ...(event === 'PreToolUse' && { hookSpecificOutput: { hookEventName: event, ...denied } }),
  };
}

interface Waiting {
  action: Action;
  text: string;
  /** For a stop: goes on to the next way. */
  resolve?: (result: DriverResult) => void;
}

/**
 * Reaches a session through the replies to its hooks, wherever it runs. Claude Code waits for each
 * reply, so what is to be said waits here for the next fitting event. With nothing waiting the reply
 * is empty and changes nothing.
 * https://code.claude.com/docs/en/hooks#json-output
 */
export class HookReplies implements Replies {
  readonly #store: Store;
  readonly #waiting = new Map<string, Waiting[]>();
  /** When each session's turn was ended here, until its next one. */
  readonly #ended = new Map<string, number>();

  constructor(store: Store) {
    this.#store = store;
  }

  send(operation: Operation, session: Session, action: Action, text: string): Promise<DriverResult> {
    const entry: Waiting = { action, text };
    this.#waiting.set(session.id, [...(this.#waiting.get(session.id) ?? []), entry]);
    if (operation !== 'stop') return Promise.resolve({ outcome: 'pending' });
    return new Promise((resolve) => {
      entry.resolve = resolve;
    });
  }

  /** The reply to an event. Called while the session waits, so it only looks at what is at hand. */
  reply(
    event: Pick<HookEvent, 'name' | 'sessionId' | 'agentId'>,
    now: number,
  ): { body: object; halted: boolean } {
    const none = { body: {}, halted: false };
    const own = event.agentId === null;
    if (own && (event.name === 'UserPromptSubmit' || event.name === 'SessionStart')) {
      // A new turn: what was to end the one before has nothing left to end. A stop still stands.
      this.#ended.delete(event.sessionId);
      this.#finishAll(event.sessionId, 'interrupt', 'The turn ended by itself.', now);
      return none;
    }
    const calls = event.name === 'PreToolUse' || event.name === 'PostToolBatch';
    // The model can call several tools at once. Each call has to be denied, or it runs.
    const endedAt = this.#ended.get(event.sessionId);
    if (own && calls && endedAt !== undefined && now - endedAt < sameMessageMs) {
      return { body: halt(event.name), halted: true };
    }

    const entries = this.#waiting.get(event.sessionId);
    if (!entries) return none;
    const halting = entries.find(({ action }) => action.operation !== 'message');
    // To a subagent's event the reply ends that subagent alone. That is right for a stop, on the way to
    // the end of the session; an interrupt waits for the session's own next event.
    if (halting && calls && (own || halting.action.operation === 'stop')) {
      if (own) {
        this.#ended.set(event.sessionId, now);
        this.#finishAll(event.sessionId, 'interrupt', null, now);
        this.#finishAll(event.sessionId, 'stop', null, now);
      }
      return { body: halt(event.name), halted: own };
    }
    if (own && event.name === 'Stop' && halting) {
      this.#finishAll(event.sessionId, 'interrupt', 'The turn ended by itself.', now);
      this.#finishAll(event.sessionId, 'stop', null, now);
      return none;
    }
    if (own && (event.name === 'PostToolBatch' || event.name === 'Stop')) {
      const messages = entries.filter(({ action }) => action.operation === 'message');
      if (messages.length === 0) return none;
      for (const message of messages) this.#finish(event.sessionId, message, 'done', null, now);
      const additionalContext = messages
        .map(
          ({ text }) =>
            `The user sent this message from the agent-fleet console while you were working:\n\n${text}`,
        )
        .join('\n\n');
      return {
        body: { hookSpecificOutput: { hookEventName: event.name, additionalContext } },
        halted: false,
      };
    }
    return none;
  }

  /** Closes every interrupt, or every stop, that waits: one end of the turn is the end for all. */
  #finishAll(sessionId: string, operation: Operation, reason: string | null, now: number): void {
    for (const entry of [...(this.#waiting.get(sessionId) ?? [])]) {
      if (entry.action.operation === operation) this.#finish(sessionId, entry, 'done', reason, now);
    }
  }

  /** Closes what can no longer be answered, or has waited long enough. */
  sweep(now: number): void {
    for (const [sessionId, at] of this.#ended) if (now - at >= sameMessageMs) this.#ended.delete(sessionId);
    for (const [sessionId, entries] of this.#waiting) {
      const session = this.#store.session(sessionId);
      for (const entry of [...entries]) {
        const { operation, requestedAt } = entry.action;
        const message = operation === 'message';
        const waited = now - requestedAt;
        const resting = session && session.state !== 'working' && !isAsking(session) && waited > settleMs;
        if (!session || session.state === 'ended') {
          this.#finish(sessionId, entry, message ? 'failed' : 'done', 'The session ended first.', now);
        } else if (resting) {
          const why = message ? 'The turn ended before it could be delivered.' : 'The turn ended by itself.';
          this.#finish(sessionId, entry, message ? 'failed' : 'done', why, now);
        } else if (waited > (operation === 'stop' ? stopPatienceMs : patienceMs)) {
          this.#finish(sessionId, entry, 'failed', 'No tool call came that could be answered.', now);
        }
      }
    }
  }

  #finish(
    sessionId: string,
    entry: Waiting,
    outcome: 'done' | 'failed',
    reason: string | null,
    now: number,
  ): void {
    const left = (this.#waiting.get(sessionId) ?? []).filter((each) => each !== entry);
    if (left.length > 0) this.#waiting.set(sessionId, left);
    else this.#waiting.delete(sessionId);
    // A stop is not over with its turn: the process is next, whatever came of this.
    if (entry.resolve) entry.resolve({ outcome: 'next' });
    else {
      Object.assign(entry.action, { outcome, reason, finishedAt: now });
      this.#store.updateAction(entry.action);
    }
  }

  /** Lets go of what waits, when the daemon stops. */
  close(now: number): void {
    for (const [sessionId, entries] of this.#waiting) {
      for (const entry of [...entries])
        this.#finish(sessionId, entry, 'failed', 'The daemon was stopped first.', now);
    }
  }
}
