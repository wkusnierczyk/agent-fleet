import type { ReactNode } from 'react';
import { sessionState, shortAge } from '../../src/format.ts';
import type { Session } from '../../src/model.ts';

/** A path as the user knows it: under their home directory, `~`. */
export const homePath = (path: string): string => path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');

/** The last part of a path or repository, which is what tells them apart at a glance. */
export const lastPart = (path: string): string => path.split('/').filter(Boolean).at(-1) ?? path;

/**
 * A session's state as a mark. Each state has its own shape beside its colour: a disc works, a diamond
 * waits, a ring is idle, and a dash has ended.
 */
export function StateMark({ session }: { session: Pick<Session, 'state' | 'waitingFor'> }) {
  const label = sessionState(session);
  return (
    <svg className={`mark mark-${session.state}`} viewBox="0 0 12 12" role="img" aria-label={label}>
      <title>{label}</title>
      {session.state === 'working' && <circle cx="6" cy="6" r="4.5" />}
      {session.state === 'waiting' && <path d="M6 .8 11.200 6 6 11.200.8 6z" />}
      {session.state === 'idle' && <circle cx="6" cy="6" r="3.700" />}
      {session.state === 'ended' && <path d="M2 6h8" />}
    </svg>
  );
}

/** How long ago, with the time itself on hover. */
export function Ago({ at, now }: { at: number; now: number }) {
  return (
    <time dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString()}>
      {shortAge(now - at)} ago
    </time>
  );
}

export function External({ href, item, children }: { href: string; item?: string; children: ReactNode }) {
  const marks = item ? { 'data-item': true, 'data-session': item } : {};
  return (
    <a {...marks} href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  );
}

/** Whether the console can bring a session's terminal to the front. */
export const canReveal = ({ surface, state }: Pick<Session, 'surface' | 'state'>): boolean =>
  state !== 'ended' && (surface === 'iterm2' || surface === 'tmux');

export const revealLabel = ({ surface }: Pick<Session, 'surface'>): string =>
  surface === 'tmux' ? 'Show in tmux' : 'Show in iTerm2';

export const plural = (count: number, one: string, many = `${one}s`): string =>
  `${count} ${count === 1 ? one : many}`;
