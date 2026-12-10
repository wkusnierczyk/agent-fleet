import type { Action, ControlPlan, Mechanism, Operation, Session } from './model.ts';

/** How the command and the pages write things. Nothing here needs Node. */

/** A count in three figures or so: 950, 12.3k, 4.56M. */
export function shortCount(count: number): string {
  for (const [size, unit] of [
    [1e9, 'G'],
    [1e6, 'M'],
    [1e3, 'k'],
  ] as const) {
    // Rounding can carry over into the next unit: 999,999 is 1.00M, not 1000k.
    if (count >= size * 0.9995) return `${(count / size).toPrecision(3)}${unit}`;
  }
  return String(count);
}

export function shortAge(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

const waits: Record<string, string> = {
  idle_prompt: 'waiting: your turn',
  permission_prompt: 'waiting: permission',
  question: 'waiting: question',
};

export function sessionState({ state, waitingFor }: Pick<Session, 'state' | 'waitingFor'>): string {
  return state === 'waiting' ? (waits[waitingFor ?? ''] ?? `waiting: ${waitingFor}`) : state;
}

const windows: Record<string, string> = { five_hour: '5-hour', seven_day: 'weekly' };
export const windowName = (name: string): string => windows[name] ?? name.replaceAll('_', ' ');

const ways: Record<Mechanism, string> = {
  hook: 'at its next tool call',
  tmux: 'now, with keys in its tmux pane',
  iterm2: 'now, with keys in its iTerm2 tab',
  signal: 'now, with a signal to its process',
  sdk: 'now',
};

/** How an operation would be done, as the end of a sentence; the reason when it is refused. */
export function describePlan(operation: Operation, plan: ControlPlan): string {
  if ('refused' in plan) return plan.refused;
  const [first, second] = plan.mechanisms;
  if (operation === 'stop' && first === 'hook' && second === 'signal') {
    return 'once its next tool call has ended the turn, or after ten seconds';
  }
  return first ? ways[first] : '';
}

const done: Record<Operation, string> = {
  interrupt: 'Interrupted',
  stop: 'Stopped',
  message: 'Message delivered',
};
const wanted: Record<Operation, string> = { interrupt: 'Interrupt', stop: 'Stop', message: 'Message' };
const through: Record<Mechanism, string> = {
  hook: 'hooks',
  tmux: 'tmux',
  iterm2: 'iTerm2',
  signal: 'a signal',
  sdk: 'the console',
};

/** What became of an action, in a sentence. */
export function describeAction({ operation, mechanism, outcome, reason }: Action): string {
  const by = mechanism ? ` through ${through[mechanism]}` : '';
  const why = reason ? ` ${reason}` : '';
  if (outcome === 'done') return `${done[operation]}${by}.${why}`;
  if (outcome === 'pending') return `${wanted[operation]} waits for its next tool call.`;
  return `${wanted[operation]} ${outcome}${outcome === 'failed' ? by : ''}:${why || ' no reason was given.'}`;
}
