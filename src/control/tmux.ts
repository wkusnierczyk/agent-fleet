import type { Session } from '../model.ts';
import { type Keyboard, KeysError } from './keys.ts';
import type { Run } from './run.ts';

/** The keys of a session in a tmux pane. */
export class Tmux implements Keyboard {
  readonly #run: Run;

  constructor(run: Run) {
    this.#run = run;
  }

  async #tmux(...args: string[]): Promise<string> {
    const { code, out, err } = await this.#run('tmux', args);
    if (code !== 0) throw new KeysError(`tmux did not do it${err.trim() ? `: ${err.trim()}` : ''}.`);
    return out;
  }

  /** The session's pane, when it still is the session's and takes keys. */
  async #pane({ pane, tty }: Session): Promise<string> {
    if (!pane || !tty) throw new KeysError('Its tmux pane is not known.');
    const out = await this.#tmux(
      'display-message',
      '-p',
      '-t',
      pane,
      '#{pane_tty} #{pane_in_mode} #{pane_dead}',
    );
    const [at, mode, dead] = out.trim().split(' ');
    if (at !== `/dev/${tty}` || dead === '1') throw new KeysError('Its tmux pane is another one now.');
    // In copy mode the keys would go to tmux itself.
    if (mode !== '0') throw new KeysError('Its tmux pane is in copy mode.');
    return pane;
  }

  async screen(session: Session): Promise<string> {
    return this.#tmux('capture-pane', '-p', '-t', await this.#pane(session));
  }

  async escape(session: Session): Promise<void> {
    await this.#tmux('send-keys', '-t', await this.#pane(session), 'Escape');
  }

  async type(session: Session, text: string): Promise<void> {
    // As a bracketed paste, so that a new line in it is a new line and not Enter.
    const keys = text.includes('\n') ? `\x1b[200~${text}\x1b[201~` : text;
    await this.#tmux('send-keys', '-t', await this.#pane(session), '-l', '--', keys);
  }

  async reveal({ pane }: Session): Promise<void> {
    if (!pane) throw new KeysError('Its tmux pane is not known.');
    await this.#tmux('select-window', '-t', pane);
    await this.#tmux('select-pane', '-t', pane);
  }

  async enter(session: Session): Promise<void> {
    await this.#tmux('send-keys', '-t', await this.#pane(session), 'Enter');
  }
}
