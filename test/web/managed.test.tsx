import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test } from 'vitest';
import type { PendingQuestion, SessionSummary } from '../../src/model.ts';
import { App } from '../../web/src/app.tsx';
import { card, fakeDaemon, summary } from './support.tsx';

const id = 'aaaaaaaa-1';
const question = (over: Partial<PendingQuestion> = {}): PendingQuestion => ({
  ...{ id: 'q1', tool: 'Bash', title: null, agentId: null, detail: 'rm -r build', choices: [], askedAt: 0 },
  ...over,
});
const anyPlan = { mechanisms: ['sdk'] };

const open = async (session: Partial<SessionSummary>, answers: Record<string, unknown> = {}) => {
  const own = { id, projectId: 1, ...session };
  const workspace = { key: 'k', git: true, root: '', remote: null, branch: null, worktree: false };
  const daemon = fakeDaemon({
    '/board': [card({ name: 'Shop', sessions: [{ id, state: 'working', waitingFor: null }] })],
    '/sessions?ended=1': [summary(own)],
    '/workspaces': [
      { ...workspace, path: '/Users/me/dev/app', projectId: 1 },
      { ...workspace, path: '/Users/me/dev/other', projectId: 2 },
    ],
    '/projects/1/work': { items: [], repos: [] },
    '/accounts': [
      {
        id: 1,
        name: 'claude',
        provider: 'claude',
        directory: '/c',
        plan: null,
        createdAt: 0,
        launches: true,
      },
    ],
    [`/sessions/${id}/control`]: { interrupt: anyPlan, message: anyPlan, stop: anyPlan },
    ...answers,
  });
  window.location.hash = '#/project/1';
  render(<App />);
  await screen.findByRole('heading', { level: 1 });
  return daemon;
};

describe('starting a session', () => {
  test('takes a place of the project, and asks how much it may do', async () => {
    const daemon = await open({}, { 'POST /launch': { sessionId: id } });
    await userEvent.click(await screen.findByRole('button', { name: 'Start a session…' }));
    const form = within(screen.getByRole('form', { name: 'Start a session' }));
    const options = (label: RegExp) =>
      within(form.getByLabelText(label))
        .getAllByRole('option')
        .map((option) => option.textContent);
    expect(options(/Where/)).toEqual(['~/dev/app']);
    expect(options(/What it may do/).join()).not.toMatch(/bypass|everything/i);
    expect(form.getByLabelText<HTMLSelectElement>(/What it may do/).value).toBe('');
    await userEvent.type(form.getByLabelText(/What to do/), 'Fix the basket');
    await userEvent.selectOptions(form.getByLabelText(/What it may do/), 'plan');
    await userEvent.click(form.getByRole('button', { name: 'Start' }));
    expect(daemon.requests).toEqual([
      {
        method: 'POST',
        path: '/launch',
        body: { cwd: '/Users/me/dev/app', prompt: 'Fix the basket', permissionMode: 'plan' },
      },
    ]);
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Start a session' })).toBeNull());
  });

  test('asks on which account, when there are several', async () => {
    const account = { provider: 'claude', directory: '/c', plan: null, createdAt: 0, launches: true };
    const accounts = [
      { id: 1, name: 'home', ...account },
      { id: 2, name: 'work', ...account },
    ];
    const daemon = await open({ account: 2 }, { '/accounts': accounts, 'POST /launch': { sessionId: id } });
    await waitFor(() => expect(screen.getByRole('row', { name: /aaaaaaaa/ }).textContent).toContain('work'));
    await userEvent.click(await screen.findByRole('button', { name: 'Start a session…' }));
    await userEvent.type(screen.getByLabelText(/What to do/), 'Fix it');
    await userEvent.selectOptions(screen.getByLabelText(/What it may do/), 'default');
    await userEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(daemon.requests).toEqual([]); // not before an account is chosen
    expect(within(screen.getByLabelText(/On which account/)).getAllByRole('option')).toHaveLength(3);
    await userEvent.selectOptions(screen.getByLabelText(/On which account/), 'work');
    await userEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(daemon.requests[0]?.body).toMatchObject({ account: 2 });
  });

  test('keeps what was written when it is refused', async () => {
    await open({}, { 'POST /launch': Response.json({ error: 'not a directory' }, { status: 400 }) });
    await userEvent.click(await screen.findByRole('button', { name: 'Start a session…' }));
    await userEvent.type(screen.getByLabelText(/What to do/), 'Fix it');
    await userEvent.selectOptions(screen.getByLabelText(/What it may do/), 'default');
    await userEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(await screen.findByText('not a directory')).toBeDefined();
    expect(screen.getByLabelText<HTMLTextAreaElement>(/What to do/).value).toBe('Fix it');
  });

  test('goes on with one that has ended, where it began', async () => {
    const daemon = await open(
      { state: 'ended', startCwd: '/Users/me/dev/app/web' },
      { 'POST /launch': { sessionId: id } },
    );
    await userEvent.click(screen.getByRole('button', { name: 'Show 1 ended session' }));
    await userEvent.click(screen.getByRole('button', { name: 'Go on…' }));
    await userEvent.type(screen.getByLabelText(/What to do/), 'And now the tests');
    await userEvent.selectOptions(screen.getByLabelText(/What it may do/), 'acceptEdits');
    await userEvent.click(screen.getByRole('button', { name: 'Go on' }));
    expect(daemon.requests[0]?.body).toMatchObject({ cwd: '/Users/me/dev/app/web', resume: id });
  });
});

describe('a managed session', () => {
  const managed = { managed: true, state: 'waiting', waitingFor: 'permission_prompt' } as const;
  const path = `/sessions/${id}`;

  test('differs from others by its mark and what its controls show', async () => {
    await open({ managed: true }, { [`${path}/managed`]: { lastReply: 'All green.', questions: [] } });
    const row = screen.getByRole('row', { name: /aaaaaaaa/ });
    expect(row.textContent).toMatch(/working\s*managed/);
    await userEvent.click(within(row).getByRole('button', { name: 'Control' }));
    expect(await screen.findByText('All green.')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Interrupt' })).toBeDefined();
  });

  test('is answered here, with the whole of what it asks in view', async () => {
    const daemon = await open(managed, {
      [`${path}/managed`]: { lastReply: null, questions: [question()] },
      [`POST ${path}/answer`]: {},
    });
    await userEvent.click(screen.getByRole('button', { name: 'Control' }));
    const asked = within(await screen.findByRole('region', { name: 'Question about Bash' }));
    expect(asked.getByText('rm -r build')).toBeDefined();
    await userEvent.click(asked.getByRole('button', { name: 'No' }));
    await userEvent.click(asked.getByRole('button', { name: 'Allow this once' }));
    expect(daemon.requests.map(({ body }) => body)).toEqual([
      { question: 'q1', allow: false },
      { question: 'q1', allow: true },
    ]);
  });

  test('gets the chosen answers to its own questions', async () => {
    const choices = [
      { question: 'Which?', options: ['A', 'B'], several: false },
      { question: 'What else?', options: ['X', 'Y', 'Z'], several: true },
    ];
    const daemon = await open(
      { ...managed, waitingFor: 'question' },
      {
        [`${path}/managed`]: { lastReply: null, questions: [question({ tool: 'AskUserQuestion', choices })] },
      },
    );
    await userEvent.click(screen.getByRole('button', { name: 'Control' }));
    await userEvent.click(await screen.findByLabelText('B'));
    await userEvent.click(screen.getByLabelText('X'));
    await userEvent.click(screen.getByLabelText('Z'));
    await userEvent.click(screen.getByRole('button', { name: 'Answer' }));
    expect(daemon.requests[0]?.body).toEqual({
      question: 'q1',
      allow: true,
      answers: { 'Which?': 'B', 'What else?': 'X, Z' },
    });
  });

  test('that waits is answered at the top of the board, also outside any project', async () => {
    const daemon = await open({ ...managed, projectId: null });
    daemon.answers[`${path}/managed`] = { lastReply: null, questions: [question()] };
    window.location.hash = '#/';
    expect(await screen.findByText('Asks for permission')).toBeDefined();
    expect(screen.queryByText('in a terminal')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Answer' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Allow this once' }));
    expect(daemon.requests).toEqual([
      { method: 'POST', path: `${path}/answer`, body: { question: 'q1', allow: true } },
    ]);
  });
});
