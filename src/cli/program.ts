import { Command } from 'commander';
import { version } from '../version.ts';

/** The `fleet` command. Built afresh on each call, so tests can run it more than once. */
export function createProgram(): Command {
  return new Command('fleet')
    .description('One console over every coding-agent project you run.')
    .version(version);
}
