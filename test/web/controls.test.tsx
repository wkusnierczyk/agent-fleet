import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test } from 'vitest';
import type { Action, ProjectCard } from '../../src/model.ts';
import { ActionLog, ParkControls, SessionControls } from '../../web/src/controls.tsx';
import { ago, card, fakeDaemon, now, summary } from './support.tsx';

const path = '/sessions/s1/control';
const action = (over: Partial<Action> = {}): Action => ({
  ...{ id: 1, sessionId: 's1', operation: 'interrupt', mechanism: 'hook', outcome: 'pending' },
  ...{ reason: null, requestedAt: ago(1), finishedAt: null },
  ...over,
});
const plans = {
  interrupt: { mechanisms: ['iterm2', 'hook'] },
  message: { mechanisms: ['hook'] },
  stop: { mechanisms: ['hook', 'signal'] },
};

describe('the controls of a session', () => {
  const show = async (answers: Record<string, unknown> = {}) => {
    const daemon = fakeDaemon({ [path]: plans, ...answers });
    render(<SessionControls session={summary()} />);
    await waitFor(() => expect(screen.queryByText(/Looking at the session/)).toBeNull());
    return daemon;
  };

  test('say how each would be done', async () => {
    await show();
    expect(screen.getByText(/Ends its turn now, with keys in its iTerm2 tab/)).toBeDefined();
    expect(screen.getByText(/Reaches it at its next tool call/)).toBeDefined();
  });

  test('give the reason in place of a button that would be refused', async () => {
    const refused = { refused: 'It has a question on screen.' };
    await show({ [path]: { interrupt: refused, message: refused, stop: refused } });
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getAllByText(/It has a question on screen/)).toHaveLength(3);
  });

  test('interrupt at once, and tell what became of it later', async () => {
    const daemon = await show({ [`POST ${path}`]: action() });
    await userEvent.click(screen.getByRole('button', { name: 'Interrupt' }));
    expect(daemon.requests).toEqual([{ method: 'POST', path, body: { operation: 'interrupt' } }]);
    expect(await screen.findByText('Interrupt waits for its next tool call.')).toBeDefined();
    daemon.answers['/actions?session=s1'] = [action({ outcome: 'done' })];
    await daemon.say('sessions');
    expect(await screen.findByText('Interrupted through hooks.', {}, { timeout: 3000 })).toBeDefined();
  });

  test('stop only after a confirmation', async () => {
    const daemon = await show({
      [`POST ${path}`]: action({ operation: 'stop', mechanism: 'signal', outcome: 'done' }),
    });
    await userEvent.click(screen.getByRole('button', { name: 'Stop…' }));
    expect(screen.getByText(/ends once its next tool call has ended the turn/)).toBeDefined();
    await userEvent.click(screen.getByRole('button', { name: 'Keep it running' }));
    expect(daemon.requests).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Stop…' }));
    await userEvent.click(screen.getByRole('button', { name: 'Stop the session' }));
    expect(daemon.requests).toEqual([{ method: 'POST', path, body: { operation: 'stop', confirmed: true } }]);
    expect(await screen.findByText('Stopped through a signal.')).toBeDefined();
  });

  test('keep a message that did not get through', async () => {
    const reason = 'Something is typed into its prompt already.';
    const message = { operation: 'message', mechanism: 'tmux' } as const;
    const daemon = await show({ [`POST ${path}`]: action({ ...message, outcome: 'failed', reason }) });
    const box = screen.getByRole<HTMLTextAreaElement>('textbox');
    await userEvent.type(box, 'look at the log');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText(`Message failed through tmux: ${reason}`)).toBeDefined();
    expect(box.value).toBe('look at the log');
    daemon.answers[`POST ${path}`] = action({ ...message, id: 2, outcome: 'done' });
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(box.value).toBe(''));
  });
});

describe('parking', () => {
  const running = [{ id: 's1', state: 'working', waitingFor: null }] as const;
  const show = (over: Partial<ProjectCard>, answers: Record<string, unknown>) => {
    const daemon = fakeDaemon(answers);
    render(<ParkControls project={card({ name: 'Shop', ...over })} onChange={() => {}} />);
    return daemon;
  };

  test('asks first, and names the sessions that would not stop', async () => {
    const result = { stopped: ['s2'], running: [{ sessionId: 's1', reason: 'It was not forced.' }] };
    const daemon = show({ sessions: [...running] }, { 'POST /projects/1/park': result });
    await userEvent.click(screen.getByRole('button', { name: 'Park…' }));
    expect(screen.getByText(/Stops 1 running session/)).toBeDefined();
    expect(daemon.requests).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Park Shop' }));
    expect(daemon.requests).toEqual([
      { method: 'POST', path: '/projects/1/park', body: { confirmed: true } },
    ]);
    expect((await screen.findByText(/is still running/)).textContent).toBe(
      's1 is still running. It was not forced.',
    );
  });

  test('a parked project is resumed, with commands for what could not be started', async () => {
    const started = { sessionId: 's1', started: true, command: 'x', reason: null };
    const byHand = {
      sessionId: 's2',
      started: false,
      command: 'cd /app && claude --resume s2',
      reason: 'No tmux.',
    };
    const gone = {
      sessionId: 's3',
      started: false,
      command: null,
      reason: 'Its directory is not there any more.',
    };
    show(
      { setStatus: 'parked', status: 'parked', resumable: 3 },
      { 'POST /projects/1/resume': [started, byHand, gone] },
    );
    expect(screen.queryByRole('button', { name: 'Park…' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Resume 3 sessions' }));
    expect(await screen.findByText('1 session started in new tmux windows.')).toBeDefined();
    expect(screen.getByText('cd /app && claude --resume s2')).toBeDefined();
    expect(screen.getByText('Its directory is not there any more.')).toBeDefined();
  });
});

test('the log tells what was done, and what was not and why', () => {
  const actions = [
    action({
      id: 3,
      operation: 'message',
      mechanism: null,
      outcome: 'refused',
      reason: 'The session has ended.',
    }),
    action({ id: 2, outcome: 'done', reason: 'The turn ended by itself.' }),
  ];
  const { rerender } = render(<ActionLog actions={actions} now={now} />);
  expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
    '1m ago s1 Message refused: The session has ended.',
    '1m ago s1 Interrupted through hooks. The turn ended by itself.',
  ]);
  rerender(<ActionLog actions={[]} now={now} />);
  expect(screen.getByText(/Nothing has been done/)).toBeDefined();
});
