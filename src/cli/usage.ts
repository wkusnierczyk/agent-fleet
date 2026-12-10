import { Command, InvalidArgumentError, Option } from 'commander';
import { shortCount } from '../format.ts';
import {
  type Account,
  type BurnRate,
  type Project,
  type SessionSummary,
  type UsageGroup,
  type UsageSum,
  usageGroups,
} from '../model.ts';
import { fleetHome } from '../paths.ts';
import { Client } from './client.ts';
import { shortPath, table } from './format.ts';

function dayCount(value: string): number {
  const days = Number(value);
  if (!Number.isInteger(days) || days < 0) throw new InvalidArgumentError('not a number of days');
  return days;
}

/** The known cost; marked when some requests had none, so that it reads as the least it can be. */
export function costCell({ cost, costedRequests, requests }: UsageSum): string {
  if (costedRequests === 0) return '-';
  return `${costedRequests < requests ? '≥' : ''}$${cost.toFixed(2)}`;
}

/** `fleet usage`: tokens by project, session, model and so on. */
export function usageCommand(): Command {
  return new Command('usage')
    .description('show the tokens used; costs are what the API would charge, not what a subscription pays')
    .addOption(new Option('--by <group>', 'what to sum by').choices(usageGroups).default('project'))
    .option('--days <n>', 'local calendar days, today included; 0 is everything', dayCount, 1)
    .option('--json', 'print the records')
    .action(async ({ by, days, json }: { by: UsageGroup; days: number; json?: boolean }) => {
      const client = new Client(fleetHome());
      const sums = await client.get<UsageSum[]>(`/api/usage?by=${by}&days=${days}`);
      if (json) return console.log(JSON.stringify(sums, null, 2));
      if (sums.length === 0) return console.log('Nothing used in that time.');

      const names = new Map<UsageSum['key'], string>();
      if (by === 'project') {
        for (const { id, name } of await client.get<Project[]>('/api/projects')) names.set(id, name);
        names.set(null, '(inbox)');
      }
      if (by === 'account') {
        for (const { id, name } of await client.get<Account[]>('/api/accounts')) names.set(id, name);
      }
      if (by === 'session') {
        for (const { id, cwd } of await client.get<SessionSummary[]>('/api/sessions?ended=1')) {
          names.set(id, `${id.slice(0, 8)}  ${cwd ? shortPath(cwd) : ''}`);
        }
      }
      if (by === 'agent') names.set(null, '(sessions themselves)');
      const name = (key: UsageSum['key']) =>
        names.get(key) ?? (key === null ? '(unknown)' : shortPath(String(key)));
      console.log(
        table(
          [by.toUpperCase(), 'REQUESTS', 'IN', 'OUT', 'CACHE R', 'CACHE W', 'API COST'],
          sums.map((sum) => [
            name(sum.key),
            String(sum.requests),
            shortCount(sum.input),
            shortCount(sum.output),
            shortCount(sum.cacheRead),
            shortCount(sum.cacheWrite),
            costCell(sum),
          ]),
          [1, 2, 3, 4, 5, 6],
        ),
      );
      const burn = await client.get<BurnRate>('/api/burn');
      const rate = (count: number) => shortCount(Math.round(count));
      console.log(
        `\nLast ${burn.minutes} min, per minute: ${rate(burn.output)} out, ${rate(burn.input + burn.cacheWrite)} in, ${rate(burn.cacheRead)} read from cache.`,
      );
    });
}
