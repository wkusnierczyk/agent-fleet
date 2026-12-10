import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test, vi } from 'vitest';
import type { LimitStatus } from '../../src/model.ts';
import { App } from '../../web/src/app.tsx';
import { Board } from '../../web/src/board.tsx';
import { Limits } from '../../web/src/limits.tsx';
import { NeedsYou } from '../../web/src/needs-you.tsx';
import { ago, card, fakeDaemon, now, summary } from './support.tsx';

const hour = 60 * 60_000;

describe('what needs the user', () => {
  const show = (...sessions: Parameters<typeof summary>[0][]) =>
    render(
      <NeedsYou
        onReveal={() => {}}
        now={now}
        projects={[{ id: 1, name: 'Shop' }]}
        sessions={sessions.map(summary)}
      />,
    );

  test('comes with the longest wait first, where it is, and a way there', () => {
    show(
      { id: 'a', state: 'waiting', waitingFor: 'idle_prompt', stateAt: ago(2), projectId: 1 },
      {
        id: 'b',
        state: 'waiting',
        waitingFor: 'permission_prompt',
        stateAt: ago(40),
        remoteUrl: 'https://claude.ai/code/session_1',
      },
      { id: 'c', state: 'working' },
    );
    const rows = screen.getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringMatching(/Asks for permission.*app.*40m ago.*Open the session/),
      expect.stringMatching(/Your turn.*Shop.*2m ago.*in a terminal/),
    ]);
    expect(screen.getByRole('link', { name: 'Open the session' }).getAttribute('href')).toBe(
      'https://claude.ai/code/session_1',
    );
    expect(screen.getByRole('link', { name: 'Shop' }).getAttribute('href')).toBe('#/project/1');
  });

  test('is nothing when nobody waits', () => {
    show({ id: 'c', state: 'working' });
    expect(screen.getByText(/Nothing needs you\. 1 working/)).toBeDefined();
  });
});

describe('the limits', () => {
  const status = (over: Partial<LimitStatus['windows'][number]> = {}): LimitStatus => ({
    ...{ account: { id: 1, name: 'claude' }, provider: 'claude', source: 'status line', readAt: now },
    windows: [
      {
        name: 'five_hour',
        used: 42.4,
        resetsAt: now + hour,
        projectedAt: null,
        from: now - 4 * hour,
        usage: [],
        ...over,
      },
    ],
  });
  const show = (limits: LimitStatus[]) => render(<Limits limits={limits} burn={undefined} now={now} />);

  test('are a gauge for each window', () => {
    show([status()]);
    const gauge = screen.getByRole('meter', { name: '5-hour window used' });
    expect(gauge.getAttribute('aria-valuenow')).toBe('42');
    expect(screen.getByText('Resets in 1h.')).toBeDefined();
    expect(screen.queryByText(/used up/)).toBeNull();
  });

  test('warn when the window will not last', () => {
    show([status({ used: 85, projectedAt: now + hour / 2 })]);
    expect(screen.getByText(/At this pace, used up in 30m/)).toBeDefined();
  });

  test('say so when they are unknown, and show no gauge', () => {
    show([
      { account: { id: 1, name: 'claude' }, provider: 'claude', source: null, readAt: null, windows: [] },
    ]);
    expect(screen.getByText(/Limits unknown/)).toBeDefined();
    expect(screen.queryByRole('meter')).toBeNull();
  });
});

describe('the board', () => {
  test('groups the projects by status, the moving ones first', () => {
    const sum = { key: 1, requests: 1, cost: 0, costedRequests: 0, input: 0, cacheRead: 0, cacheWrite: 0 };
    render(
      <Board
        now={now}
        inbox={0}
        onStatus={() => {}}
        projects={[
          card({ id: 1, name: 'Resting', status: 'parked' }),
          card({
            ...{
              id: 2,
              name: 'Moving',
              status: 'progressing',
              lastActivityAt: ago(3),
              openIssues: 1,
              openPrs: 3,
            },
            checks: { passing: 2, failing: 1, pending: 0 },
            today: { ...sum, output: 12_345 },
            sessions: [
              { id: 'a', state: 'working', waitingFor: null },
              { id: 'b', state: 'waiting', waitingFor: 'permission_prompt' },
            ],
          }),
        ]}
      />,
    );
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Progressing 1',
      'Parked 1',
    ]);
    const moving = within(screen.getByRole('article', { name: 'Moving' }));
    expect(moving.getAllByRole('img').map((mark) => mark.getAttribute('aria-label'))).toEqual([
      'working',
      'waiting: permission',
    ]);
    expect(moving.getByText('12.3k')).toBeDefined();
    expect(moving.getByText('3 PRs: 1 failing, 2 passing')).toBeDefined();
    expect(moving.getByText('1 open issue')).toBeDefined();
    expect(moving.getByText('3m ago')).toBeDefined();
    expect(screen.getByRole('article', { name: 'Resting' }).textContent).toBe('RestingNo session yet');
  });

  test('offers a hint, and makes the change only when told to', async () => {
    const onStatus = vi.fn();
    const hint = { status: 'parked', reason: 'nothing has happened for 9 days' } as const;
    render(<Board now={now} inbox={0} onStatus={onStatus} projects={[card({ hint })]} />);
    expect(onStatus).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Mark as parked' }));
    expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), 'parked');
  });

  test('with no projects points to the inbox', () => {
    render(<Board now={now} inbox={4} onStatus={() => {}} projects={[]} />);
    expect(screen.getByText(/ran in 4 places/)).toBeDefined();
    expect(screen.getByRole('link').getAttribute('href')).toBe('#/inbox');
  });
});

describe('the page', () => {
  const answers = () => ({
    '/board': [card({ hint: { status: 'parked', reason: 'quiet' } })],
    '/sessions?ended=1': [summary({ state: 'working' })],
    '/limits': [
      { account: { id: 1, name: 'claude' }, provider: 'claude', source: null, readAt: null, windows: [] },
    ],
    '/burn': { minutes: 30, input: 0, output: 1500, cacheRead: 0, cacheWrite: 0 },
  });

  test('follows the daemon’s changes', async () => {
    const daemon = fakeDaemon(answers());
    render(<App />);
    await screen.findByText(/Nothing needs you/);
    expect(await screen.findByText('Live')).toBeDefined();
    daemon.answers['/sessions?ended=1'] = [summary({ state: 'waiting', waitingFor: 'question' })];
    await daemon.say('sessions');
    expect(await screen.findByText('Has a question', {}, { timeout: 3000 })).toBeDefined();
  });

  test('says when the daemon is gone, keeps what it knew, and comes back by itself', async () => {
    const daemon = fakeDaemon(answers());
    render(<App />);
    await screen.findByRole('article', { name: 'App' });
    daemon.down = true;
    await daemon.cut();
    expect(await screen.findByText(/The daemon does not answer/)).toBeDefined();
    expect(screen.getByRole('article', { name: 'App' })).toBeDefined();
    daemon.down = false;
    daemon.answers['/board'] = [card({ name: 'Renamed meanwhile' })];
    expect(
      await screen.findByRole('article', { name: 'Renamed meanwhile' }, { timeout: 5000 }),
    ).toBeDefined();
    await waitFor(() => expect(screen.queryByText(/does not answer/)).toBeNull(), { timeout: 5000 });
  }, 10_000);

  test('says how to sign in', async () => {
    const daemon = fakeDaemon(answers());
    daemon.status = 401;
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Signed out' }, { timeout: 5000 })).toBeDefined();
    expect(screen.getByText('fleet open')).toBeDefined();
  }, 10_000);

  test('changes a status, and says why when it cannot', async () => {
    const daemon = fakeDaemon(answers());
    render(<App />);
    const button = await screen.findByRole('button', { name: 'Mark as parked' });
    await userEvent.click(button);
    expect(daemon.requests).toEqual([{ method: 'PATCH', path: '/projects/1', body: { status: 'parked' } }]);
    daemon.answers['PATCH /projects/1'] = Response.json({ error: 'no such project' }, { status: 404 });
    await userEvent.click(button);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('no such project'));
  });
});
