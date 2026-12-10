import { resolve } from 'node:path';
import { Command } from 'commander';
import type { Account } from '../model.ts';
import { fleetHome } from '../paths.ts';
import { CliError, Client } from './client.ts';
import { shortPath, table } from './format.ts';

const connect = () => new Client(fleetHome());

/** `fleet accounts`: the subscriptions whose sessions are followed. */
export function accountsCommand(providers: readonly string[]): Command {
  const command = new Command('accounts').description('the accounts whose sessions are followed');

  command
    .command('list', { isDefault: true })
    .description('list them')
    .action(async () => {
      const accounts = await connect().get<Account[]>('/api/accounts');
      if (accounts.length === 0)
        return console.log('No accounts. Add one with: fleet accounts add <name> <directory>');
      const rows = accounts.map(({ name, provider, plan, directory }) => [
        name,
        provider,
        plan ?? '-',
        shortPath(directory),
      ]);
      console.log(table(['ACCOUNT', 'PROVIDER', 'PLAN', 'DIRECTORY'], rows));
    });

  command
    .command('add <name> <directory>')
    .description('follow another account, by the directory that holds its sign-in and sessions')
    .option('--provider <name>', `whose account it is: ${providers.join(', ')}`, providers[0])
    .option('--plan <plan>', 'a note of the plan it is on')
    .action(
      async (name: string, directory: string, { provider, plan }: { provider: string; plan?: string }) => {
        const body = { name, provider, directory: resolve(directory), plan: plan ?? null };
        const account = await connect().send<Account>('POST', '/api/accounts', body);
        console.log(
          `${account.name}: following ${shortPath(account.directory)}. Its hooks are separate: see fleet hooks install --help`,
        );
      },
    );

  command
    .command('remove <name>')
    .description('stop following an account; its sessions and usage stay')
    .action(async (name: string) => {
      const client = connect();
      const accounts = await client.get<Account[]>('/api/accounts');
      const account = accounts.find((each) => each.name.toLowerCase() === name.toLowerCase());
      if (!account) throw new CliError(`There is no account named ${name}.`);
      await client.send('DELETE', `/api/accounts/${account.id}`);
      console.log(`${account.name} is not followed any more.`);
    });

  return command;
}
