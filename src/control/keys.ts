import { setTimeout as sleep } from 'node:timers/promises';
import type { ScreenReader } from '../core/provider.ts';
import type { Operation, Session } from '../model.ts';
import type { Driver, DriverResult } from './dispatcher.ts';
import type { LiveStatus } from './plan.ts';

/** The keys of one terminal program. Each method throws `KeysError` when it cannot do its part. */
export interface Keyboard {
  /** What the session's terminal shows now. */
  screen(session: Session): Promise<string>;
  escape(session: Session): Promise<void>;
  /** Types a text as it is, without sending it off. */
  type(session: Session, text: string): Promise<void>;
  enter(session: Session): Promise<void>;
  /** Brings the session's terminal to the front. Sends it nothing. */
  reveal(session: Session): Promise<void>;
}

/** Why the keys could not be used, in words for the user. */
export class KeysError extends Error {}

/** How long a key may take to show its effect. */
const effectMs = 3000;
const lookMs = 100;

/** A text safe to type: no control characters, which would be keys of their own, but new lines and tabs. */
export function typeable(text: string): string {
  return (
    text
      .replaceAll('\r\n', '\n')
      .replaceAll('\r', '\n')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is taken out
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
      .trim()
  );
}

const failed = (reason: string): DriverResult => ({ outcome: 'failed', reason });

/**
 * Interrupts and messages with keys. The dispatcher has asked the process once; right before each key
 * it is asked again, together with the screen, and afterwards it has to show that the key had its
 * effect.
 */
export class KeyDriver implements Driver {
  readonly #keyboard: Keyboard;
  readonly #live: (sessionId: string) => LiveStatus | null;
  readonly #reader: (session: Session) => ScreenReader | undefined;

  constructor(
    keyboard: Keyboard,
    live: (sessionId: string) => LiveStatus | null,
    reader: (session: Session) => ScreenReader | undefined,
  ) {
    this.#keyboard = keyboard;
    this.#live = live;
    this.#reader = reader;
  }

  async send(operation: Operation, session: Session, _: unknown, text: string): Promise<DriverResult> {
    try {
      if (operation === 'interrupt') return await this.#interrupt(session);
      if (operation === 'message') return await this.#message(session, typeable(text));
      return failed('Keys do not stop a session.');
    } catch (error) {
      if (error instanceof KeysError) return failed(error.message);
      throw error;
    }
  }

  /** Why no key may be sent now; null when one may. The process is asked last, right before the key. */
  async #forbids(session: Session, wanted: LiveStatus): Promise<string | null> {
    const reader = this.#reader(session);
    if (!reader) return 'Its screen cannot be read, so no key is sent.';
    const screen = await this.#keyboard.screen(session);
    if (reader.showsQuestion(screen)) return 'Its screen shows a question, where a key would be an answer.';
    const live = this.#live(session.id);
    if (live === wanted) return null;
    if (live === 'waiting') return 'A question has come up on its screen.';
    return wanted === 'busy' ? 'It is no longer working.' : 'It is no longer at its prompt.';
  }

  async #becomes(session: Session, reached: (live: LiveStatus | null) => boolean): Promise<boolean> {
    for (let waited = 0; waited < effectMs; waited += lookMs) {
      await sleep(lookMs);
      if (reached(this.#live(session.id))) return true;
    }
    return false;
  }

  async #interrupt(session: Session): Promise<DriverResult> {
    const no = await this.#forbids(session, 'busy');
    if (no) return failed(no);
    await this.#keyboard.escape(session);
    if (await this.#becomes(session, (live) => live !== 'busy')) return { outcome: 'done' };
    return failed('Escape was sent, and it went on working.');
  }

  async #message(session: Session, text: string): Promise<DriverResult> {
    if (text === '') return failed('There is nothing to type.');
    const typed = this.#reader(session)?.promptText(await this.#keyboard.screen(session)) ?? null;
    if (typed === null) return failed('Its prompt does not show.');
    if (typed !== '' && !isPlaceholder(typed)) return failed('Something is typed into its prompt already.');
    const no = await this.#forbids(session, 'idle');
    if (no) return failed(no);
    await this.#keyboard.type(session, text);
    await sleep(lookMs * 3); // Enter right behind the text would be taken as part of a paste
    const now = await this.#forbids(session, 'idle');
    if (now) return failed(`${now} The message is typed into its prompt, and was not sent off.`);
    await this.#keyboard.enter(session);
    if (await this.#becomes(session, (live) => live !== 'idle')) return { outcome: 'done' };
    return failed('The message was typed and sent off, and it did not start to work.');
  }
}

/** The example an empty prompt may show, such as `Try "fix the lint errors"`. */
const isPlaceholder = (typed: string): boolean => /^Try "/.test(typed);
