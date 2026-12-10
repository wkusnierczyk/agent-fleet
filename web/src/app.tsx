import { useState } from 'react';
import type { BurnRate, InboxItem, LimitStatus, ProjectCard, SessionSummary } from '../../src/model.ts';
import { api, type Connection, useConnection, useNow, useResource } from './api.ts';
import { Board, type SetStatus } from './board.tsx';
import { Limits } from './limits.tsx';
import { NeedsYou } from './needs-you.tsx';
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
  const sessions = useResource<SessionSummary[]>('/sessions', ['sessions', 'projects', 'usage']);
  const limits = useResource<LimitStatus[]>('/limits', ['limits']);
  const burn = useResource<BurnRate>('/burn', ['usage']);
  const inbox = useResource<InboxItem[]>('/inbox', ['sessions', 'projects']);
  const [failure, setFailure] = useState<string | null>(null);

  const attempt = async (action: Promise<unknown>) => {
    setFailure(null);
    try {
      await action;
    } catch (error) {
      setFailure((error as Error).message);
    }
  };
  const setStatus: SetStatus = ({ id }, status) =>
    void attempt(api(`/projects/${id}`, 'PATCH', { status }).then(projects.reload));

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
        <NeedsYou sessions={sessions.data} projects={projects.data ?? []} now={now} />
        <Limits limits={limits.data} burn={burn.data} now={now} />
        <Board projects={projects.data} inbox={inbox.data?.length ?? 0} now={now} onStatus={setStatus} />
      </main>
    </>
  );
}
