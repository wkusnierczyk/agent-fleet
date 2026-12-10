import { Command, InvalidArgumentError } from 'commander';
import { defaultPort, startDaemon } from '../daemon/daemon.ts';
import { loadToken } from '../daemon/token.ts';
import { claudeConfigDir, fleetHome, hookTokenPath } from '../paths.ts';
import {
  type Change,
  type HooksTarget,
  hookEvents,
  hooksStatus,
  installHooks,
  uninstallHooks,
} from '../providers/claude/hooks-install.ts';
import { version } from '../version.ts';

function portNumber(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new InvalidArgumentError('not a port number');
  return port;
}

interface HooksOptions {
  claudeDir: string;
  port: number;
  dryRun?: boolean;
}

function hooksTarget({ claudeDir, port }: HooksOptions): HooksTarget {
  const home = fleetHome();
  return {
    home,
    claudeDir,
    url: `http://127.0.0.1:${port}`,
    hookToken: loadToken(hookTokenPath(home)),
  };
}

function reportChange(change: Change, dryRun: boolean, done: string): void {
  if (!change.changed) console.log(`${change.path}: nothing to change.`);
  else if (dryRun) console.log(`${change.path} would become:\n${JSON.stringify(change.after, null, 2)}`);
  else console.log(`${change.path}: ${done}${change.backup ? ` The file as it was: ${change.backup}` : ''}`);
}

function hooksCommand(): Command {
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

/** The `fleet` command. Built afresh on each call, so tests can run it more than once. */
export function createProgram(): Command {
  const program = new Command('fleet')
    .description('One console over every coding-agent project you run.')
    .version(version);

  program
    .command('daemon')
    .description('run the console’s daemon in the foreground')
    .option('-p, --port <port>', 'port on 127.0.0.1; 0 picks a free one', portNumber, defaultPort)
    .action(async ({ port }: { port: number }) => {
      const daemon = await startDaemon({
        home: fleetHome(),
        claudeDir: claudeConfigDir(),
        port,
        log: (line) => console.error(line),
      });
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, () => void daemon.stop().then(() => process.exit(0)));
      }
    });

  program.addCommand(hooksCommand());

  return program;
}
