import { idlePrompt, isAsking } from '../core/session-state.ts';
import type { ControlPlan, Mechanism, Operation, Session } from '../model.ts';

/** What a session's own process says of it at this moment. */
export type LiveStatus = 'busy' | 'idle' | 'waiting';

export interface Handles {
  /** Asked of the process just now; null when it does not say. */
  live: LiveStatus | null;
  /** Whether the session's hooks report to the daemon, so that a reply can reach it. */
  hooked: boolean;
  /** Whether the console runs the session itself. */
  managed: boolean;
}

const question =
  'It has a question on screen. Answer it there: a key sent now could be taken for the answer.';
const unreachable = 'It can be reached neither through its hooks nor through its terminal.';

/**
 * How an operation would reach a session, or why it is refused.
 *
 * A key goes to whatever is on the screen, and on a permission prompt it is an answer. So keys are only
 * for a session whose own process says, at this very moment, that it is busy (for Escape) or at its
 * prompt (for a message). Neither the stored state nor the absence of a question is enough.
 */
export function planControl(
  operation: Operation,
  session: Session,
  { live, hooked, managed }: Handles,
): ControlPlan {
  if (session.state === 'ended') return { refused: 'The session has ended.' };
  if (managed) {
    const resting = session.state === 'idle' || session.waitingFor === idlePrompt;
    if (operation === 'interrupt' && resting) return { refused: 'It is not working.' };
    return { mechanisms: ['sdk'] };
  }
  const asking = isAsking(session) || live === 'waiting';
  const keys: Mechanism[] =
    session.surface === 'tmux' || session.surface === 'iterm2' ? [session.surface] : [];
  const hook: Mechanism[] = hooked ? ['hook'] : [];
  const working = live === 'busy' || (live === null && session.state === 'working');
  const ways = (mechanisms: Mechanism[], otherwise: string): ControlPlan =>
    mechanisms.length > 0 ? { mechanisms } : { refused: otherwise };

  if (operation === 'stop') {
    if (session.pid === null) return { refused: 'Its process is not known.' };
    return { mechanisms: [...(working && !asking ? hook : []), 'signal'] };
  }
  // The reply to a hook comes once the question is answered.
  if (asking) return ways(hook, question);

  if (operation === 'interrupt') {
    if (!working) return { refused: 'It is not working.' };
    return ways([...(live === 'busy' ? keys : []), ...hook], unreachable);
  }
  if (working) {
    return ways(
      hook,
      'It is working, and without the hooks a message has to wait until it is at its prompt.',
    );
  }
  const atPrompt = live === 'idle' && (session.state === 'idle' || session.waitingFor === idlePrompt);
  return ways(atPrompt ? keys : [], 'It is at its prompt, and its terminal cannot be typed into from here.');
}
