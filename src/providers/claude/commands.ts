import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { text } from 'node:stream/consumers';
import { Command } from 'commander';
import { portNumber } from '../../cli/port.ts';
import { loadToken } from '../../daemon/token.ts';
import { windowName } from '../../format.ts';
import { fleetHome, hookTokenPath } from '../../paths.ts';
import { claudeConfigDir, rateLimitsPath } from './directory.ts';
import {
  type Change,
  type HooksTarget,
  hookEvents,
  hooksStatus,
  installHooks,
  uninstallHooks,
} from './hooks-install.ts';

interface HooksOptions {
  claudeDir: string;
  port: number;
  dryRun?: boolean;
  telemetry?: boolean;
}

function hooksTarget({ claudeDir, port, telemetry }: HooksOptions): HooksTarget {
  const home = fleetHome();
  return {
    home,
    claudeDir,
    url: `http://127.0.0.1:${port}`,
    hookToken: loadToken(hookTokenPath(home)),
    telemetry,
  };
}

function reportChange(change: Change, dryRun: boolean, done: string): void {
  if (!change.changed) console.log(`${change.path}: nothing to change.`);
  else if (dryRun) console.log(`${change.path} would become:\n${JSON.stringify(change.after, null, 2)}`);
  else console.log(`${change.path}: ${done}${change.backup ? ` The file as it was: ${change.backup}` : ''}`);
}

function hooksCommand(defaultPort: number): Command {
  const command = new Command('hooks').description(
    'the hooks that tell the daemon what Claude Code sessions do',
  );
  const add = (name: string, description: string) =>
    command
      .command(name)
      .description(description)
      .option('--claude-dir <path>', 'the Claude config directory', claudeConfigDir())
      .option('-p, --port <port>', 'the daemon’s port', portNumber, defaultPort);
  add('install', `add them to the user-level settings (${hookEvents.length} events; nothing else is changed)`)
    .option(
      '--telemetry',
      'also have Claude Code send its usage events, which carry the cost of each request',
    )
    .option('--no-telemetry', 'stop sending them')
    .option('--dry-run', 'print the settings as they would be, and write nothing')
    .action((options: HooksOptions) => {
      const dryRun = options.dryRun ?? false;
      const change = installHooks(hooksTarget(options), { dryRun });
      reportChange(change, dryRun, 'hooks installed. Sessions started from now on use them.');
    });
  add('uninstall', 'take them out again')
    .option('--dry-run', 'print the settings as they would be, and write nothing')
    .action((options: HooksOptions) => {
      const dryRun = options.dryRun ?? false;
      reportChange(uninstallHooks(fleetHome(), options.claudeDir, { dryRun }), dryRun, 'hooks taken out.');
    });
  add('status', 'say whether they are installed').action((options: HooksOptions) => {
    console.log(`${options.claudeDir}: ${hooksStatus(hooksTarget(options))}`);
  });
  return command;
}

/** The line shown when the user has no status line of their own. */
function line(limits: Record<string, { used_percentage?: number } | undefined>): string {
  return Object.entries(limits)
    .filter(([, window]) => typeof window?.used_percentage === 'number')
    .map(([name, window]) => `${windowName(name)} ${Math.round(window?.used_percentage ?? 0)} %`)
    .join(' · ');
}

/**
 * `fleet statusline`: for Claude Code's `statusLine` setting, or for a pipe from the user's own status
 * line script. Saves the plan's limits for the daemon and prints them.
 */
function statusLineCommand(): Command {
  return new Command('statusline')
    .description('as Claude Code’s status line command: save the plan’s limits, and print them')
    .option('--quiet', 'print nothing; for use inside a status line of your own')
    .action(async ({ quiet }: { quiet?: boolean }) => {
      try {
        const limits = JSON.parse(await text(process.stdin)).rate_limits;
        if (typeof limits !== 'object' || limits === null) return; // before a session's first reply
        const home = fleetHome();
        const path = rateLimitsPath(home, claudeConfigDir());
        const temporary = `${path}.${process.pid}`;
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileSync(temporary, JSON.stringify({ ...limits, seen_at: Math.floor(Date.now() / 1000) }), {
          mode: 0o600,
        });
        renameSync(temporary, path);
        if (!quiet) console.log(line(limits));
      } catch {
        // A status line that fails would show in every session.
      }
    });
}

/** `fleet hooks` and `fleet statusline`. */
export const claudeCommands = ({ port }: { port: number }): Command[] => [
  hooksCommand(port),
  statusLineCommand(),
];
