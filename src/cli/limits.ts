import { Command } from 'commander';
import { shortAge, shortCount, windowName } from '../format.ts';
import type { LimitStatus, Project } from '../model.ts';
import { fleetHome } from '../paths.ts';
import { Client } from './client.ts';
import { table } from './format.ts';

/** `fleet limits`: how much of each plan window is used, and by what. */
export function limitsCommand(): Command {
  return new Command('limits')
    .description('show how much of the plan’s windows is used')
    .option('--json', 'print the records')
    .action(async ({ json }: { json?: boolean }) => {
      const client = new Client(fleetHome());
      const all = await client.get<LimitStatus[]>('/api/limits');
      if (json) return console.log(JSON.stringify(all, null, 2));
      const projects = new Map(
        (await client.get<Project[]>('/api/projects')).map(({ id, name }) => [id, name]),
      );
      const now = Date.now();
      for (const { account, source, readAt, windows } of all) {
        if (windows.length === 0 || readAt === null) {
          console.log(`${account.name}: unknown. See the README on how the console learns the limits.`);
          continue;
        }
        console.log(`${account.name}, from the ${source}, ${shortAge(now - readAt)} ago`);
        console.log(
          table(
            ['WINDOW', 'USED', 'RESETS IN', 'RUNS OUT IN', 'MOST OUTPUT'],
            windows.map(({ name, used, resetsAt, projectedAt, usage }) => {
              const [most] = usage;
              const project = most && (typeof most.key === 'number' ? projects.get(most.key) : '(inbox)');
              return [
                windowName(name),
                `${Math.round(used)} %`,
                resetsAt ? shortAge(resetsAt - now) : '-',
                projectedAt ? shortAge(projectedAt - now) : '-',
                most ? `${project}, ${shortCount(most.output)}` : '-',
              ];
            }),
            [1, 2, 3],
          ),
        );
      }
    });
}
