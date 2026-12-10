import { type FormEvent, useState } from 'react';
import {
  type Account,
  type LaunchMode,
  launchModes,
  type ManagedStatus,
  type PendingQuestion,
  type SessionSummary,
} from '../../src/model.ts';
import { api, useResource } from './api.ts';
import { homePath } from './parts.tsx';

function Question({
  question,
  onAnswer,
}: {
  question: PendingQuestion;
  onAnswer: (allow: boolean, answers?: Record<string, string>) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const answer = async (allow: boolean, answers?: Record<string, string>) => {
    setBusy(true);
    await onAnswer(allow, answers);
    setBusy(false);
  };
  const choices = question.choices;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const answers = Object.fromEntries(
      choices.map(({ question }, i) => [question, form.getAll(String(i)).map(String).join(', ')]),
    );
    void answer(true, answers);
  };
  return (
    <section className="question" aria-label={`Question about ${question.tool}`}>
      {choices.length === 0 ? (
        <>
          <p>
            <strong>{question.title ?? `It wants to use ${question.tool}.`}</strong>
            {question.agentId && ' A subagent asks.'}
          </p>
          <pre>{question.detail}</pre>
          <div className="actions">
            <button type="button" disabled={busy} onClick={() => void answer(false)}>
              No
            </button>
            <button type="button" disabled={busy} onClick={() => void answer(true)}>
              Allow this once
            </button>
          </div>
        </>
      ) : (
        <form onSubmit={submit}>
          {choices.map(({ question, options, several }, i) => (
            <fieldset key={question}>
              <legend>{question}</legend>
              {options.map((option) => (
                <label key={option} className="choice">
                  <input
                    type={several ? 'checkbox' : 'radio'}
                    name={String(i)}
                    value={option}
                    required={!several}
                  />{' '}
                  {option}
                </label>
              ))}
            </fieldset>
          ))}
          <div className="actions">
            <button type="submit" disabled={busy}>
              Answer
            </button>
            <button type="button" disabled={busy} onClick={() => void answer(false)}>
              Do not answer
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

/** What a session that the console runs asks, and what it said last. */
export function Conversation({ session }: { session: SessionSummary }) {
  const path = `/sessions/${encodeURIComponent(session.id)}`;
  const status = useResource<ManagedStatus>(`${path}/managed`, ['sessions', 'usage']);
  const [failure, setFailure] = useState<string | null>(null);
  if (!status.data) return null;
  const answer = async (question: string, allow: boolean, answers?: Record<string, string>) => {
    setFailure(null);
    try {
      await api(`${path}/answer`, 'POST', { question, allow, answers });
    } catch (error) {
      setFailure((error as Error).message);
    }
    status.reload();
  };
  const { questions, lastReply } = status.data;
  return (
    <>
      {questions.map((question) => (
        <Question
          key={question.id}
          question={question}
          onAnswer={(allow, answers) => answer(question.id, allow, answers)}
        />
      ))}
      {failure && <p className="failing">{failure}</p>}
      {lastReply && (
        <div>
          <p className="reply">{lastReply}</p>
        </div>
      )}
    </>
  );
}

const modes: Record<LaunchMode, string> = {
  default: 'Ask before it changes or runs anything',
  acceptEdits: 'Edit files without asking, and ask for the rest',
  plan: 'Only read, and make a plan',
  auto: 'Decide by itself what is safe, and ask for the rest',
};

/** Starts a session, or goes on with one that has ended. */
export function Launch({
  directories,
  accounts,
  resume,
  onLaunched,
  onCancel,
}: {
  directories: string[];
  accounts: Account[];
  resume: SessionSummary | undefined;
  onLaunched: (sessionId: string) => void;
  onCancel: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? '').trim();
    setBusy(true);
    setFailure(null);
    try {
      const { sessionId } = await api<{ sessionId: string }>('/launch', 'POST', {
        cwd: resume?.startCwd ?? text('cwd'),
        prompt: text('prompt'),
        permissionMode: text('permissionMode'),
        ...(text('model') && { model: text('model') }),
        ...(resume ? { resume: resume.id } : text('account') && { account: Number(text('account')) }),
      });
      onLaunched(sessionId);
    } catch (error) {
      setFailure((error as Error).message);
      setBusy(false);
    }
  };
  return (
    <form
      className="launch"
      onSubmit={submit}
      aria-label={resume ? 'Go on with a session' : 'Start a session'}
    >
      {resume ? (
        <p>
          Goes on with <code>{resume.id.slice(0, 8)}</code> in <code>{homePath(resume.startCwd ?? '')}</code>.
        </p>
      ) : (
        <label>
          Where{' '}
          <select name="cwd">
            {directories.map((path) => (
              <option key={path} value={path}>
                {homePath(path)}
              </option>
            ))}
          </select>
        </label>
      )}
      {!resume && accounts.length > 1 && (
        <label>
          On which account{' '}
          <select name="account" defaultValue="" required>
            <option value="" disabled>
              Choose…
            </option>
            {accounts.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        What to do <textarea name="prompt" rows={4} required />
      </label>
      <label>
        What it may do{' '}
        <select name="permissionMode" defaultValue="" required>
          <option value="" disabled>
            Choose…
          </option>
          {launchModes.map((mode) => (
            <option key={mode} value={mode}>
              {modes[mode]}
            </option>
          ))}
        </select>
      </label>
      <label>
        Model <input name="model" placeholder="as in Claude Code’s settings" />
      </label>
      <p className="faint">The daemon runs it, and it ends with the daemon. What it asks shows here.</p>
      {failure && <p className="failing">{failure}</p>}
      <div className="actions">
        <button type="submit" disabled={busy}>
          {resume ? 'Go on' : 'Start'}
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
