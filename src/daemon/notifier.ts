import type { Config } from '../config.ts';
import type { Run } from '../control/run.ts';
import { isAsking } from '../core/session-state.ts';
import { windowName } from '../format.ts';
import type { LimitStatus, SessionSummary } from '../model.ts';
import type { Store } from '../store/store.ts';

export interface Notice {
  title: string;
  text: string;
}

/** Shows a notice on the desktop. The words are arguments, and never part of a script. */
export function showNotice(run: Run, { title, text }: Notice, platform = process.platform): Promise<unknown> {
  if (platform === 'darwin') {
    const script = 'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run';
    return run('osascript', ['-', title, text], script);
  }
  return run('notify-send', ['--app-name=agent-fleet', '--', title, text]);
}

export interface NotifierOptions {
  store: Store;
  config: () => Config;
  show: (notice: Notice) => void;
  /** Nothing is told of what began before this. */
  since: number;
}

/** A question may be answered at once by the user who is right there. */
const questionGraceMs = 5000;
const hour = 60 * 60 * 1000;

const asks: Record<string, string> = { idle_prompt: 'Your turn', permission_prompt: 'Asks for permission' };

/**
 * Tells the user what they would otherwise have to look for: a session that began to wait, and a plan's
 * window that is nearly used up. Each is told once. It names the project or directory and nothing of
 * what was said.
 */
export class Notifier {
  readonly #options: NotifierOptions;
  /** When the wait that was last told of began, by session. */
  readonly #told = new Map<string, number>();

  constructor(options: NotifierOptions) {
    this.#options = options;
  }

  sessions(now: number): void {
    const { store, config, show, since } = this.#options;
    const sessions = store.sessions();
    const waiting = sessions.filter((session) => {
      const { id, state, stateAt } = session;
      if (state !== 'waiting' || stateAt < since || this.#told.get(id) === stateAt) return false;
      return !isAsking(session) || now - stateAt >= questionGraceMs;
    });
    for (const id of this.#told.keys())
      if (!sessions.some((session) => session.id === id)) this.#told.delete(id);
    if (waiting.length === 0) return;
    const wanted = config()['notify.waiting'];
    for (const session of waiting) {
      this.#told.set(session.id, session.stateAt);
      if (wanted)
        show({ title: this.#placeOf(session), text: asks[session.waitingFor ?? ''] ?? 'Has a question' });
    }
  }

  limits(all: LimitStatus[], now: number): void {
    const { store, config, show } = this.#options;
    for (const { account, windows } of all) {
      for (const { name, used, resetsAt } of windows) {
        const percent = config()['notify.limit-percent'];
        if (percent === 0 || used < percent) continue;
        // The time of the reset can be told a little differently from one reading to the next.
        const window = `limit:${account.id}:${name}:${resetsAt === null ? 'open' : Math.round(resetsAt / hour)}`;
        if (!store.tellOnce(window, now)) continue;
        show({ title: `${account.name}: ${windowName(name)} window`, text: `${Math.floor(used)} % used` });
      }
    }
  }

  #placeOf({ projectId, cwd }: SessionSummary): string {
    const project = projectId === null ? undefined : this.#options.store.project(projectId)?.name;
    return project ?? cwd?.split('/').filter(Boolean).at(-1) ?? 'A session';
  }
}
