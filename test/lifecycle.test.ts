import { describe, expect, test } from 'vitest';
import { board } from '../src/core/board.ts';
import { projectHint, projectStatus, type Situation } from '../src/core/lifecycle.ts';
import type { SettableStatus, WorkItem } from '../src/model.ts';
import { Store } from '../src/store/store.ts';
import { session, usage } from './support/sessions.ts';

const day = 24 * 60 * 60 * 1000;
const now = 1_796_000_000_000;

const situation = (status: SettableStatus, over: Partial<Situation> = {}): Situation => ({
  ...{ project: { status }, sessions: [], lastActivityAt: now - 2 * day, hasPlan: false },
  ...{ openIssues: 0, openPrs: 0, finished: 0, workKnown: false },
  ...over,
});

describe('the status', () => {
  test.each([
    ['working', 'progressing'],
    ['waiting', 'progressing'],
    ['idle', 'parked'],
  ] as const)('with a session that is %s, of a parked project, is %s', (state, expected) => {
    expect(projectStatus(situation('parked', { sessions: [{ state: 'idle' }, { state }] }))).toBe(expected);
  });
});

describe('the hint', () => {
  const closed = { workKnown: true, finished: 3 };
  test.each<[string, Situation, SettableStatus | null]>([
    ['pending, with open issues', situation('pending', { openIssues: 2 }), 'planned'],
    ['pending, with a plan', situation('pending', { hasPlan: true }), 'planned'],
    [
      'pending, with open issues and never a session',
      situation('pending', { openIssues: 2, lastActivityAt: null }),
      'planned',
    ],
    [
      'pending, with open issues and a session today',
      situation('pending', { openIssues: 2, lastActivityAt: now }),
      null,
    ],
    ['pending, with nothing', situation('pending', { lastActivityAt: null }), null],
    ['planned, with open issues', situation('planned', { openIssues: 2 }), null],
    [
      'planned, and quiet for long',
      situation('planned', { openIssues: 2, lastActivityAt: now - 8 * day }),
      'parked',
    ],
    [
      'parked, and quiet for long',
      situation('parked', { openIssues: 2, lastActivityAt: now - 80 * day }),
      null,
    ],
    ['planned, with everything closed', situation('planned', closed), 'complete'],
    ['parked, with everything closed', situation('parked', closed), 'complete'],
    ['complete already', situation('complete', closed), null],
    ['everything closed but a pull request', situation('planned', { ...closed, openPrs: 1 }), null],
    ['nothing open, and nothing ever done', situation('planned', { workKnown: true }), null],
    ['everything closed as far as is known', situation('planned', { finished: 3 }), null],
    [
      'everything closed, a session at work',
      situation('planned', { ...closed, sessions: [{ state: 'working' }] }),
      null,
    ],
  ])('%s', (_, given, expected) => {
    expect(projectHint(given, now)?.status ?? null).toBe(expected);
  });
});

test('a card shows its project’s sessions, use today and work; progressing is never stored', () => {
  const store = new Store(':memory:');
  const id = store.addProject({ name: 'App', status: 'planned', notes: '', createdAt: 0 });
  const repo = 'github.com/o/app';
  store.fileRepo(repo, id);
  store.saveWorkspace({
    path: '/a',
    key: repo,
    git: true,
    root: '/a',
    remote: null,
    branch: 'x',
    worktree: false,
  });
  const at = Date.now();
  for (const [name, state] of [
    ['s1', 'waiting'],
    ['s2', 'ended'],
    ['s3', 'working'],
  ] as const) {
    store.insertSession(session({ id: name, state, lastActivityAt: at - 1000 }));
    if (name !== 's3') store.setSessionWorkspace(name, '/a');
  }
  store.recordUsage(usage({ requestId: 'r1', at, output: 10 }));
  store.recordUsage(usage({ requestId: 'r2', at: at - 2 * day, output: 1000 }));
  const item = (number: number, over: Partial<WorkItem>): WorkItem => ({
    ...{ repo, kind: 'pr', number, title: '', url: '', updatedAt: 0, labels: [], milestone: null },
    ...{ draft: false, branch: null, checks: null, review: null },
    ...over,
  });
  const items = [
    item(1, { checks: 'failing' }),
    item(2, { checks: 'passing' }),
    item(3, { kind: 'issue', labels: ['web'] }),
    item(4, { kind: 'issue' }),
  ];
  store.saveWork(repo, { items, openIssues: 250, openPrs: 2, closedIssues: 1, mergedPrs: 1 }, at);

  expect(board(store, at)).toMatchObject([
    {
      name: 'App',
      status: 'progressing',
      setStatus: 'planned',
      sessions: [{ id: 's1', state: 'waiting' }],
      lastActivityAt: at - 1000,
      today: { output: 10 },
      openIssues: 250,
      openPrs: 2,
      checks: { passing: 1, failing: 1, pending: 0 },
    },
  ]);
  store.updateProject(id, { issueLabel: 'web' });
  expect(board(store, at)[0]?.openIssues).toBe(1);

  expect(store.project(id)?.status).toBe('planned');
  expect(() => store.updateProject(id, { status: 'progressing' as SettableStatus })).toThrow(/CHECK/);
});
