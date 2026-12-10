import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { Argument, Command, Option } from 'commander';
import { findWorkspace } from '../core/workspaces.ts';
import { shortAge, shortCount } from '../format.ts';
import {
  type InboxItem,
  type Project,
  type ProjectCard,
  type ProjectWork,
  type SettableStatus,
  settableStatuses,
} from '../model.ts';
import { fleetHome } from '../paths.ts';
import { CliError, Client } from './client.ts';
import { shortPath, table } from './format.ts';

const connect = () => new Client(fleetHome());

async function byName(client: Client, name: string): Promise<Project> {
  const projects = await client.get<Project[]>('/api/projects');
  const found = projects.find((project) => project.name.toLowerCase() === name.toLowerCase());
  if (!found) throw new CliError(`There is no project named ${name}.`);
  return found;
}

/** The key of what the user names: a directory on disk, or a repository such as `github.com/owner/name`. */
async function keyOf(target: string): Promise<string> {
  const path = resolve(target);
  const isDirectory = statSync(path, { throwIfNoEntry: false })?.isDirectory();
  if (isDirectory) return (await findWorkspace(path)).key;
  if (/^[^/\s]+(?:\/[^/\s]+)+$/.test(target) && !target.startsWith('.')) return target.toLowerCase();
  throw new CliError(`${target} is neither a directory nor a repository such as github.com/owner/name.`);
}

interface SetOptions {
  status?: SettableStatus;
  name?: string;
  notes?: string;
  issueLabel?: string;
  issueMilestone?: string;
}

/** `fleet projects`: what there is, and which repositories belong to it. */
export function projectsCommand(): Command {
  const command = new Command('projects').description('projects, and the repositories that belong to them');

  command
    .command('list', { isDefault: true })
    .description('list the projects')
    .action(async () => {
      const projects = await connect().get<ProjectCard[]>('/api/board');
      if (projects.length === 0)
        return console.log('No projects yet. Make one with: fleet projects add <name> [path...]');
      console.log(
        table(
          ['PROJECT', 'STATUS', 'SESSIONS', 'ISSUES', 'PRS', 'OUT TODAY', 'ACTIVE', 'REPOSITORIES'],
          projects.map((project) => [
            project.name,
            project.status,
            String(project.sessions.length),
            String(project.openIssues),
            String(project.openPrs),
            shortCount(project.today?.output ?? 0),
            project.lastActivityAt ? `${shortAge(Date.now() - project.lastActivityAt)} ago` : '-',
            project.repos.map((r) => shortPath(r)).join(', ') || '-',
          ]),
          [2, 3, 4, 5],
        ),
      );
      for (const { name, hint } of projects) {
        if (hint)
          console.log(
            `\n${name}: ${hint.reason}. To mark it: fleet projects set "${name}" --status ${hint.status}`,
          );
      }
    });

  command
    .command('add <name> [target...]')
    .description('make a project, with these directories or repositories')
    .action(async (name: string, targets: string[]) => {
      const repos = await Promise.all(targets.map(keyOf));
      const project = await connect().send<Project>('POST', '/api/projects', { name, repos });
      console.log(
        `${project.name}: ${project.repos.map((r) => shortPath(r)).join(', ') || 'no repositories yet'}`,
      );
    });

  command
    .command('inbox')
    .description('list where sessions ran that no project has')
    .action(async () => {
      const items = await connect().get<InboxItem[]>('/api/inbox');
      if (items.length === 0) return console.log('The inbox is empty.');
      console.log(
        table(
          ['REPOSITORY OR DIRECTORY', 'SESSIONS', 'ACTIVE'],
          items.map((item) => [
            shortPath(item.key),
            String(item.sessions),
            `${shortAge(Date.now() - item.lastActivityAt)} ago`,
          ]),
          [1],
        ),
      );
    });

  command
    .command('file <target> <project>')
    .description('give a directory’s repository to a project; later sessions there follow')
    .action(async (target: string, name: string) => {
      const client = connect();
      const project = await byName(client, name);
      const key = await keyOf(target);
      await client.send('PUT', '/api/filing', { key, projectId: project.id });
      console.log(`${shortPath(key)} belongs to ${project.name}.`);
    });

  command
    .command('unfile <target>')
    .description('take a repository from its project, back to the inbox')
    .action(async (target: string) => {
      const key = await keyOf(target);
      await connect().send('PUT', '/api/filing', { key, projectId: null });
      console.log(`${shortPath(key)} belongs to no project.`);
    });

  command
    .command('set <name>')
    .description('change a project')
    .addOption(new Option('--status <status>', 'its status').choices(settableStatuses))
    .option('--name <name>', 'a new name')
    .option('--notes <text>', 'its notes')
    .option('--issue-label <label>', 'count only issues with this label; "" for all')
    .option('--issue-milestone <title>', 'count only issues of this milestone; "" for all')
    .action(async (name: string, options: SetOptions) => {
      const change = Object.fromEntries(
        Object.entries(options).map(([key, value]) => [
          key,
          key.startsWith('issue') && value === '' ? null : value,
        ]),
      );
      const client = connect();
      const { id } = await byName(client, name);
      const project = await client.send<Project>('PATCH', `/api/projects/${id}`, change);
      console.log(`${project.name}: ${project.status}`);
    });

  command
    .command('work <name>')
    .description('list a project’s open issues and pull requests')
    .action(async (name: string) => {
      const client = connect();
      const { id } = await byName(client, name);
      const { items, repos } = await client.get<ProjectWork>(`/api/projects/${id}/work`);
      for (const { repo, error, checkedAt } of repos) {
        if (error)
          console.log(
            `${repo}: ${error}${checkedAt ? `; last read ${shortAge(Date.now() - checkedAt)} ago` : ''}`,
          );
      }
      if (items.length === 0) return console.log('No open issues or pull requests known.');
      console.log(
        table(
          ['', 'STATE', 'SESSIONS', 'TITLE'],
          items.map((item) => [
            `${item.kind === 'pr' ? 'PR' : 'issue'} #${item.number}`,
            [item.draft && 'draft', item.checks, item.review?.replaceAll('_', ' ')]
              .filter(Boolean)
              .join(', ') || '-',
            item.sessions.map((session) => session.slice(0, 8)).join(' ') || '-',
            item.title,
          ]),
        ),
      );
    });

  command
    .command('remove')
    .addArgument(new Argument('<name>'))
    .description('delete a project; its repositories go back to the inbox, and sessions and usage stay')
    .action(async (name: string) => {
      const client = connect();
      const project = await byName(client, name);
      await client.send('DELETE', `/api/projects/${project.id}`);
      console.log(`${project.name} is deleted.`);
    });

  return command;
}
