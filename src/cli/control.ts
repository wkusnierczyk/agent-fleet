import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Command } from 'commander';
import { describeAction, describePlan, shortAge } from '../format.ts';
import {
  type Account,
  type Action,
  type ControlPlan,
  launchModes,
  type Operation,
  type ParkResult,
  type ProjectCard,
  type ResumeResult,
  type SessionSummary,
} from '../model.ts';
import { fleetHome } from '../paths.ts';
import { CliError, Client } from './client.ts';
import { table } from './format.ts';

const connect = () => new Client(fleetHome());

/** The one running session whose id begins with what was typed. */
async function findSession(client: Client, start: string): Promise<SessionSummary> {
  const found = (await client.get<SessionSummary[]>('/api/sessions')).filter(({ id }) =>
    id.startsWith(start),
  );
  if (found.length > 1) throw new CliError(`More than one running session begins with ${start}.`);
  if (!found[0]) throw new CliError(`No running session begins with ${start}. See them with: fleet sessions`);
  return found[0];
}

async function findProject(client: Client, name: string): Promise<ProjectCard> {
  const found = (await client.get<ProjectCard[]>('/api/board')).find(
    (project) => project.name.toLowerCase() === name.toLowerCase(),
  );
  if (!found) throw new CliError(`There is no project named ${name}.`);
  return found;
}

/** Asks on the terminal; where there is none to ask on, only `--yes` will do. */
async function confirm(question: string, yes: boolean | undefined): Promise<void> {
  if (yes) return;
  if (!process.stdin.isTTY) throw new CliError('This needs a confirmation: add --yes.');
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await terminal.question(`${question} [y/N] `);
  terminal.close();
  if (!/^y(es)?$/i.test(answer.trim())) throw new CliError('Nothing was done.');
}

async function operate(
  client: Client,
  session: SessionSummary,
  body: { operation: Operation },
): Promise<void> {
  const action = await client.send<Action>(
    'POST',
    `/api/sessions/${encodeURIComponent(session.id)}/control`,
    body,
  );
  console.log(describeAction(action));
  if (action.outcome === 'refused' || action.outcome === 'failed') process.exitCode = 1;
}

/** `fleet interrupt`, `stop`, `send`, `park`, `resume`, `launch` and `log`. */
export function controlCommands(): Command[] {
  return [
    new Command('interrupt')
      .argument('<session>', 'the first characters of its id')
      .description('end a session’s turn; the session stays')
      .action(async (start: string) => {
        const client = connect();
        await operate(client, await findSession(client, start), { operation: 'interrupt' });
      }),

    new Command('stop')
      .argument('<session>', 'the first characters of its id')
      .option('-y, --yes', 'without asking')
      .description('end a session; it can be resumed later')
      .action(async (start: string, { yes }: { yes?: boolean }) => {
        const client = connect();
        const session = await findSession(client, start);
        const plans = await client.get<Record<Operation, ControlPlan>>(
          `/api/sessions/${encodeURIComponent(session.id)}/control`,
        );
        if (!('refused' in plans.stop)) {
          await confirm(`Stop ${session.id.slice(0, 8)} ${describePlan('stop', plans.stop)}?`, yes);
        }
        await operate(client, session, { operation: 'stop', confirmed: true } as { operation: Operation });
      }),

    new Command('send')
      .argument('<session>', 'the first characters of its id')
      .argument('<text...>')
      .description('send a message into a session')
      .action(async (start: string, words: string[]) => {
        const client = connect();
        const body = { operation: 'message', text: words.join(' ') } as { operation: Operation };
        await operate(client, await findSession(client, start), body);
      }),

    new Command('park')
      .argument('<project>')
      .option('-y, --yes', 'without asking')
      .description('stop a project’s sessions, to be resumed later')
      .action(async (name: string, { yes }: { yes?: boolean }) => {
        const client = connect();
        const project = await findProject(client, name);
        const count = project.sessions.length;
        if (count > 0) await confirm(`Park ${project.name} and stop its ${count} running session(s)?`, yes);
        const result = await client.send<ParkResult>('POST', `/api/projects/${project.id}/park`, {
          confirmed: true,
        });
        console.log(`${project.name} is parked; ${result.stopped.length} session(s) stopped.`);
        for (const { sessionId, reason } of result.running) {
          console.log(`Still running: ${sessionId.slice(0, 8)}. ${reason}`);
          process.exitCode = 1;
        }
      }),

    new Command('resume')
      .argument('<project>')
      .description('take a parked project’s sessions up again')
      .action(async (name: string) => {
        const client = connect();
        const project = await findProject(client, name);
        const results = await client.send<ResumeResult[]>('POST', `/api/projects/${project.id}/resume`);
        if (results.length === 0) console.log(`${project.name} has no parked sessions.`);
        for (const { sessionId, started, command, reason } of results) {
          if (started) console.log(`${sessionId.slice(0, 8)} runs in a new tmux window.`);
          else console.log(command ? command : `${sessionId.slice(0, 8)}: ${reason}`);
        }
      }),

    new Command('launch')
      .argument('<directory>', 'where the session is to work')
      .argument('<prompt...>')
      .requiredOption('--mode <mode>', `how much it may do without asking: ${launchModes.join(', ')}`)
      .option('--model <model>')
      .option('--account <name>', 'the account to run it on, when there are several')
      .option('--resume <session>', 'go on with this session, which has ended; its whole id')
      .description('start a session that the daemon runs; what it asks shows in the console')
      .action(
        async (
          directory: string,
          words: string[],
          options: { mode: string; model?: string; resume?: string; account?: string },
        ) => {
          const { mode: permissionMode, model, resume, account: name } = options;
          const client = connect();
          const accounts = name === undefined ? [] : await client.get<Account[]>('/api/accounts');
          const account = accounts.find((each) => each.name.toLowerCase() === name?.toLowerCase())?.id;
          if (name !== undefined && account === undefined)
            throw new CliError(`There is no account named ${name}.`);
          const body = {
            cwd: resolve(directory),
            prompt: words.join(' '),
            permissionMode,
            model,
            resume,
            account,
          };
          const { sessionId } = await client.send<{ sessionId: string }>('POST', '/api/launch', body);
          console.log(`Started ${sessionId}. See it with: fleet open`);
        },
      ),

    new Command('log')
      .description('show what was done to sessions from here, the latest first')
      .action(async () => {
        const actions = await connect().get<Action[]>('/api/actions');
        if (actions.length === 0) return console.log('Nothing has been done to any session.');
        console.log(
          table(
            ['WHEN', 'SESSION', 'WHAT'],
            actions.map((action) => [
              `${shortAge(Date.now() - action.requestedAt)} ago`,
              action.sessionId.slice(0, 8),
              describeAction(action),
            ]),
          ),
        );
      }),
  ];
}
