import { Command, Option } from 'commander';
import { sessionState, windowName } from '../format.ts';
import type { LimitStatus, ProjectCard, SessionSummary } from '../model.ts';
import { fleetHome } from '../paths.ts';
import { CliError, Client } from './client.ts';

/** What the menu bar shows. */
export interface MenuBar {
  running: boolean;
  /** The sessions that wait for the user, the longest wait first. */
  waiting: { place: string; state: string }[];
  working: number;
  /** The plan window with the largest share used; null when none is known. */
  fullest: { account: string; window: string; used: number } | null;
}

export function menuBar(
  sessions: SessionSummary[],
  projects: Pick<ProjectCard, 'id' | 'name'>[],
  limits: LimitStatus[],
): MenuBar {
  const names = new Map(projects.map(({ id, name }) => [id, name]));
  const windows = limits.flatMap(({ account, windows }) =>
    windows.map(({ name, used }) => ({
      account: account.name,
      window: windowName(name),
      used: Math.floor(used),
    })),
  );
  return {
    running: true,
    waiting: sessions
      .filter(({ state }) => state === 'waiting')
      .sort((a, b) => a.stateAt - b.stateAt)
      .map((session) => ({
        place:
          (session.projectId === null ? undefined : names.get(session.projectId)) ??
          session.cwd?.split('/').filter(Boolean).at(-1) ??
          session.id.slice(0, 8),
        state: sessionState(session).replace(/^waiting: /, ''),
      })),
    working: sessions.filter(({ state }) => state === 'working').length,
    fullest: windows.reduce<MenuBar['fullest']>(
      (most, each) => (each.used > (most?.used ?? -1) ? each : most),
      null,
    ),
  };
}

/** A name must not end the line, nor begin the part that tells the menu bar what to do. */
const plain = (text: string): string =>
  text
    .replaceAll('|', '/')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is taken out
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .trim();

/** A word of a command for the menu bar, in double quotes. */
const quoted = (word: string): string => `"${word.replaceAll('"', '')}"`;

/**
 * The format that SwiftBar and xbar read: the first line is the menu bar, the others are the menu.
 * https://github.com/swiftbar/SwiftBar#plugin-api
 */
export function menuText({ running, waiting, working, fullest }: MenuBar, command: string[]): string {
  if (!running) return 'fleet –\n---\nThe daemon is not running. Start it with: fleet daemon';
  const [program = '', ...args] = command;
  const params = [...args, 'open'].map((arg, i) => `param${i + 1}=${quoted(arg)}`).join(' ');
  const high = fullest !== null && fullest.used >= 80;
  const title = [waiting.length > 0 && `◆ ${waiting.length}`, fullest && `${fullest.used} %`]
    .filter(Boolean)
    .join('  ');
  return [
    `${title || 'fleet'}${waiting.length > 0 || high ? ' | color=#c77700' : ''}`,
    '---',
    ...(waiting.length > 0
      ? waiting.map(({ place, state }) => `${plain(place)}: ${plain(state)}`)
      : ['Nothing needs you']),
    `${working} working`,
    ...(fullest ? [`${plain(fullest.account)}, ${plain(fullest.window)}: ${fullest.used} % used`] : []),
    '---',
    `Open the console | bash=${quoted(program)} ${params} terminal=false`,
  ].join('\n');
}

/** `fleet menubar`, for a program that shows a command's output in the menu bar. */
export function menuBarCommand(): Command {
  return new Command('menubar')
    .description('print what needs you and the fullest plan window, for SwiftBar or xbar')
    .addOption(
      new Option('--format <format>', 'swiftbar (xbar reads it too) or json')
        .choices(['swiftbar', 'json'])
        .default('swiftbar'),
    )
    .action(async ({ format }: { format: string }) => {
      let bar: MenuBar = { running: false, waiting: [], working: 0, fullest: null };
      try {
        const client = new Client(fleetHome());
        const [sessions, projects, limits] = await Promise.all([
          client.get<SessionSummary[]>('/api/sessions'),
          client.get<ProjectCard[]>('/api/projects'),
          client.get<LimitStatus[]>('/api/limits'),
        ]);
        bar = menuBar(sessions, projects, limits);
      } catch (error) {
        if (!(error instanceof CliError)) throw error; // the daemon is off, and the menu says so
      }
      const command = [process.execPath, process.argv[1] ?? ''];
      console.log(format === 'json' ? JSON.stringify(bar, null, 2) : menuText(bar, command));
    });
}
