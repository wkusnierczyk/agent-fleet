import { type FormEvent, Fragment, type ReactNode, useState } from 'react';
import { sessionState, shortCount } from '../../src/format.ts';
import {
  type AccountInfo,
  type Action,
  type Agent,
  type Artifact,
  type FiledWorkspace,
  type ProjectCard,
  type ProjectWork,
  type SessionSummary,
  type SettableStatus,
  settableStatuses,
  type Task,
  type UsageSum,
  type WorkItem,
} from '../../src/model.ts';
import { useResource } from './api.ts';
import { Hint, type SetStatus } from './board.tsx';
import { ActionLog, ParkControls, SessionControls } from './controls.tsx';
import { Launch } from './managed.tsx';
import { Ago, External, homePath, plural, StateMark } from './parts.tsx';

export const tabs = ['sessions', 'tasks', 'issues', 'prs', 'artifacts', 'usage', 'log'] as const;
type Tab = (typeof tabs)[number];
const tabNames: Record<Tab, string> = {
  sessions: 'Sessions',
  tasks: 'Tasks',
  issues: 'Issues',
  prs: 'PRs',
  artifacts: 'Artifacts',
  usage: 'Usage',
  log: 'Log',
};

const Nothing = ({ children }: { children: ReactNode }) => <p className="faint nothing">{children}</p>;

/** A table that scrolls by itself when it is wider than the page. */
function Table({ head, children }: { head: ReactNode[]; children: ReactNode }) {
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            {head.map((cell, i) => (
              <th key={i} scope="col">
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

function Sessions({
  sessions,
  agents,
  directories,
  accounts,
  now,
}: {
  sessions: SessionSummary[];
  agents: Agent[];
  directories: string[];
  accounts: AccountInfo[];
  now: number;
}) {
  const [launching, setLaunching] = useState<SessionSummary | 'new' | null>(null);
  const [ended, setEnded] = useState(false);
  const [controlled, setControlled] = useState<string | null>(null);
  const running = sessions.filter(({ state }) => state !== 'ended');
  const shown = ended ? sessions : running;
  const past = sessions.length - running.length;
  const able = ({ account }: SessionSummary) =>
    accounts.some(({ id, launches }) => launches && (account === null || account === id));
  const names = new Map<number | null, string>(accounts.map(({ id, name }) => [id, name]));
  const launched = (id: string) => {
    setLaunching(null);
    setControlled(id);
  };
  return (
    <>
      {launching ? (
        <Launch
          key={launching === 'new' ? 'new' : launching.id}
          directories={directories}
          accounts={accounts.filter(({ launches }) => launches)}
          resume={launching === 'new' ? undefined : launching}
          onLaunched={launched}
          onCancel={() => setLaunching(null)}
        />
      ) : (
        directories.length > 0 && (
          <button type="button" className="more" onClick={() => setLaunching('new')}>
            Start a session…
          </button>
        )
      )}
      {shown.length === 0 ? (
        <Nothing>No session is running here.</Nothing>
      ) : (
        <Table head={['State', 'Session', 'Branch', 'Model', 'Agents', 'Tokens out', 'Active', '']}>
          {shown.map((session) => {
            const own = agents.filter(({ sessionId }) => sessionId === session.id);
            const busy = own.filter(({ state }) => state === 'working').length;
            const open = controlled === session.id;
            return (
              <Fragment key={session.id}>
                <tr>
                  <td>
                    <span className="with-mark">
                      <StateMark session={session} /> {sessionState(session)}
                      {accounts.length > 1 && <span className="faint">{names.get(session.account)}</span>}
                      {session.managed && <span className="faint">managed</span>}
                    </span>
                  </td>
                  <td>
                    <code title={session.id}>{session.id.slice(0, 8)}</code>
                  </td>
                  <td>
                    <code>{session.branch ?? ''}</code>
                  </td>
                  <td>{session.model}</td>
                  <td className="number">{busy > 0 ? `${busy} of ${own.length}` : own.length || ''}</td>
                  <td className="number">{shortCount(session.tokens.output)}</td>
                  <td>
                    <Ago at={session.lastActivityAt} now={now} />
                  </td>
                  <td>
                    {session.state !== 'ended' && (
                      <button
                        type="button"
                        data-item
                        data-session={session.id}
                        aria-expanded={open}
                        onClick={() => setControlled(open ? null : session.id)}
                      >
                        Control
                      </button>
                    )}{' '}
                    {session.state === 'ended' && session.startCwd && launching === null && able(session) && (
                      <button type="button" onClick={() => setLaunching(session)}>
                        Go on…
                      </button>
                    )}{' '}
                    {session.remoteUrl && <External href={session.remoteUrl}>Open</External>}
                  </td>
                </tr>
                {open && session.state !== 'ended' && (
                  <tr>
                    <td colSpan={8}>
                      <SessionControls session={session} />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </Table>
      )}
      {past > 0 && (
        <button type="button" className="more" onClick={() => setEnded(!ended)}>
          {ended ? 'Hide ended sessions' : `Show ${plural(past, 'ended session')}`}
        </button>
      )}
    </>
  );
}

const taskStates: Record<Task['state'], string> = { working: 'In progress', open: 'Open', done: 'Done' };

function Tasks({ tasks }: { tasks: Task[] }) {
  if (tasks.length === 0) return <Nothing>No session of this project keeps a task list.</Nothing>;
  return (['working', 'open', 'done'] as const).map((state) => {
    const group = tasks.filter((task) => task.state === state);
    return group.length === 0 ? null : (
      <section key={state}>
        <h3>
          {taskStates[state]} <span className="count">{group.length}</span>
        </h3>
        <ul className="lines">
          {group.map((task) => (
            <li key={`${task.sessionId} ${task.id}`}>
              <span>{task.title ?? `Task ${task.id}`}</span>{' '}
              <code className="faint">{task.sessionId.slice(0, 8)}</code>
            </li>
          ))}
        </ul>
      </section>
    );
  });
}

const reviews: Record<string, string> = {
  approved: 'Approved',
  changes_requested: 'Changes requested',
  review_required: 'Needs review',
};

function Issues({ items, now }: { items: WorkItem[]; now: number }) {
  if (items.length === 0) return <Nothing>No open issues known.</Nothing>;
  return (
    <Table head={['', 'Issue', 'Labels', 'Milestone', 'Updated']}>
      {items.map((item) => (
        <tr key={`${item.repo} ${item.number}`}>
          <td className="number">#{item.number}</td>
          <td className="wide">
            <External href={item.url}>{item.title}</External>
          </td>
          <td>{item.labels.join(', ')}</td>
          <td>{item.milestone}</td>
          <td>
            <Ago at={item.updatedAt} now={now} />
          </td>
        </tr>
      ))}
    </Table>
  );
}

function Pulls({ items, now }: { items: ProjectWork['items']; now: number }) {
  if (items.length === 0) return <Nothing>No open pull requests known.</Nothing>;
  return (
    <Table head={['', 'Pull request', 'Checks', 'Review', 'Sessions', 'Updated']}>
      {items.map((item) => (
        <tr key={`${item.repo} ${item.number}`}>
          <td className="number">#{item.number}</td>
          <td className="wide">
            <External href={item.url}>{item.title}</External>{' '}
            {item.draft && <span className="faint">Draft</span>}
          </td>
          <td className={item.checks === 'failing' ? 'failing' : ''}>{item.checks ?? ''}</td>
          <td>{reviews[item.review ?? ''] ?? ''}</td>
          <td>
            {item.sessions.map((id) => (
              <code key={id}>{id.slice(0, 8)} </code>
            ))}
          </td>
          <td>
            <Ago at={item.updatedAt} now={now} />
          </td>
        </tr>
      ))}
    </Table>
  );
}

const artifactNames: Record<Artifact['kind'], string> = {
  page: 'Published pages',
  pr: 'Pull requests',
  plan: 'Plans',
  file: 'Files',
};

function Artifacts({ artifacts, now }: { artifacts: Artifact[]; now: number }) {
  if (artifacts.length === 0) return <Nothing>Nothing made here yet.</Nothing>;
  return (['page', 'pr', 'plan', 'file'] as const).map((kind) => {
    const group = artifacts.filter((artifact) => artifact.kind === kind);
    return group.length === 0 ? null : (
      <section key={kind}>
        <h3>
          {artifactNames[kind]} <span className="count">{group.length}</span>
        </h3>
        <ul className="lines">
          {group.map(({ sessionId, link, lastAt }) => (
            <li key={`${sessionId} ${link}`}>
              {link.startsWith('https://') ? (
                <External href={link}>{link.replace('https://', '')}</External>
              ) : (
                <code>{homePath(link)}</code>
              )}{' '}
              <span className="faint">
                <code>{sessionId.slice(0, 8)}</code>, <Ago at={lastAt} now={now} />
              </span>
            </li>
          ))}
        </ul>
      </section>
    );
  });
}

function Usage({ id }: { id: number }) {
  const [days, setDays] = useState(7);
  const byDay = useResource<UsageSum[]>(`/usage?by=day&days=${days}&project=${id}`, ['usage']);
  const byModel = useResource<UsageSum[]>(`/usage?by=model&days=${days}&project=${id}`, ['usage']);
  const rows = (sums: UsageSum[]) =>
    sums.map((sum) => (
      <tr key={String(sum.key)}>
        <td>{sum.key ?? 'Unknown'}</td>
        {[sum.requests, sum.input, sum.output, sum.cacheRead, sum.cacheWrite].map((count, i) => (
          <td className="number" key={i}>
            {shortCount(count)}
          </td>
        ))}
        <td className="number">
          {sum.costedRequests > 0 &&
            `${sum.costedRequests < sum.requests ? 'at least ' : ''}$${sum.cost.toFixed(2)}`}
        </td>
      </tr>
    ));
  const head = (first: string) => [first, 'Requests', 'In', 'Out', 'Cache read', 'Cache write', 'API price'];
  return (
    <>
      <label>
        Over{' '}
        <select value={days} onChange={(event) => setDays(Number(event.target.value))}>
          <option value={1}>today</option>
          <option value={7}>7 days</option>
          <option value={30}>30 days</option>
          <option value={0}>all there is</option>
        </select>
      </label>
      {byDay.data?.length === 0 ? (
        <Nothing>Nothing used in that time.</Nothing>
      ) : (
        <>
          <Table head={head('Day')}>{rows([...(byDay.data ?? [])].reverse())}</Table>
          <Table head={head('Model')}>{rows(byModel.data ?? [])}</Table>
          <p className="faint">
            The price is what the API would charge, as far as Claude Code’s telemetry told it. A subscription
            does not pay it.
          </p>
        </>
      )}
    </>
  );
}

export interface ProjectChange {
  name?: string;
  status?: SettableStatus;
  notes?: string;
  issueLabel?: string | null;
  issueMilestone?: string | null;
}

export interface ProjectActions {
  onStatus: SetStatus;
  /** Resolves to whether it was done. */
  change: (id: number, change: ProjectChange) => Promise<boolean>;
  file: (key: string, projectId: number | null) => Promise<boolean>;
  remove: (id: number) => Promise<boolean>;
  /** Asks for everything again. */
  reload: () => void;
}

function Settings({
  project,
  actions,
  onDone,
}: {
  project: ProjectCard;
  actions: ProjectActions;
  onDone: () => void;
}) {
  const [repo, setRepo] = useState('');
  const [sure, setSure] = useState(false);
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? '').trim();
    const done = await actions.change(project.id, {
      name: text('name'),
      status: text('status') as SettableStatus,
      notes: text('notes'),
      issueLabel: text('issueLabel') || null,
      issueMilestone: text('issueMilestone') || null,
    });
    if (done) onDone();
  };
  return (
    <section className="settings" aria-label="Project settings">
      <form onSubmit={save}>
        <label>
          Name <input name="name" defaultValue={project.name} required maxLength={100} />
        </label>
        <label>
          Status{' '}
          <select name="status" defaultValue={project.setStatus}>
            {settableStatuses.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
        </label>
        <label className="across">
          Notes <textarea name="notes" rows={3} defaultValue={project.notes} />
        </label>
        <label>
          Only issues labelled{' '}
          <input name="issueLabel" defaultValue={project.issueLabel ?? ''} placeholder="all" />
        </label>
        <label>
          Only issues of milestone{' '}
          <input name="issueMilestone" defaultValue={project.issueMilestone ?? ''} placeholder="all" />
        </label>
        <div className="across actions">
          <button type="submit">Save</button>
          <button type="button" onClick={onDone}>
            Cancel
          </button>
        </div>
      </form>
      <div>
        <h3>Repositories and directories</h3>
        <ul className="lines">
          {project.repos.map((key) => (
            <li key={key}>
              <code>{homePath(key)}</code>{' '}
              <button
                type="button"
                onClick={() => void actions.file(key, null)}
                aria-label={`Take out ${key}`}
              >
                Take out
              </button>
            </li>
          ))}
        </ul>
        <form
          className="actions"
          onSubmit={async (event) => {
            event.preventDefault();
            if (await actions.file(repo.trim(), project.id)) setRepo('');
          }}
        >
          <input
            aria-label="Repository or directory to add"
            placeholder="github.com/owner/name"
            value={repo}
            onChange={(event) => setRepo(event.target.value)}
            required
          />
          <button type="submit">Add</button>
        </form>
      </div>
      <div className="actions">
        {sure ? (
          <>
            <span>Its repositories go back to the inbox. Sessions and usage stay.</span>
            <button type="button" className="danger" onClick={() => void actions.remove(project.id)}>
              Delete {project.name}
            </button>
            <button type="button" onClick={() => setSure(false)}>
              Keep it
            </button>
          </>
        ) : (
          <button type="button" onClick={() => setSure(true)}>
            Delete the project…
          </button>
        )}
      </div>
    </section>
  );
}

/** One project: its sessions, work and use, and its settings. */
export function ProjectPage({
  project,
  sessions,
  tab,
  askPark,
  now,
  actions,
}: {
  project: ProjectCard;
  /** Every session the daemon knows, ended ones included. */
  sessions: SessionSummary[];
  tab: string;
  /** Whether the user asked to park it, and is to be asked whether they are sure. */
  askPark: boolean;
  now: number;
  actions: ProjectActions;
}) {
  const [editing, setEditing] = useState(false);
  const scope = `project=${project.id}`;
  const agents = useResource<Agent[]>(`/agents?${scope}`, ['sessions', 'projects']);
  const tasks = useResource<Task[]>(`/tasks?${scope}`, ['sessions', 'projects']);
  const artifacts = useResource<Artifact[]>(`/artifacts?${scope}`, ['sessions', 'projects']);
  const accounts = useResource<AccountInfo[]>('/accounts', ['limits']);
  const workspaces = useResource<FiledWorkspace[]>('/workspaces', ['projects']);
  const directories = (workspaces.data ?? []).filter((w) => w.projectId === project.id).map((w) => w.path);
  const log = useResource<Action[]>(`/actions?${scope}`, ['sessions']);
  const work = useResource<ProjectWork>(`/projects/${project.id}/work`, ['work', 'projects', 'sessions']);

  const own = sessions.filter(({ projectId }) => projectId === project.id);
  const items = work.data?.items ?? [];
  const issues = items.filter(({ kind }) => kind === 'issue');
  const pulls = items.filter(({ kind }) => kind === 'pr');
  const current = tabs.find((name) => name === tab) ?? 'sessions';
  const counts: Record<Tab, number | null> = {
    sessions: project.sessions.length,
    tasks: tasks.data?.filter(({ state }) => state !== 'done').length ?? null,
    issues: work.data ? project.openIssues : null,
    prs: work.data ? project.openPrs : null,
    artifacts: artifacts.data?.length ?? null,
    usage: null,
    log: null,
  };
  const failed = work.data?.repos.filter(({ error }) => error) ?? [];

  return (
    <div className="project">
      <header>
        <h1>{project.name}</h1>
        <span className="status">{project.status}</span>
        <button type="button" aria-expanded={editing} onClick={() => setEditing(!editing)}>
          Edit
        </button>
      </header>
      {project.notes && !editing && <p className="notes">{project.notes}</p>}
      <Hint project={project} onStatus={actions.onStatus} />
      <ParkControls project={project} asked={askPark} onChange={actions.reload} />
      {editing && <Settings project={project} actions={actions} onDone={() => setEditing(false)} />}
      <nav className="tabs" aria-label="About this project">
        {tabs.map((name) => (
          <a
            key={name}
            href={`#/project/${project.id}/${name}`}
            aria-current={name === current ? 'page' : undefined}
          >
            {tabNames[name]} {counts[name] !== null && <span className="count">{counts[name]}</span>}
          </a>
        ))}
      </nav>
      {(current === 'issues' || current === 'prs') &&
        failed.map(({ repo, error, checkedAt }) => (
          <p className="failing" key={repo}>
            {repo}: {error}. {checkedAt > 0 && <>Last read {<Ago at={checkedAt} now={now} />}.</>}
          </p>
        ))}
      {current === 'sessions' && (
        <Sessions
          sessions={own}
          agents={agents.data ?? []}
          directories={directories}
          accounts={accounts.data ?? []}
          now={now}
        />
      )}
      {current === 'tasks' && <Tasks tasks={tasks.data ?? []} />}
      {current === 'issues' && <Issues items={issues} now={now} />}
      {current === 'issues' && issues.length < project.openIssues && (
        <p className="faint">These are the {issues.length} changed last.</p>
      )}
      {current === 'prs' && <Pulls items={pulls} now={now} />}
      {current === 'artifacts' && <Artifacts artifacts={artifacts.data ?? []} now={now} />}
      {current === 'usage' && <Usage id={project.id} />}
      {current === 'log' && <ActionLog actions={log.data ?? []} now={now} />}
    </div>
  );
}
