import { homedir } from 'node:os';
import { sessionState, shortAge, shortCount } from '../format.ts';
import type { SessionSummary } from '../model.ts';

export function shortPath(path: string, home = homedir()): string {
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** Text from outside must not move the cursor or colour the terminal. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is taken out
const printable = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');

/** Aligned columns, two spaces apart; the columns named in `right` are aligned to the right. */
export function table(head: string[], rows: string[][], right: number[] = []): string {
  const all = [head, ...rows.map((row) => row.map(printable))];
  const widths = head.map((_, i) => Math.max(...all.map((row) => row[i]?.length ?? 0)));
  return all
    .map((row) =>
      row
        .map((cell, i) => (right.includes(i) ? cell.padStart(widths[i] ?? 0) : cell.padEnd(widths[i] ?? 0)))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

export function sessionTable(sessions: SessionSummary[], now: number): string {
  if (sessions.length === 0) return 'No sessions.';
  return table(
    ['SESSION', 'STATE', 'DIRECTORY', 'BRANCH', 'MODEL', 'IN', 'OUT', 'CACHE R', 'CACHE W', 'ACTIVE'],
    sessions.map((session) => [
      session.id.slice(0, 8),
      sessionState(session),
      session.cwd ? shortPath(session.cwd) : '-',
      session.branch ?? '-',
      session.model ?? '-',
      shortCount(session.tokens.input),
      shortCount(session.tokens.output),
      shortCount(session.tokens.cacheRead),
      shortCount(session.tokens.cacheWrite),
      `${shortAge(now - session.lastActivityAt)} ago`,
    ]),
    [5, 6, 7, 8],
  );
}
