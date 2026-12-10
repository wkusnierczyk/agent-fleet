import { type FormEvent, useState } from 'react';
import { describeAction, describePlan } from '../../src/format.ts';
import type {
  Action,
  ControlPlan,
  Operation,
  ParkResult,
  ProjectCard,
  ResumeResult,
  SessionSummary,
} from '../../src/model.ts';
import { api, useResource } from './api.ts';
import { Conversation } from './managed.tsx';
import { Ago, plural } from './parts.tsx';

type Plans = Record<Operation, ControlPlan>;

/** What can be done to one session, how it would be done, and, when it cannot, why. */
export function SessionControls({ session }: { session: SessionSummary }) {
  const path = `/sessions/${encodeURIComponent(session.id)}/control`;
  const plans = useResource<Plans>(path, ['sessions']);
  const [text, setText] = useState('');
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<Action | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // What waits for a tool call is finished later; the log then tells how.
  const log = useResource<Action[]>(`/actions?session=${encodeURIComponent(session.id)}`, ['sessions']);
  const action = sent && (log.data?.find(({ id }) => id === sent.id) ?? sent);

  const send = async (body: { operation: Operation; text?: string; confirmed?: true }) => {
    setBusy(true);
    setSure(false);
    setFailure(null);
    try {
      const action = await api<Action>(path, 'POST', body);
      setSent(action);
      // What was refused or failed stays written, to be sent again.
      if (body.operation === 'message' && (action.outcome === 'done' || action.outcome === 'pending'))
        setText('');
    } catch (error) {
      setFailure((error as Error).message);
    }
    setBusy(false);
    plans.reload();
  };

  if (!plans.data) return <p className="faint">{plans.error ?? 'Looking at the session…'}</p>;
  const { interrupt, message, stop } = plans.data;
  return (
    <div className="controls">
      {session.managed && <Conversation session={session} />}
      <div>
        {'refused' in interrupt ? (
          <p className="faint">Cannot interrupt. {interrupt.refused}</p>
        ) : (
          <>
            <button type="button" disabled={busy} onClick={() => void send({ operation: 'interrupt' })}>
              Interrupt
            </button>
            <span className="faint">
              Ends its turn {describePlan('interrupt', interrupt)}. The session stays.
            </span>
          </>
        )}
      </div>
      {'refused' in message ? (
        <p className="faint">Cannot send a message. {message.refused}</p>
      ) : (
        <form
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void send({ operation: 'message', text });
          }}
        >
          <textarea
            aria-label="Message to the session"
            rows={2}
            value={text}
            onChange={(event) => setText(event.target.value)}
            required
          />
          <button type="submit" disabled={busy || text.trim() === ''}>
            Send
          </button>
          <span className="faint">Reaches it {describePlan('message', message)}.</span>
        </form>
      )}
      <div>
        {'refused' in stop ? (
          <p className="faint">Cannot stop it. {stop.refused}</p>
        ) : sure ? (
          <>
            <span>The session ends {describePlan('stop', stop)}. It can be resumed later.</span>
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => void send({ operation: 'stop', confirmed: true })}
            >
              Stop the session
            </button>
            <button type="button" onClick={() => setSure(false)}>
              Keep it running
            </button>
          </>
        ) : (
          <button type="button" disabled={busy} onClick={() => setSure(true)}>
            Stop…
          </button>
        )}
      </div>
      <p role="status">{busy ? 'Working on it…' : (failure ?? (action && describeAction(action)))}</p>
    </div>
  );
}

/** Parks a project, and takes it up again. */
export function ParkControls({
  project,
  asked = false,
  onChange,
}: {
  project: ProjectCard;
  /** Opens at the question whether the user is sure. */
  asked?: boolean;
  onChange: () => void;
}) {
  const [sure, setSure] = useState(asked);
  const [busy, setBusy] = useState(false);
  const [parked, setParked] = useState<ParkResult | null>(null);
  const [resumed, setResumed] = useState<ResumeResult[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const running = project.sessions.length;

  const attempt = async (action: () => Promise<void>) => {
    setBusy(true);
    setFailure(null);
    try {
      await action();
    } catch (error) {
      setFailure((error as Error).message);
    }
    setBusy(false);
    setSure(false);
    onChange();
  };
  const park = () =>
    attempt(async () => {
      setResumed(null);
      setParked(await api<ParkResult>(`/projects/${project.id}/park`, 'POST', { confirmed: true }));
    });
  const resume = () =>
    attempt(async () => {
      setParked(null);
      setResumed(await api<ResumeResult[]>(`/projects/${project.id}/resume`, 'POST'));
    });

  return (
    <div className="parking">
      <div className="actions">
        {project.resumable > 0 && (
          <button type="button" disabled={busy} onClick={() => void resume()}>
            Resume {plural(project.resumable, 'session')}
          </button>
        )}
        {sure ? (
          <>
            <span>
              {running > 0
                ? `Stops ${plural(running, 'running session')}, to be resumed later.`
                : 'No session is running.'}
            </span>
            <button
              type="button"
              className={running > 0 ? 'danger' : ''}
              disabled={busy}
              onClick={() => void park()}
            >
              Park {project.name}
            </button>
            <button type="button" disabled={busy} onClick={() => setSure(false)}>
              Not now
            </button>
          </>
        ) : (
          (project.setStatus !== 'parked' || running > 0) && (
            <button type="button" disabled={busy} onClick={() => setSure(true)}>
              Park…
            </button>
          )
        )}
      </div>
      <div role="status">
        {busy && <p>Working on it…</p>}
        {failure && <p className="failing">{failure}</p>}
        {parked && <p>Parked. {plural(parked.stopped.length, 'session')} stopped.</p>}
        {parked?.running.map(({ sessionId, reason }) => (
          <p className="failing" key={sessionId}>
            <code>{sessionId.slice(0, 8)}</code> is still running. {reason}
          </p>
        ))}
        {resumed?.some(({ started }) => started) && (
          <p>
            {plural(resumed.filter(({ started }) => started).length, 'session')} started in new tmux windows.
          </p>
        )}
        {resumed?.some(({ started, command }) => !started && command) && (
          <p>Run these, each in a terminal of its own:</p>
        )}
        {resumed
          ?.filter(({ started }) => !started)
          .map(({ sessionId, command, reason }) => (
            <p key={sessionId}>{command ? <code className="command">{command}</code> : reason}</p>
          ))}
      </div>
    </div>
  );
}

/** What was done to a project's sessions from the console, the latest first. */
export function ActionLog({ actions, now }: { actions: Action[]; now: number }) {
  if (actions.length === 0)
    return <p className="faint nothing">Nothing has been done to its sessions from here.</p>;
  return (
    <ul className="lines">
      {actions.map((action) => (
        <li key={action.id} className={action.outcome === 'failed' ? 'failing' : ''}>
          <span className="faint">
            <Ago at={action.requestedAt} now={now} /> <code>{action.sessionId.slice(0, 8)}</code>
          </span>{' '}
          {describeAction(action)}
        </li>
      ))}
    </ul>
  );
}
