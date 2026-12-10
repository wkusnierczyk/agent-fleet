import { useState } from 'react';
import type { BurnRate, InboxItem, LimitStatus, ProjectCard, SessionSummary } from '../../src/model.ts';
import { api, type Connection, useConnection, useNow, useResource } from './api.ts';
import { Board, type SetStatus } from './board.tsx';
import { Inbox } from './inbox.tsx';
import { Limits } from './limits.tsx';
import { NeedsYou } from './needs-you.tsx';
import { type ProjectChange, ProjectPage } from './project.tsx';
import { useRoute } from './route.ts';

const connections: Record<Connection, string> = {
  connecting: 'Connecting',
  live: 'Live',
  lost: 'Disconnected',
  'signed out': 'Signed out',
};

function SignedOut() {
  return (
    <main className="empty">
      <h1>Signed out</h1>
      <p>
        Run <code>fleet open</code> in a terminal. It opens this page signed in.
      </p>
    </main>
  );
}

export function App() {
  const connection = useConnection();
  const route = useRoute();
  const now = useNow();
  const projects = useResource<ProjectCard[]>('/board', ['sessions', 'projects', 'usage', 'work']);
  const sessions = useResource<SessionSummary[]>('/sessions?ended=1', ['sessions', 'projects', 'usage']);
  const limits = useResource<LimitStatus[]>('/limits', ['limits']);
  const burn = useResource<BurnRate>('/burn', ['usage']);
  const inbox = useResource<InboxItem[]>('/inbox', ['sessions', 'projects']);
  const [failure, setFailure] = useState<string | null>(null);

  const reload = () => {
    for (const resource of [projects, sessions, inbox]) resource.reload();
  };
  /** Does what the user asked for, and says why when it cannot be done. */
  const attempt = async (action: Promise<unknown>): Promise<boolean> => {
    setFailure(null);
    try {
      await action;
      reload();
      return true;
    } catch (error) {
      setFailure((error as Error).message);
      return false;
    }
  };
  const file = (key: string, projectId: number | null) => attempt(api('/filing', 'PUT', { key, projectId }));
  const change = (id: number, values: ProjectChange) => attempt(api(`/projects/${id}`, 'PATCH', values));
  const onStatus: SetStatus = ({ id }, status) => void change(id, { status });
  const remove = async (id: number) => {
    const done = await attempt(api(`/projects/${id}`, 'DELETE'));
    if (done) window.location.hash = '#/';
    return done;
  };
  const create = (name: string, key: string) => attempt(api('/projects', 'POST', { name, repos: [key] }));
  const project = route.page === 'project' ? projects.data?.find(({ id }) => id === route.id) : undefined;

  if (connection === 'signed out') return <SignedOut />;
  return (
    <>
      <header className="top">
        <a className="name" href="#/">
          agent-fleet
        </a>
        <nav>
          <a href="#/" aria-current={route.page === 'board' ? 'page' : undefined}>
            Projects
          </a>
          <a href="#/inbox" aria-current={route.page === 'inbox' ? 'page' : undefined}>
            Inbox {inbox.data && inbox.data.length > 0 && <span className="count">{inbox.data.length}</span>}
          </a>
        </nav>
        <span className={`connection ${connection.replace(' ', '-')}`} role="status">
          {connections[connection]}
        </span>
      </header>
      {connection === 'lost' && (
        <p className="notice" role="alert">
          The daemon does not answer. What is shown is the last that was heard. Start it with{' '}
          <code>fleet daemon</code>.
        </p>
      )}
      {failure && (
        <p className="notice" role="alert">
          {failure}
        </p>
      )}
      <main>
        {route.page === 'board' && (
          <>
            <NeedsYou sessions={sessions.data} projects={projects.data ?? []} now={now} />
            <Limits limits={limits.data} burn={burn.data} now={now} />
            <Board projects={projects.data} inbox={inbox.data?.length ?? 0} now={now} onStatus={onStatus} />
          </>
        )}
        {route.page === 'inbox' && (
          <Inbox items={inbox.data} projects={projects.data ?? []} now={now} actions={{ file, create }} />
        )}
        {project && route.page === 'project' && (
          <ProjectPage
            key={project.id}
            project={project}
            sessions={sessions.data ?? []}
            tab={route.tab}
            now={now}
            actions={{ onStatus, change, file, remove, reload }}
          />
        )}
        {route.page === 'project' && projects.data && !project && (
          <div className="empty">
            <h1>No such project</h1>
            <p>
              It may have been deleted. <a href="#/">See all projects.</a>
            </p>
          </div>
        )}
      </main>
    </>
  );
}
