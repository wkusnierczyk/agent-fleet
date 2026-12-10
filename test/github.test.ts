import { describe, expect, test, vi } from 'vitest';
import { projectWork, TrackerError, type TrackerProvider, WorkPoller } from '../src/core/work.ts';
import type { ProjectWork, RepoWork, WorkItem, Workspace } from '../src/model.ts';
import { Store } from '../src/store/store.ts';
import { GitHub, readWork } from '../src/trackers/github.ts';
import { fleet } from './support/cli.ts';
import { call, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { session } from './support/sessions.ts';

const repo = 'github.com/o/app';
const minute = 60_000;

const node = (number: number, over: object = {}) => ({
  number,
  title: `Item ${number}`,
  url: `https://github.com/o/app/issues/${number}`,
  updatedAt: '2026-12-01T10:00:00Z',
  labels: { nodes: [{ name: 'bug' }] },
  milestone: { title: 'One' },
  ...over,
});
const pull = (number: number, state: string | null, over: object = {}) => ({
  ...node(number),
  isDraft: false,
  headRefName: `topic-${number}`,
  isCrossRepository: false,
  reviewDecision: null,
  commits: { nodes: [{ commit: { statusCheckRollup: state && { state } } }] },
  ...over,
});
const answer = (issues: object[], pulls: object[]) => ({
  data: {
    repository: {
      issues: { totalCount: issues.length, nodes: issues },
      pullRequests: { totalCount: pulls.length, nodes: pulls },
      closed: { totalCount: 7 },
      merged: { totalCount: 5 },
    },
  },
});

test('an answer gives the issues, pull requests, checks and reviews', () => {
  const work = readWork(
    repo,
    answer(
      [node(1)],
      [
        pull(2, 'SUCCESS', { reviewDecision: 'APPROVED' }),
        pull(3, 'FAILURE', { reviewDecision: 'CHANGES_REQUESTED', isDraft: true }),
        pull(4, 'PENDING', { isCrossRepository: true }),
        pull(5, null, { url: 'javascript:alert(1)' }),
      ],
    ),
  );
  expect(work).toMatchObject({ openIssues: 1, openPrs: 4, closedIssues: 7, mergedPrs: 5 });
  expect(work.items[0]).toEqual({
    repo,
    kind: 'issue',
    number: 1,
    title: 'Item 1',
    url: 'https://github.com/o/app/issues/1',
    updatedAt: Date.parse('2026-12-01T10:00:00Z'),
    labels: ['bug'],
    milestone: 'One',
    draft: false,
    branch: null,
    checks: null,
    review: null,
  });
  expect(work.items.slice(1)).toMatchObject([
    { branch: 'topic-2', checks: 'passing', review: 'approved' },
    { draft: true, checks: 'failing', review: 'changes_requested' },
    { branch: null, checks: 'pending', review: null }, // a fork's branch is not one of ours
    { checks: null, url: 'https://github.com/o/app' }, // only a link to GitHub becomes a link
  ]);
});

describe('asking GitHub', () => {
  function setup(body: () => object = () => answer([node(1)], [])) {
    let etag = 'one';
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith('/graphql')) return Response.json(body());
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer token');
      if (headers.get('if-none-match') === etag) return new Response(null, { status: 304 });
      return Response.json([], { headers: { etag } });
    });
    const github = new GitHub({ fetch: fetch as typeof globalThis.fetch, token: async () => 'token' });
    const full = () => fetch.mock.calls.filter(([url]) => String(url).endsWith('/graphql')).length;
    return { github, fetch, full, change: () => (etag += '+') };
  }

  test('costs a conditional request while nothing changes, and the whole when something does', async () => {
    const { github, fetch, full, change } = setup();
    expect((await github.list(repo, 0))?.items).toHaveLength(1);
    expect(await github.list(repo, minute)).toBeNull();
    expect(await github.list(repo, 2 * minute)).toBeNull();
    expect(full()).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(4);
    change();
    expect(await github.list(repo, 3 * minute)).not.toBeNull();
    expect(await github.list(repo, 4 * minute)).toBeNull();
    expect(full()).toBe(2);
    expect(await github.list(repo, 18 * minute)).not.toBeNull(); // every now and then regardless
  });

  test('asks for the whole while checks run, which GitHub does not count as a change', async () => {
    let state = 'PENDING';
    const { github } = setup(() => answer([], [pull(2, state)]));
    await github.list(repo, 0);
    state = 'SUCCESS';
    expect((await github.list(repo, minute))?.items[0]?.checks).toBe('passing');
    expect(await github.list(repo, 2 * minute)).toBeNull();
  });

  test('asks for the whole of a repository that was forgotten in between', async () => {
    const { github } = setup();
    await github.list(repo, 0);
    expect(await github.list(repo, minute)).toBeNull();
    github.forget?.(repo);
    expect(await github.list(repo, 2 * minute)).not.toBeNull();
  });

  test('is only for GitHub’s repositories', () => {
    const { github } = setup();
    expect(
      ['github.com/o/app', 'gitlab.com/o/app', '/Users/me/app', 'github.com/o'].map((r) => github.has(r)),
    ).toEqual([true, false, false, false]);
  });

  test.each<[string, () => Promise<Response>, RegExp, number | null]>([
    ['no such repository', async () => new Response('', { status: 404 }), /no such repository/, null],
    ['a bad sign-in', async () => new Response('', { status: 401 }), /gh auth login/, null],
    [
      'the rate limit',
      async () =>
        new Response('', {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '600' },
        }),
      /rate limit/,
      600_000,
    ],
    [
      'too many at once',
      async () => new Response('', { status: 429, headers: { 'retry-after': '30' } }),
      /rate/,
      30_000,
    ],
    ['no network', () => Promise.reject(new TypeError('fetch failed')), /not be reached/, null],
    [
      'an error in the answer',
      async () => Response.json({ errors: [{ message: 'Broken' }] }),
      /Broken/,
      null,
    ],
    ['an unfamiliar answer', async () => Response.json({ data: {} }), /not understood/, null],
  ])('tells of %s', async (_, reply, message, retryAt) => {
    const github = new GitHub({ fetch: reply as typeof globalThis.fetch, token: async () => 'token' });
    const error = await github.list(repo, 0).catch((e) => e);
    expect(error).toBeInstanceOf(TrackerError);
    expect(error.message).toMatch(message);
    expect(error.retryAt).toBe(retryAt);
  });

  test('needs a sign-in', async () => {
    const fetch = vi.fn();
    const github = new GitHub({ fetch, token: async () => null });
    await expect(github.list(repo, 0)).rejects.toThrow(/gh auth login/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

const item = (number: number, over: Partial<WorkItem> = {}): WorkItem => ({
  ...{
    repo,
    kind: 'issue',
    number,
    title: `Item ${number}`,
    url: 'https://github.com/o/app',
    updatedAt: number,
  },
  ...{ labels: [], milestone: null, draft: false, branch: null, checks: null, review: null },
  ...over,
});
const work = (...items: WorkItem[]): RepoWork => ({
  items,
  openIssues: 1,
  openPrs: 1,
  closedIssues: 0,
  mergedPrs: 0,
});

describe('the poller', () => {
  function setup() {
    const store = new Store(':memory:');
    const id = store.addProject({ name: 'App', status: 'pending', notes: '', createdAt: 0 });
    store.fileRepo(repo, id);
    store.fileRepo('/a/directory', id);
    const list = vi.fn<TrackerProvider['list']>();
    const forget = vi.fn();
    const tracker = { has: (key: string) => key.startsWith('github.com/'), list, forget };
    return { store, id, list, forget, poller: new WorkPoller(store, [tracker]) };
  }

  test('keeps the last items through a failure, and says so', async () => {
    const { store, list, poller } = setup();
    list.mockResolvedValueOnce(work(item(1)));
    await poller.poll(1000);
    list.mockRejectedValueOnce(new TrackerError('no network'));
    await poller.poll(2000);
    expect(store.workItems([repo])).toHaveLength(1);
    expect(store.trackedRepos()).toMatchObject([{ repo, checkedAt: 1000, error: 'no network' }]);
    list.mockResolvedValueOnce(null);
    await poller.poll(3000);
    expect(store.workItems([repo])).toHaveLength(1);
    expect(store.trackedRepos()).toMatchObject([{ checkedAt: 3000, error: null }]);
  });

  test('waits when told to', async () => {
    const { list, poller } = setup();
    list.mockRejectedValueOnce(new TrackerError('rate limit', 5000));
    await poller.poll(1000);
    await poller.poll(4999);
    expect(list).toHaveBeenCalledTimes(1);
    list.mockResolvedValueOnce(work());
    await poller.poll(5000);
    expect(list).toHaveBeenCalledTimes(2);
  });

  test('asks only for filed repositories, and forgets one taken away', async () => {
    const { store, list, forget, poller } = setup();
    list.mockResolvedValue(work(item(1)));
    await poller.poll(1000);
    expect(list.mock.calls.map(([key]) => key)).toEqual([repo]);
    store.fileRepo(repo, null);
    await poller.poll(2000);
    expect(list).toHaveBeenCalledTimes(1);
    expect(store.trackedRepos()).toEqual([]);
    expect(store.workItems([repo])).toEqual([]);
    expect(forget).toHaveBeenCalledWith(repo);
  });
});

describe('a project’s work', () => {
  const place = (path: string, over: Partial<Workspace> = {}): Workspace => ({
    ...{ path, key: repo, git: true, root: path, remote: null, branch: 'main', worktree: false },
    ...over,
  });

  test('links a pull request to the sessions on its branch, in its repository', () => {
    const store = new Store(':memory:');
    const id = store.addProject({ name: 'App', status: 'pending', notes: '', createdAt: 0 });
    store.fileRepo(repo, id);
    store.saveWorkspace(place('/app', { branch: 'topic' }));
    store.saveWorkspace(place('/other', { branch: 'topic', key: 'github.com/o/other' }));
    for (const [name, path] of [
      ['here', '/app'],
      ['elsewhere', '/other'],
    ] as const) {
      store.insertSession(session({ id: name }));
      store.setSessionWorkspace(name, path);
    }
    store.saveWork(repo, work(item(1), item(2, { kind: 'pr', branch: 'topic' }), item(3, { kind: 'pr' })), 1);
    const project = store.project(id);
    if (!project) throw new Error('no project');
    expect(projectWork(store, project).items.map(({ number, sessions }) => [number, sessions])).toEqual([
      [3, []],
      [2, ['here']],
      [1, []],
    ]);
  });

  test('can be narrowed to a label and a milestone, pull requests aside', () => {
    const store = new Store(':memory:');
    const id = store.addProject({ name: 'App', status: 'pending', notes: '', createdAt: 0 });
    store.fileRepo(repo, id);
    const items = [
      item(1, { labels: ['Web'], milestone: 'One' }),
      item(2, { labels: ['web'] }),
      item(3, { milestone: 'One' }),
      item(4, { kind: 'pr' }),
    ];
    store.saveWork(repo, work(...items), 1);
    const numbers = () => {
      const project = store.project(id);
      return project && projectWork(store, project).items.map(({ number }) => number);
    };
    expect(numbers()).toEqual([4, 3, 2, 1]);
    store.updateProject(id, { issueLabel: 'web' });
    expect(numbers()).toEqual([4, 2, 1]);
    store.updateProject(id, { issueMilestone: 'one' });
    expect(numbers()).toEqual([4, 1]);
    store.updateProject(id, { issueLabel: null, issueMilestone: null });
    expect(numbers()).toHaveLength(4);
  });
});

test('a repository filed under a project is asked for at once', async () => {
  const home = temporaryDirectory();
  const tracker: TrackerProvider = { has: () => true, list: async () => work(item(12, { title: 'Fix it' })) };
  const daemon = await testDaemon({ home, trackers: [tracker] });
  await fleet(home, 'projects', 'add', 'App', repo);
  await vi.waitFor(async () => {
    const reply = await call(daemon, 'GET', '/api/projects/1/work');
    expect(((await reply.json()) as ProjectWork).items).toHaveLength(1);
  }, 3000);
  expect((await fleet(home, 'projects', 'work', 'app')).out).toMatch(/issue #12 .*Fix it/);
  await fleet(home, 'projects', 'set', 'app', '--issue-label', 'web');
  expect((await fleet(home, 'projects', 'work', 'app')).out).toContain('No open issues');
  await fleet(home, 'projects', 'set', 'app', '--issue-label', '');
  expect((await fleet(home, 'projects', 'work', 'app')).out).toContain('Fix it');
});
