import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { Command } from 'commander';
import type { LimitStatus, Project } from '../model.ts';
import { fleetHome, rateLimitsPath } from '../paths.ts';
import { Client } from './client.ts';
import { shortAge, shortCount, table } from './format.ts';

const names: Record<string, string> = { five_hour: '5-hour', seven_day: 'weekly' };
export const windowName = (name: string): string => names[name] ?? name.replaceAll('_', ' ');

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
      for (const { provider, source, readAt, windows } of all) {
        if (windows.length === 0 || readAt === null) {
          console.log(`${provider}: unknown. See the README on how the console learns the limits.`);
          continue;
        }
        console.log(`${provider}, from the ${source}, ${shortAge(now - readAt)} ago`);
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
export function statusLineCommand(): Command {
  return new Command('statusline')
    .description('as Claude Code’s status line command: save the plan’s limits, and print them')
    .option('--quiet', 'print nothing; for use inside a status line of your own')
    .action(async ({ quiet }: { quiet?: boolean }) => {
      try {
        const limits = JSON.parse(await text(process.stdin)).rate_limits;
        if (typeof limits !== 'object' || limits === null) return; // before a session's first reply
        const home = fleetHome();
        const path = rateLimitsPath(home);
        const temporary = `${path}.${process.pid}`;
        mkdirSync(home, { recursive: true, mode: 0o700 });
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
