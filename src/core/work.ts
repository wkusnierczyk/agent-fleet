import type { Project, ProjectWork, RepoWork } from '../model.ts';
import type { Store } from '../store/store.ts';

/** A place where a repository's issues and pull requests are kept. */
export interface TrackerProvider {
  /** Whether a repository, by its key, is kept here. */
  has(repo: string): boolean;
  /** The repository's open work; null when it is as it was the last time. Throws `TrackerError`. */
  list(repo: string, now: number): Promise<RepoWork | null>;
  /** Nothing is known of the repository any more, so the next answer has to be whole. */
  forget?(repo: string): void;
}

export class TrackerError extends Error {
  /** When it makes sense to ask again; the tracker's own word for it, if it gave one. */
  readonly retryAt: number | null;

  constructor(message: string, retryAt: number | null = null) {
    super(message);
    this.retryAt = retryAt;
  }
}

/**
 * The open issues and pull requests of a project's repositories. An issue counts when it passes the
 * project's filter; a pull request belongs to the sessions on its branch.
 */
export function projectWork(store: Store, project: Project): ProjectWork {
  const passes = (item: { labels: string[]; milestone: string | null }) =>
    (project.issueLabel === null ||
      item.labels.some((label) => label.toLowerCase() === project.issueLabel?.toLowerCase())) &&
    (project.issueMilestone === null ||
      item.milestone?.toLowerCase() === project.issueMilestone.toLowerCase());

  const onBranch = new Map<string, string[]>();
  const workspaces = new Map(store.workspaces().map((workspace) => [workspace.path, workspace]));
  for (const session of store.sessions()) {
    const workspace = workspaces.get(session.workspace ?? '');
    // Git was asked lately; the transcript's branch is that of the last message.
    const branch = workspace?.branch ?? session.branch;
    if (!workspace || !branch) continue;
    const place = `${workspace.key}\n${branch}`;
    onBranch.set(place, [...(onBranch.get(place) ?? []), session.id]);
  }

  return {
    items: store
      .workItems(project.repos)
      .filter((item) => item.kind === 'pr' || passes(item))
      .map((item) => ({
        ...item,
        sessions: item.branch ? (onBranch.get(`${item.repo}\n${item.branch}`) ?? []) : [],
      })),
    repos: store.trackedRepos().filter(({ repo }) => project.repos.includes(repo)),
  };
}

/** Keeps the work of every repository that belongs to a project up to date. */
export class WorkPoller {
  readonly #store: Store;
  readonly #trackers: readonly TrackerProvider[];
  readonly #retryAt = new Map<TrackerProvider, number>();

  constructor(store: Store, trackers: readonly TrackerProvider[]) {
    this.#store = store;
    this.#trackers = trackers;
  }

  async poll(now: number): Promise<void> {
    const repos = new Set(this.#store.filedRepos());
    for (const { repo } of this.#store.trackedRepos()) {
      if (repos.has(repo)) continue;
      this.#store.forgetWork(repo);
      for (const tracker of this.#trackers) tracker.forget?.(repo);
    }
    for (const repo of repos) {
      const tracker = this.#trackers.find((each) => each.has(repo));
      if (!tracker || (this.#retryAt.get(tracker) ?? 0) > now) continue;
      try {
        const work = await tracker.list(repo, now);
        // It may have left its project meanwhile.
        if (!this.#store.filedRepos().includes(repo)) continue;
        if (work) this.#store.saveWork(repo, work, now);
        else this.#store.noteWork(repo, now, null);
      } catch (error) {
        this.#store.noteWork(repo, now, (error as Error).message);
        if (error instanceof TrackerError && error.retryAt !== null)
          this.#retryAt.set(tracker, error.retryAt);
      }
    }
  }
}
