import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { run } from '../control/run.ts';
import { processExists } from '../core/correlator.ts';
import { defaultPort, readEndpoint, startDaemon } from '../daemon/daemon.ts';
import { installLogin, loginItem, uninstallLogin } from '../daemon/login.ts';
import { showNotice } from '../daemon/notifier.ts';
import type { SessionSummary } from '../model.ts';
import { fleetHome } from '../paths.ts';
import { allProviders } from '../providers/index.ts';
import { GitHub } from '../trackers/github.ts';
import { version } from '../version.ts';
import { accountsCommand } from './accounts.ts';
import { CliError, Client } from './client.ts';
import { configCommand } from './config.ts';
import { controlCommands } from './control.ts';
import { sessionTable } from './format.ts';
import { limitsCommand } from './limits.ts';
import { menuBarCommand } from './menubar.ts';
import { portNumber } from './port.ts';
import { projectsCommand } from './projects.ts';
import { usageCommand } from './usage.ts';

/** The `fleet` command. Built afresh on each call, so tests can run it more than once. */
export function createProgram(): Command {
  const providers = allProviders();
  const program = new Command('fleet')
    .description('One console over every coding-agent project you run.')
    .version(version);

  const daemon = program
    .command('daemon')
    .description('run the console’s daemon in the foreground')
    .option('-p, --port <port>', 'port on 127.0.0.1; 0 picks a free one', portNumber, defaultPort)
    .action(async ({ port }: { port: number }) => {
      const started = await startDaemon({
        home: fleetHome(),
        providers,
        accounts: providers
          .map((provider) => ({ provider: provider.name, directory: provider.defaultDirectory() }))
          .filter(({ directory }) => existsSync(directory)),
        trackers: [new GitHub()],
        notify: (notice) => void showNotice(run, notice),
        port,
        log: (line) => console.error(line),
      });
      // The sessions it runs would end with it, so a fault nobody foresaw is told and lived with.
      process.on('unhandledRejection', (error) => console.error('fault:', error));
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, () => void started.stop().then(() => process.exit(0)));
      }
    });

  const login = (port: number) => {
    const script = realpathSync(fileURLToPath(new URL('./main.js', import.meta.url)));
    const keep = providers.map(({ directoryVariable }) => directoryVariable);
    return loginItem({ home: fleetHome(), port, script, keep });
  };
  daemon
    .command('install')
    .description('run the daemon at login, and start it now; again after Node or the command has moved')
    .option('-p, --port <port>', 'port on 127.0.0.1', portNumber)
    .option('--dry-run', 'print the file that would be written, and do nothing')
    .action(async (_: unknown, command: Command) => {
      const { port, dryRun } = command.optsWithGlobals<{ port: number; dryRun?: boolean }>();
      const item = login(port);
      if (dryRun) return console.log(`${item.path}:\n\n${item.content}`);
      const running = readEndpoint(fleetHome());
      if (running && processExists(running.pid) && !existsSync(item.path)) {
        throw new CliError(`The daemon is running already, by hand. Stop it first (process ${running.pid}).`);
      }
      await installLogin(item, fleetHome(), run);
      console.log(`The daemon runs now, and at every login. Its log: ${join(fleetHome(), 'daemon.log')}`);
    });
  daemon
    .command('uninstall')
    .description('stop it, and do not run it at login any more')
    .action(async () => {
      const done = await uninstallLogin(login(defaultPort), run);
      console.log(
        done ? 'The daemon is stopped, and does not run at login any more.' : 'It was not installed.',
      );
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
    .option('--remote', 'print a link for a browser on another machine of your tailnet, such as your phone')
    .action(async ({ print, remote }: { print?: boolean; remote?: boolean }) => {
      const client = new Client(fleetHome());
      if (remote) {
        const { url } = await client.send<{ url: string }>('POST', '/api/login', { remote: true });
        return console.log(`${url}\nIt works once, for a minute.`);
      }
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
  program.addCommand(menuBarCommand());
  program.addCommand(configCommand());
  program.addCommand(projectsCommand());
  program.addCommand(accountsCommand(providers.map(({ name }) => name)));
  for (const provider of providers) {
    for (const command of provider.commands?.({ port: defaultPort }) ?? []) program.addCommand(command);
  }

  return program;
}
