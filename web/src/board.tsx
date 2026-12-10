import { shortCount } from '../../src/format.ts';
import {
  type ProjectCard,
  type ProjectStatus,
  projectStatuses,
  type SettableStatus,
} from '../../src/model.ts';
import { Ago, plural, StateMark } from './parts.tsx';

const titles: Record<ProjectStatus, string> = {
  progressing: 'Progressing',
  pending: 'Pending',
  planned: 'Planned',
  parked: 'Parked',
  complete: 'Complete',
};

function pullLine({ openPrs, checks }: ProjectCard): string {
  const states = [
    checks.failing > 0 && `${checks.failing} failing`,
    checks.pending > 0 && `${checks.pending} running`,
    checks.passing > 0 && `${checks.passing} passing`,
  ].filter(Boolean);
  return plural(openPrs, 'PR') + (states.length > 0 ? `: ${states.join(', ')}` : '');
}

/** Asks for a change of status; the board hears of it like of any other change. */
export type SetStatus = (project: Pick<ProjectCard, 'id'>, status: SettableStatus) => void;

export function Hint({ project, onStatus }: { project: ProjectCard; onStatus: SetStatus }) {
  const { hint } = project;
  if (!hint) return null;
  return (
    <p className="hint">
      <span>{hint.reason.charAt(0).toUpperCase() + hint.reason.slice(1)}.</span>
      <button type="button" onClick={() => onStatus(project, hint.status)}>
        Mark as {hint.status}
      </button>
    </p>
  );
}

/** Everything about a project that moves. */
function Card({ project, now, onStatus }: { project: ProjectCard; now: number; onStatus: SetStatus }) {
  return (
    <article className="card" aria-label={project.name}>
      <h3>
        <a data-item data-project={project.id} href={`#/project/${project.id}`}>
          {project.name}
        </a>
      </h3>
      <div className="marks">
        {project.sessions.map((session) => (
          <StateMark key={session.id} session={session} />
        ))}
        {project.lastActivityAt !== null && (
          <span className="faint">
            <Ago at={project.lastActivityAt} now={now} />
          </span>
        )}
      </div>
      <p className="figure">
        <strong>{shortCount(project.today?.output ?? 0)}</strong> tokens out today
      </p>
      <p className={project.checks.failing > 0 ? 'failing' : ''}>{pullLine(project)}</p>
      <p>{plural(project.openIssues, 'open issue')}</p>
      {project.workError && <p className="faint">May be out of date: {project.workError}</p>}
      <Hint project={project} onStatus={onStatus} />
    </article>
  );
}

/** A project at rest, in brief: what is open in it, and since when it rests. */
function Row({ project, now, onStatus }: { project: ProjectCard; now: number; onStatus: SetStatus }) {
  const open = [
    project.openPrs > 0 && pullLine(project),
    project.openIssues > 0 && plural(project.openIssues, 'open issue'),
  ].filter(Boolean);
  return (
    <article className="row" aria-label={project.name}>
      <h3>
        <a data-item data-project={project.id} href={`#/project/${project.id}`}>
          {project.name}
        </a>
        {project.sessions.map((session) => (
          <StateMark key={session.id} session={session} />
        ))}
      </h3>
      {open.length > 0 && <p className={project.checks.failing > 0 ? 'failing' : ''}>{open.join(', ')}</p>}
      <p className="faint">
        {project.lastActivityAt === null ? 'No session yet' : <Ago at={project.lastActivityAt} now={now} />}
      </p>
      <Hint project={project} onStatus={onStatus} />
    </article>
  );
}

/** The projects by status: those that move in full, and the others beside each other in brief. */
export function Board({
  projects,
  inbox,
  now,
  onStatus,
}: {
  projects: ProjectCard[] | undefined;
  /** How many repositories and directories no project has. */
  inbox: number;
  now: number;
  onStatus: SetStatus;
}) {
  if (!projects) return null;
  if (projects.length === 0) {
    return (
      <div className="empty">
        <h2>No projects yet</h2>
        {inbox > 0 ? (
          <p>
            Sessions ran in {plural(inbox, 'place')} so far.{' '}
            <a href="#/inbox">Make projects of them in the inbox.</a>
          </p>
        ) : (
          <p>Start an agent session anywhere on this machine, and where it runs will show up in the inbox.</p>
        )}
      </div>
    );
  }
  const groups = projectStatuses.flatMap((status) => {
    const group = projects
      .filter((project) => project.status === status)
      .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    return group.length > 0 ? [{ status, group }] : [];
  });
  const section = ({ status, group }: (typeof groups)[number]) => {
    const moving = status === 'progressing';
    const Item = moving ? Card : Row;
    return (
      <section key={status} aria-labelledby={`status-${status}`}>
        <h2 id={`status-${status}`}>
          {titles[status]} <span className="count">{group.length}</span>
        </h2>
        <div className={moving ? 'cards' : 'rows'}>
          {group.map((project) => (
            <Item key={project.id} project={project} now={now} onStatus={onStatus} />
          ))}
        </div>
      </section>
    );
  };
  return (
    <div className="board">
      {groups.filter(({ status }) => status === 'progressing').map(section)}
      <div className="resting">{groups.filter(({ status }) => status !== 'progressing').map(section)}</div>
    </div>
  );
}
