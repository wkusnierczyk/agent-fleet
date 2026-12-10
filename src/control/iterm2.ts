import type { Session } from '../model.ts';
import { type Keyboard, KeysError } from './keys.ts';
import type { Run } from './run.ts';

/**
 * Finds the session by its terminal, then reads its screen or writes to it. What is written comes as an
 * argument, so no text can become part of the script. iTerm2 is never started by this.
 */
const script = `
on run argv
  set wanted to "/dev/" & item 1 of argv
  if application "iTerm2" is not running then error "iTerm2 is not running"
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if tty of s is wanted then
            if (count of argv) is 1 then return contents of s
            tell s to write text (item 2 of argv) newline NO
            return ""
          end if
        end repeat
      end repeat
    end repeat
  end tell
  error "no tab has the session's terminal"
end run
`;

const revealScript = `
on run argv
  set wanted to "/dev/" & item 1 of argv
  if application "iTerm2" is not running then error "iTerm2 is not running"
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if tty of s is wanted then
            select w
            select t
            select s
            activate
            return ""
          end if
        end repeat
      end repeat
    end repeat
  end tell
  error "no tab has the session's terminal"
end run
`;

/** The keys of a session in an iTerm2 tab, through iTerm2's scripting interface. */
export class ITerm2 implements Keyboard {
  readonly #run: Run;

  constructor(run: Run) {
    this.#run = run;
  }

  #ask(session: Session, ...args: string[]): Promise<string> {
    return this.#script(script, session, ...args);
  }

  async #script(source: string, { tty }: Session, ...args: string[]): Promise<string> {
    if (!tty) throw new KeysError('Its terminal is not known.');
    const { code, out, err } = await this.#run('osascript', ['-', tty, ...args], source);
    if (code === 0) return out;
    // -1743 is macOS refusing one program to control another.
    if (/-1743|not allowed|not authori[sz]ed/i.test(err)) {
      throw new KeysError(
        'macOS does not let the console control iTerm2. Allow it in System Settings, Privacy & Security, Automation.',
      );
    }
    const why = /execution error: (?:iTerm2 got an error: )?(.+?)\s*(?:\(-?\d+\))?\s*$/m.exec(err)?.[1];
    throw new KeysError(`iTerm2 did not do it${why ? `: ${why.replace(/\.$/, '')}` : ''}.`);
  }

  screen(session: Session): Promise<string> {
    return this.#ask(session);
  }

  async reveal(session: Session): Promise<void> {
    await this.#script(revealScript, session);
  }

  async escape(session: Session): Promise<void> {
    await this.#ask(session, '\x1b');
  }

  async type(session: Session, text: string): Promise<void> {
    // As a bracketed paste, so that a new line in it is a new line and not Enter.
    await this.#ask(session, text.includes('\n') ? `\x1b[200~${text}\x1b[201~` : text);
  }

  async enter(session: Session): Promise<void> {
    await this.#ask(session, '\r');
  }
}
