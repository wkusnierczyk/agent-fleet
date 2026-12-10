import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test } from 'vitest';
import type { Agent, Artifact, ProjectWork, Task } from '../../src/model.ts';
import { App } from '../../web/src/app.tsx';
import { readRoute } from '../../web/src/route.ts';
import { ago, card, fakeDaemon, now, summary } from './support.tsx';

type Item = ProjectWork['items'][number];
const item = (number: number, over: Partial<Item> = {}): Item => ({
  ...{ repo: 'github.com/o/app', kind: 'issue', number, title: `Item ${number}`, updatedAt: ago(5) },
  ...{ url: `https://github.com/o/app/issues/${number}`, labels: [], milestone: null },
  ...{ draft: false, branch: null, checks: null, review: null, sessions: [] },
  ...over,
});

const filled = () => {
  const agents: Agent[] = [
    {
      sessionId: 'aaaaaaaa-1',
      id: 'x',
      kind: 'Explore',
      state: 'working',
      startedAt: ago(3),
      lastActivityAt: ago(1),
    },
    {
      sessionId: 'aaaaaaaa-1',
      id: 'y',
      kind: 'Explore',
      state: 'ended',
      startedAt: ago(9),
      lastActivityAt: ago(8),
    },
  ];
  const task = { sessionId: 'aaaaaaaa-1', createdAt: 0, updatedAt: 0 };
  const tasks: Task[] = [
    { ...task, id: '1', title: 'Write it', state: 'done' },
    { ...task, id: '2', title: 'Test it', state: 'working' },
  ];
  const made = { sessionId: 'aaaaaaaa-1', firstAt: ago(9), lastAt: ago(4) };
  const artifacts: Artifact[] = [
    { ...made, kind: 'file', link: '/Users/me/dev/app/a.ts' },
    { ...made, kind: 'page', link: 'https://claude.ai/artifact/abcdefgh' },
  ];
  const work: ProjectWork = {
    items: [
      item(7, { labels: ['bug'], milestone: 'One' }),
      item(8, { kind: 'pr', checks: 'failing', review: 'approved', sessions: ['aaaaaaaa-1'] }),
    ],
    repos: [],
  };
  const sum = {
    requests: 3,
    input: 10,
    output: 2500,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 1.5,
    costedRequests: 2,
  };
  return {
    '/board': [
      card({
        ...{ name: 'Shop', notes: 'Ship it', repos: ['github.com/o/app'], openIssues: 1, openPrs: 1 },
        sessions: [{ id: 'aaaaaaaa-1', state: 'working', waitingFor: null }],
      }),
    ],
    '/sessions?ended=1': [
      summary({ id: 'aaaaaaaa-1', projectId: 1 }),
      summary({ id: 'bbbbbbbb-2', projectId: 1, state: 'ended' }),
      summary({ id: 'cccccccc-3', projectId: null }),
    ],
    '/agents?project=1': agents,
    '/tasks?project=1': tasks,
    '/artifacts?project=1': artifacts,
    '/projects/1/work': work,
    '/usage?by=day&days=7&project=1': [{ key: '2026-12-01', ...sum }],
    '/usage?by=model&days=7&project=1': [{ key: 'claude-opus-5-5', ...sum }],
  } as Record<string, unknown>;
};

const empty = { '/board': [card({ name: 'Shop' })], '/projects/1/work': { items: [], repos: [] } };

const open = async (hash: string) => {
  window.location.hash = hash;
  render(<App />);
  await screen.findByRole('heading', { level: 1 });
};
beforeEach(() => {
  window.location.hash = '';
});

describe('each tab, filled', () => {
  const shows = async (tab: string, ...patterns: RegExp[]) => {
    fakeDaemon(filled());
    await open(`#/project/1/${tab}`);
    for (const pattern of patterns) await waitFor(() => expect(document.body.textContent).toMatch(pattern));
  };
  test('sessions, the ended ones when asked for', async () => {
    await shows('sessions', /aaaaaaaa.*main.*claude-opus-5-5.*1 of 2/);
    expect(screen.queryByText('bbbbbbbb')).toBeNull();
    expect(screen.queryByText('cccccccc')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Show 1 ended session' }));
    expect(screen.getByText('bbbbbbbb')).toBeDefined();
  });
  test('tasks', () => shows('tasks', /In progress 1.*Test it.*Done 1.*Write it/, /Tasks 1/));
  test('issues', () => shows('issues', /#7.*Item 7.*bug.*One/));
  test('pull requests', () => shows('prs', /#8.*Item 8.*failing.*Approved.*aaaaaaaa/));
  test('artifacts', async () => {
    await shows(
      'artifacts',
      /Published pages 1.*claude\.ai\/artifact\/abcdefgh.*Files 1.*~\/dev\/app\/a\.ts/,
    );
    expect(screen.getByRole('link', { name: /abcdefgh/ }).getAttribute('href')).toBe(
      'https://claude.ai/artifact/abcdefgh',
    );
  });
  test('usage', () => shows('usage', /2026-12-01.*2\.50k.*at least \$1\.50.*claude-opus-5-5/));
});

test.each([
  ['sessions', /No session is running here/],
  ['tasks', /No session of this project keeps a task list/],
  ['issues', /No open issues known/],
  ['prs', /No open pull requests known/],
  ['artifacts', /Nothing made here yet/],
  ['usage', /Nothing used in that time/],
])('the tab %s, empty, says so', async (tab, text) => {
  fakeDaemon(empty);
  await open(`#/project/1/${tab}`);
  expect(await screen.findByText(text)).toBeDefined();
});

describe('a project', () => {
  test('is edited, and the form closes once that is done', async () => {
    const daemon = fakeDaemon(filled());
    await open('#/project/1');
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const settings = within(screen.getByRole('region', { name: 'Project settings' }));
    const name = settings.getByLabelText('Name');
    await userEvent.clear(name);
    await userEvent.type(name, 'Store');
    await userEvent.selectOptions(settings.getByLabelText('Status'), 'parked');
    await userEvent.type(settings.getByLabelText('Only issues labelled'), 'web');
    await userEvent.click(settings.getByRole('button', { name: 'Save' }));
    expect(daemon.requests).toEqual([
      {
        method: 'PATCH',
        path: '/projects/1',
        body: { name: 'Store', status: 'parked', notes: 'Ship it', issueLabel: 'web', issueMilestone: null },
      },
    ]);
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Project settings' })).toBeNull());
  });

  test('stays open with the reason when it cannot be saved', async () => {
    const daemon = fakeDaemon(filled());
    daemon.answers['PATCH /projects/1'] = Response.json({ error: 'the name is taken' }, { status: 409 });
    await open('#/project/1');
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toBe('the name is taken');
    expect(screen.getByRole('region', { name: 'Project settings' })).toBeDefined();
  });

  test('is deleted only after a second click', async () => {
    const daemon = fakeDaemon(filled());
    await open('#/project/1');
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete the project…' }));
    expect(daemon.requests).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Delete Shop' }));
    expect(daemon.requests).toMatchObject([{ method: 'DELETE', path: '/projects/1' }]);
    await waitFor(() => expect(window.location.hash).toBe('#/'));
  });

  test('that is not there says so', async () => {
    fakeDaemon(filled());
    await open('#/project/99');
    expect(screen.getByRole('heading', { name: 'No such project' })).toBeDefined();
  });
});

describe('the inbox', () => {
  const inbox = [{ key: 'github.com/o/new', paths: ['/w/new'], sessions: 2, lastActivityAt: now }];

  test('files a place under a project, and the page follows without a reload', async () => {
    const daemon = fakeDaemon({ ...filled(), '/inbox': inbox });
    await open('#/inbox');
    const choice = await screen.findByRole('combobox', { name: 'Project for github.com/o/new' });
    daemon.answers['/inbox'] = [];
    await userEvent.selectOptions(choice, 'Shop');
    expect(daemon.requests).toEqual([
      { method: 'PUT', path: '/filing', body: { key: 'github.com/o/new', projectId: 1 } },
    ]);
    expect(await screen.findByText(/Every place a session ran in belongs to a project/)).toBeDefined();
  });

  test('makes a project of a place, named after it unless told otherwise', async () => {
    const daemon = fakeDaemon({ ...empty, '/inbox': inbox });
    await open('#/inbox');
    await userEvent.click(await screen.findByRole('button', { name: 'New project' }));
    expect(daemon.requests).toEqual([
      { method: 'POST', path: '/projects', body: { name: 'new', repos: ['github.com/o/new'] } },
    ]);
  });
});

test.each([
  ['', { page: 'board' }],
  ['#/inbox', { page: 'inbox' }],
  ['#/project/3', { page: 'project', id: 3, tab: 'sessions' }],
  ['#/project/3/prs', { page: 'project', id: 3, tab: 'prs' }],
  ['#/project/x', { page: 'board' }],
])('the address %j is a page', (hash, route) => {
  expect(readRoute(hash)).toEqual(route);
});
