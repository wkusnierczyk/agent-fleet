import { homedir } from 'node:os';
import type { SessionSummary } from '../model.ts';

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

const waits: Record<string, string> = {
  idle_prompt: 'waiting: your turn',
  permission_prompt: 'waiting: permission',
  question: 'waiting: question',
};

export function sessionState({ state, waitingFor }: SessionSummary): string {
  return state === 'waiting' ? (waits[waitingFor ?? ''] ?? `waiting: ${waitingFor}`) : state;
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
