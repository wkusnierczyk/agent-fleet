import { spawn } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { Command, InvalidArgumentError } from 'commander';
import { defaultPort, startDaemon } from '../daemon/daemon.ts';
import { loadToken } from '../daemon/token.ts';
import type { SessionSummary } from '../model.ts';
import { claudeConfigDir, fleetHome, hookTokenPath } from '../paths.ts';
import {
  type Change,
  type HooksTarget,
  hookEvents,
  hooksStatus,
  installHooks,
  uninstallHooks,
} from '../providers/claude/hooks-install.ts';
import { GitHub } from '../trackers/github.ts';
import { version } from '../version.ts';
import { Client } from './client.ts';
import { configCommand } from './config.ts';
import { controlCommands } from './control.ts';
import { sessionTable } from './format.ts';
import { limitsCommand, statusLineCommand } from './limits.ts';
import { projectsCommand } from './projects.ts';
import { usageCommand } from './usage.ts';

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
        trackers: [new GitHub()],
        port,
        log: (line) => console.error(line),
      });
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, () => void daemon.stop().then(() => process.exit(0)));
      }
    });

  program
    .command('sessions')
    .description('list the sessions, with their state and tokens')
    .option('-a, --all', 'ended ones too')
    .option('--json', 'print the records')
    .option('-w, --watch', 'keep the list up to date until interrupted')
    .action(async ({ all, json, watch }: { all?: boolean; json?: boolean; watch?: boolean }) => {
      const list = async () => {
        const sessions = await new Client(fleetHome()).get<SessionSummary[]>(
          `/api/sessions?ended=${all ? 1 : 0}`,
        );
        return json ? JSON.stringify(sessions, null, 2) : sessionTable(sessions, Date.now());
      };
      if (!watch) return console.log(await list());
      for (let last = ''; ; ) {
        const now = await list();
        if (now !== last) console.log(json ? now : `\x1b[2J\x1b[H${now}`);
        last = now;
        await setTimeout(1000);
      }
    });

  program
    .command('status')
    .description('say whether the daemon runs, and what it has seen')
    .action(async () => {
      const client = new Client(fleetHome());
      const health = await client.get<{ version: string }>('/api/health');
      const sessions = await client.get<SessionSummary[]>('/api/sessions?ended=1');
      const running = sessions.filter((session) => session.state !== 'ended');
      const waiting = running.filter((session) => session.state === 'waiting');
      console.log(`The daemon runs at ${client.url}, version ${health.version}.`);
      console.log(
        `Sessions: ${running.length} running, ${waiting.length} of them waiting; ${sessions.length} in all.`,
      );
    });

  program
    .command('open')
    .description('open the console in the browser')
    .option('--print', 'print the link instead; it works once, for a minute')
    .action(async ({ print }: { print?: boolean }) => {
      const client = new Client(fleetHome());
      const { path } = await client.send<{ path: string }>('POST', '/api/login');
      const link = client.url + path;
      if (print) return console.log(link);
      const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
      spawn(opener, [link], { stdio: 'ignore', detached: true })
        .on('error', () => console.log(`Open this in a browser: ${link}`))
        .unref();
    });

  for (const command of controlCommands()) program.addCommand(command);
  program.addCommand(usageCommand());
  program.addCommand(limitsCommand());
  program.addCommand(statusLineCommand());
  program.addCommand(configCommand());
  program.addCommand(projectsCommand());
  program.addCommand(hooksCommand());

  return program;
}
