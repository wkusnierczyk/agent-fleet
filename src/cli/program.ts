import { Command, InvalidArgumentError } from 'commander';
import { defaultPort, startDaemon } from '../daemon/daemon.ts';
import { claudeConfigDir, fleetHome } from '../paths.ts';
import { version } from '../version.ts';

function portNumber(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new InvalidArgumentError('not a port number');
  return port;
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

  return program;
}
