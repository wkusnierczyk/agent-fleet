import { useState } from 'react';
import type { Project, SessionSummary } from '../../src/model.ts';
import { Conversation } from './managed.tsx';
import { Ago, canReveal, External, homePath, lastPart, revealLabel, StateMark } from './parts.tsx';

const asks: Record<string, string> = {
  idle_prompt: 'Your turn',
  permission_prompt: 'Asks for permission',
  question: 'Has a question',
  elicitation_dialog: 'Has a question',
  elicitation_url_dialog: 'Has a question',
  agent_needs_input: 'An agent has a question',
};

/** The sessions that wait for the user, the longest wait first. */
export function NeedsYou({
  sessions,
  projects,
  now,
  onReveal,
}: {
  sessions: SessionSummary[] | undefined;
  projects: Pick<Project, 'id' | 'name'>[];
  now: number;
  /** Brings a session's terminal to the front. */
  onReveal: (sessionId: string) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  if (!sessions) return null;
  const waiting = sessions.filter(({ state }) => state === 'waiting').sort((a, b) => a.stateAt - b.stateAt);
  const names = new Map(projects.map(({ id, name }) => [id, name]));
  if (waiting.length === 0) {
    const working = sessions.filter(({ state }) => state === 'working').length;
    return (
      <p className="calm">
        Nothing needs you. {working === 0 ? 'No session is working.' : `${working} working.`}
      </p>
    );
  }
  return (
    <section className="needs" aria-labelledby="needs-title">
      <h2 id="needs-title">
        Needs you <span className="count">{waiting.length}</span>
      </h2>
      <ul>
        {waiting.map((session) => {
          const project = session.projectId === null ? undefined : names.get(session.projectId);
          const place = session.cwd ?? session.id;
          return (
            <li key={session.id}>
              <StateMark session={session} />
              <span className="ask">{asks[session.waitingFor ?? ''] ?? 'Waits for you'}</span>
              <span className="where" title={homePath(place)}>
                {session.projectId !== null && project ? (
                  <a href={`#/project/${session.projectId}`}>{project}</a>
                ) : (
                  lastPart(place)
                )}
                {session.branch && <span className="branch">{session.branch}</span>}
              </span>
              <Ago at={session.stateAt} now={now} />
              {session.managed ? (
                <button
                  type="button"
                  data-item
                  data-session={session.id}
                  aria-expanded={open === session.id}
                  onClick={() => setOpen(open === session.id ? null : session.id)}
                >
                  Answer
                </button>
              ) : canReveal(session) ? (
                <button
                  type="button"
                  data-item
                  data-session={session.id}
                  onClick={() => onReveal(session.id)}
                >
                  {revealLabel(session)}
                </button>
              ) : session.remoteUrl ? (
                <External href={session.remoteUrl} item={session.id}>
                  Open the session
                </External>
              ) : (
                <span className="faint">in a terminal</span>
              )}
              {open === session.id && (
                <div className="answering">
                  <Conversation session={session} />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
