import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { Session, Workspace } from '../model.ts';
import type { Store } from '../store/store.ts';

/** Runs git where it can only read: no locks, no prompts. Null when it fails. */
function git(cwd: string, ...args: string[]): Promise<string | null> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  // Variables of a surrounding git command would point it at another repository.
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[name];
  return new Promise((done) => {
    execFile('git', ['-C', cwd, ...args], { env, timeout: 5000 }, (error, out) =>
      done(error ? null : out.trimEnd()),
    );
  });
}

/**
 * The name a remote goes by, whatever its protocol: `github.com/owner/name`. A remote that is a path
 * on this machine stays a path.
 */
export function repoKey(remote: string): string {
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(remote);
  const scp = url ? null : /^(?:[^/@:]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(remote);
  const [, host, path] = url ?? scp ?? [];
  if (!host || !path) return remote;
  const name = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  // GitHub and GitLab do not tell names apart by case.
  return `${host}/${name}`.toLowerCase();
}

/** A remote without the user name or token its URL may carry. */
const withoutCredentials = (remote: string): string =>
  remote.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1');

const plainDirectory = (path: string): Workspace => ({
  path,
  key: path,
  git: false,
  root: path,
  remote: null,
  branch: null,
  worktree: false,
});

/**
 * A directory that is gone was most likely a work tree, pruned since. One kept under `<clone>.wt/`, as
 * the workflow plugin does, still tells its clone.
 */
async function goneDirectory(directory: string): Promise<Workspace> {
  const [, path, clone] = /^((.+)\.wt\/[^/]+)/.exec(directory) ?? [];
  if (!path || !clone) return plainDirectory(directory);
  const main = await findWorkspace(clone);
  return main.git ? { ...main, path, branch: null, worktree: true } : plainDirectory(directory);
}

/** Finds out which workspace a directory is in. */
export async function findWorkspace(directory: string): Promise<Workspace> {
  const cwd = await realpath(directory).catch(() => null);
  if (cwd === null) return goneDirectory(directory);
  const found = await git(cwd, 'rev-parse', '--show-toplevel', '--git-common-dir');
  const [path, commonDir] = found?.split('\n') ?? [];
  if (!path || !commonDir) return plainDirectory(cwd);
  const common = resolve(cwd, commonDir);
  // The main work tree holds the common directory, except for a bare repository or a submodule.
  const top = dirname(common);
  const main = common.endsWith('/.git') && (await stat(top).catch(() => null)) ? top : null;
  const remote = await git(cwd, 'remote', 'get-url', 'origin');
  return {
    path,
    key: remote ? repoKey(remote) : (main ?? common),
    git: true,
    root: main ?? path,
    remote: remote ? withoutCredentials(remote) : null,
    branch: (await git(cwd, 'branch', '--show-current')) || null,
    worktree: main !== null && main !== path,
  };
}

export type Find = (directory: string) => Promise<Workspace>;

/**
 * The workspace a session belongs to: the repository it started in, in whichever of its work trees it
 * is now. A session that looks into another repository still belongs to its own; one that started in a
 * plain directory belongs to the first repository it enters.
 */
export function chooseWorkspace(own: Workspace, now: Workspace): Workspace {
  return now.git && (!own.git || own.key === now.key) ? now : own;
}

/** Keeps each session's workspace up to date as the session moves and its branch changes. */
export class WorkspaceTracker {
  readonly #store: Store;
  readonly #find: Find;
  readonly #log: (message: string) => void;
  /** The directory each session's workspace was last worked out from. */
  readonly #placed = new Map<string, string>();
  readonly #pending = new Map<string, Session>();
  #working: Promise<void> | null = null;
  #stopped = false;

  constructor(store: Store, log: (message: string) => void = () => {}, find: Find = findWorkspace) {
    this.#store = store;
    this.#log = log;
    this.#find = find;
  }

  /** Notes a session; the work is done in the background when it has moved. */
  note(session: Session): void {
    if (!session.cwd || this.#placed.get(session.id) === session.cwd || this.#stopped) return;
    this.#pending.set(session.id, session);
    void this.settle();
  }

  /** Finds the workspaces of sessions that have none, ended ones included. */
  async placeAll(): Promise<void> {
    for (const session of this.#store.sessions({ ended: true })) {
      if (session.cwd && session.workspace === null) this.#pending.set(session.id, session);
    }
    await this.settle();
  }

  /** Looks again at where the running sessions are: a branch can change under them. */
  async refresh(): Promise<void> {
    for (const session of this.#store.sessions()) if (session.cwd) this.#pending.set(session.id, session);
    await this.settle();
  }

  /** Resolves when every session noted so far has its workspace. */
  settle(): Promise<void> {
    this.#working ??= this.#work().finally(() => {
      this.#working = null;
    });
    return this.#working;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#pending.clear();
    await this.#working;
  }

  async #work(): Promise<void> {
    while (this.#pending.size > 0) {
      const batch = [...this.#pending.values()];
      this.#pending.clear();
      // Many sessions share a directory; each is looked up once a batch.
      const found = new Map<string, Promise<Workspace>>();
      const find = (directory: string) => {
        const known = found.get(directory) ?? this.#find(directory);
        found.set(directory, known);
        return known;
      };
      for (const { id } of batch) {
        try {
          await this.#place(id, find);
        } catch (error) {
          this.#log(`workspace not found: ${error}`);
        }
        if (this.#stopped) return;
      }
    }
  }

  async #place(id: string, find: Find): Promise<void> {
    const before = this.#store.session(id);
    if (!before?.cwd) return;
    const now = await find(before.cwd);
    const known = before.workspace ? this.#store.workspace(before.workspace) : undefined;
    const own = known?.git ? known : await find(before.startCwd ?? before.cwd);
    if (this.#stopped) return;
    const chosen = chooseWorkspace(own, now);
    // A work tree's directory is gone once it is pruned: what was known of it stands.
    if (chosen !== known) this.#store.saveWorkspace(chosen);
    if (chosen.path !== before.workspace) this.#store.setSessionWorkspace(id, chosen.path);
    this.#placed.set(id, before.cwd);
  }
}
