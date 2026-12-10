import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { chooseWorkspace, findWorkspace, repoKey, WorkspaceTracker } from '../src/core/workspaces.ts';
import type { Workspace } from '../src/model.ts';
import { Store } from '../src/store/store.ts';
import { fleet } from './support/cli.ts';
import { call, hook, post, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { session, usage } from './support/sessions.ts';

function git(cwd: string, ...args: string[]): void {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'init.defaultBranch=main'];
  execFileSync('git', ['-C', cwd, ...identity, ...args], { env, stdio: 'pipe' });
}

/** A clone with one commit, and a remote when given. */
function clone(parent: string, name: string, remote?: string): string {
  const path = join(parent, name);
  mkdirSync(join(path, 'src'), { recursive: true });
  git(path, 'init');
  git(path, 'commit', '--allow-empty', '-m', 'first');
  if (remote) git(path, 'remote', 'add', 'origin', remote);
  return path;
}

const directory = () => realpathSync(temporaryDirectory());

test.each([
  ['git@github.com:Owner/Name.git', 'github.com/owner/name'],
  ['https://github.com/owner/name', 'github.com/owner/name'],
  ['https://user:secret@github.com/owner/name.git/', 'github.com/owner/name'],
  ['ssh://git@gitlab.example:2222/group/sub/name.git', 'gitlab.example/group/sub/name'],
  ['/srv/git/name.git', '/srv/git/name.git'],
])('the remote %s goes by %s', (remote, key) => {
  expect(repoKey(remote)).toBe(key);
});

describe('the workspace of', () => {
  test('a clone, from a directory inside it', async () => {
    const path = clone(directory(), 'app', 'https://me:secret@github.com/o/app.git');
    expect(await findWorkspace(join(path, 'src'))).toEqual({
      path,
      key: 'github.com/o/app',
      git: true,
      root: path,
      remote: 'https://github.com/o/app.git',
      branch: 'main',
      worktree: false,
    });
  });

  test('a work tree, which names its main one', async () => {
    const base = directory();
    const main = clone(base, 'app');
    git(main, 'worktree', 'add', '-b', 'topic', '../app.wt/topic');
    const path = join(base, 'app.wt/topic');
    expect(await findWorkspace(path)).toMatchObject({
      path,
      root: main,
      key: main,
      branch: 'topic',
      worktree: true,
    });
  });

  test('a clone with no remote', async () => {
    const path = clone(directory(), 'app');
    expect(await findWorkspace(path)).toMatchObject({ path, key: path, remote: null, worktree: false });
  });

  test('a directory that is no repository, or is gone', async () => {
    const path = directory();
    const plain = { git: false, branch: null, remote: null, worktree: false };
    expect(await findWorkspace(path)).toEqual({ ...plain, path, key: path, root: path });
    const gone = join(path, 'gone');
    expect(await findWorkspace(gone)).toEqual({ ...plain, path: gone, key: gone, root: gone });
  });

  test('a pruned work tree beside its clone', async () => {
    const main = clone(directory(), 'app', 'git@github.com:o/app.git');
    const path = `${main}.wt/7-topic`;
    const expected = { path, key: 'github.com/o/app', git: true, root: main, branch: null, worktree: true };
    expect(await findWorkspace(join(path, 'src'))).toMatchObject(expected);
  });
});

describe('a session that moves', () => {
  const place = (path: string, key: string, isGit = true): Workspace => ({
    ...{ path, key, git: isGit, root: path, remote: null, branch: null, worktree: false },
  });
  const app = place('/app', 'app');
  const tree = place('/app.wt/1', 'app');
  const other = place('/other', 'other');
  const home = place('/home', '/home', false);

  test.each([
    ['to a work tree of its repository goes there', app, tree, tree],
    ['into another repository stays with its own', app, other, app],
    ['out of its repository stays with it', app, home, app],
    ['from a plain directory into a repository goes there', home, app, app],
  ])('%s', (_, own, now, expected) => {
    expect(chooseWorkspace(own, now)).toBe(expected);
  });

  test('leaves its earlier usage where it was made', async () => {
    const store = new Store(':memory:');
    const places: Record<string, Workspace> = { '/app': app, '/app.wt/1': tree };
    const tracker = new WorkspaceTracker(store, undefined, async (path) => places[path] as Workspace);
    const usageIn = () =>
      store.db.prepare('SELECT request_id, workspace FROM usage_samples ORDER BY request_id').raw().all();

    store.insertSession(session({ cwd: '/app', startCwd: '/app' }));
    store.recordUsage(usage({ requestId: 'before anything is known' }));
    tracker.note(session({ cwd: '/app' }));
    await tracker.settle();
    store.recordUsage(usage({ requestId: 'in the clone' }));
    store.updateSession({ id: 's1', cwd: '/app.wt/1' });
    tracker.note(session({ cwd: '/app.wt/1' }));
    await tracker.settle();
    store.recordUsage(usage({ requestId: 'in the work tree' }));
    expect(usageIn()).toEqual([
      ['before anything is known', '/app'],
      ['in the clone', '/app'],
      ['in the work tree', '/app.wt/1'],
    ]);
  });
});

describe('filing', () => {
  const at = (path: string, over: Partial<Workspace> = {}): Workspace => ({
    ...{ path, key: path, git: false, root: path, remote: null, branch: null, worktree: false },
    ...over,
  });
  const setup = () => {
    const store = new Store(':memory:');
    const add = (name: string) => store.addProject({ name, status: 'pending', notes: '', createdAt: 0 });
    return {
      store,
      one: add('One'),
      two: add('Two'),
      owner: (path: string) => store.workspace(path)?.projectId,
    };
  };

  test('a repository takes its present and later workspaces along', () => {
    const { store, one, two, owner } = setup();
    store.saveWorkspace(at('/a', { key: 'repo', git: true }));
    store.fileRepo('repo', one);
    store.saveWorkspace(at('/b', { key: 'repo', git: true }));
    expect([owner('/a'), owner('/b')]).toEqual([one, one]);
    store.fileRepo('repo', two); // it has one owner at a time
    expect([owner('/a'), owner('/b')]).toEqual([two, two]);
    expect(store.projects().map((p) => p.repos)).toEqual([[], ['repo']]);
    store.fileRepo('repo', null);
    expect(owner('/a')).toBeNull();
  });

  test('a directory takes what is under it, the nearest one winning, but no repository', () => {
    const { store, one, two, owner } = setup();
    for (const path of ['/n', '/n/x', '/n/x/y', '/nn']) store.saveWorkspace(at(path));
    store.saveWorkspace(at('/n/repo', { git: true, key: '/n/repo' }));
    store.fileRepo('/n', one);
    store.fileRepo('/n/x', two);
    expect(['/n', '/n/x', '/n/x/y', '/nn', '/n/repo'].map(owner)).toEqual([one, two, two, null, null]);
  });

  test('a deleted project leaves its sessions, in the inbox', () => {
    const { store, one } = setup();
    store.saveWorkspace(at('/a'));
    store.insertSession(session());
    store.setSessionWorkspace('s1', '/a');
    store.fileRepo('/a', one);
    expect(store.inbox()).toEqual([]);
    store.removeProject(one);
    expect(store.inbox()).toEqual([{ key: '/a', paths: ['/a'], sessions: 1, lastActivityAt: 1000 }]);
  });
});

test('a session lands in the inbox, is filed once, and the next one follows', async () => {
  const home = temporaryDirectory();
  const daemon = await testDaemon({ home });
  const path = clone(directory(), 'app', 'git@github.com:o/app.git');
  await post(daemon, '/hooks/claude', hook('UserPromptSubmit', { cwd: join(path, 'src') }));
  await daemon.settled();
  expect((await fleet(home, 'projects', 'inbox')).out).toContain('github.com/o/app');

  expect((await fleet(home, 'projects', 'add', 'App')).code).toBe(0);
  expect((await fleet(home, 'projects', 'file', path, 'app')).out).toContain(
    'github.com/o/app belongs to App',
  );
  expect((await fleet(home, 'projects', 'inbox')).out).toContain('empty');

  git(path, 'worktree', 'add', '-b', 'topic', '../app-topic');
  await post(daemon, '/hooks/claude', hook('UserPromptSubmit', { session_id: 's2', cwd: `${path}-topic` }));
  await daemon.settled();
  expect(daemon.store.workspace(`${path}-topic`)).toMatchObject({ branch: 'topic', projectId: 1 });
  expect((await fleet(home, 'projects')).out).toMatch(/App\s+progressing\s+2 .*github.com\/o\/app/);

  // The work tree is pruned: what was known of it stands.
  rmSync(`${path}-topic`, { recursive: true });
  await post(
    daemon,
    '/hooks/claude',
    hook('CwdChanged', { session_id: 's2', new_cwd: `${path}-topic/gone` }),
  );
  await daemon.settled();
  expect(daemon.store.session('s2')?.workspace).toBe(`${path}-topic`);
});

test('the API refuses what makes no sense, and says why', async () => {
  const daemon = await testDaemon();
  expect((await call(daemon, 'POST', '/api/projects', { name: 'App', status: 'planned' })).status).toBe(201);
  const refused = async (...args: [string, string, unknown]) => {
    const reply = await call(daemon, ...args);
    return [reply.status, ((await reply.json()) as { error: string }).error];
  };
  expect(await refused('POST', '/api/projects', { name: ' app ' })).toEqual([
    409,
    expect.stringContaining('already'),
  ]);
  expect(await refused('POST', '/api/projects', { name: '' })).toEqual([
    400,
    expect.stringContaining('name'),
  ]);
  expect(await refused('PATCH', '/api/projects/1', { status: 'progressing' })).toEqual([
    400,
    expect.stringContaining('status'),
  ]);
  expect(await refused('PATCH', '/api/projects/9', {})).toEqual([404, 'no such project']);
  expect(await refused('PUT', '/api/filing', { key: 'x', projectId: 9 })).toEqual([404, 'no such project']);
  expect((await call(daemon, 'DELETE', '/api/projects/1')).status).toBe(204);
  expect(daemon.store.projects()).toEqual([]);
});
