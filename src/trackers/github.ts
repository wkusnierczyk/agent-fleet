import { execFile } from 'node:child_process';
import { z } from 'zod';
import { TrackerError, type TrackerProvider } from '../core/work.ts';
import type { CheckState, RepoWork, ReviewState, WorkItem } from '../model.ts';

/** Everything the console shows of a repository, in one request. */
const query = `query ($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    issues(states: OPEN, first: 100, orderBy: {field: UPDATED_AT, direction: DESC}) {
      totalCount
      nodes { number title url updatedAt labels(first: 30) { nodes { name } } milestone { title } }
    }
    pullRequests(states: OPEN, first: 50, orderBy: {field: UPDATED_AT, direction: DESC}) {
      totalCount
      nodes {
        number title url updatedAt isDraft headRefName isCrossRepository reviewDecision
        labels(first: 30) { nodes { name } } milestone { title }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
    closed: issues(states: CLOSED) { totalCount }
    merged: pullRequests(states: MERGED) { totalCount }
  }
}`;

const item = z.object({
  number: z.int(),
  title: z.string(),
  url: z.string(),
  updatedAt: z.iso.datetime(),
  labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }).nullable(),
  milestone: z.object({ title: z.string() }).nullable(),
});
const pull = item.extend({
  isDraft: z.boolean(),
  headRefName: z.string(),
  isCrossRepository: z.boolean(),
  reviewDecision: z.string().nullable(),
  commits: z.object({
    nodes: z.array(
      z.object({ commit: z.object({ statusCheckRollup: z.object({ state: z.string() }).nullable() }) }),
    ),
  }),
});
const total = z.object({ totalCount: z.int() });
const answer = z.object({
  data: z.object({
    repository: z.object({
      issues: total.extend({ nodes: z.array(item) }),
      pullRequests: total.extend({ nodes: z.array(pull) }),
      closed: total,
      merged: total,
    }),
  }),
});

const checks: Record<string, CheckState> = {
  SUCCESS: 'passing',
  FAILURE: 'failing',
  ERROR: 'failing',
  PENDING: 'pending',
  EXPECTED: 'pending',
};
const reviews: Record<string, ReviewState> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes_requested',
  REVIEW_REQUIRED: 'review_required',
};

const common = (repo: string, kind: WorkItem['kind'], node: z.infer<typeof item>) => ({
  repo,
  kind,
  number: node.number,
  title: node.title,
  // It becomes a link in the console, so it has to be one to GitHub.
  url: node.url.startsWith('https://github.com/') ? node.url : `https://${repo}`,
  updatedAt: Date.parse(node.updatedAt),
  labels: node.labels?.nodes.map(({ name }) => name) ?? [],
  milestone: node.milestone?.title ?? null,
});

export function readWork(repo: string, body: unknown): RepoWork {
  const { issues, pullRequests, closed, merged } = answer.parse(body).data.repository;
  return {
    items: [
      ...issues.nodes.map((node) => ({
        ...common(repo, 'issue', node),
        draft: false,
        branch: null,
        checks: null,
        review: null,
      })),
      ...pullRequests.nodes.map((node) => ({
        ...common(repo, 'pr', node),
        draft: node.isDraft,
        branch: node.isCrossRepository ? null : node.headRefName,
        checks: checks[node.commits.nodes[0]?.commit.statusCheckRollup?.state ?? ''] ?? null,
        review: reviews[node.reviewDecision ?? ''] ?? null,
      })),
    ],
    openIssues: issues.totalCount,
    openPrs: pullRequests.totalCount,
    closedIssues: closed.totalCount,
    mergedPrs: merged.totalCount,
  };
}

/** The token of the `gh` command's sign-in, read when it is needed and kept nowhere. */
const ghToken = (): Promise<string | null> =>
  new Promise((resolve) => {
    execFile('gh', ['auth', 'token', '--hostname', 'github.com'], { timeout: 10_000 }, (error, out) =>
      resolve(error ? null : out.trim() || null),
    );
  });

const api = 'https://api.github.com';
/** The whole is asked for this often even when nothing seems to have changed. */
const fullEveryMs = 15 * 60 * 1000;

export interface GitHubOptions {
  fetch?: typeof globalThis.fetch;
  token?: () => Promise<string | null>;
}

/**
 * GitHub, with the user's own `gh` sign-in. A repository is first asked whether an issue or a pull
 * request changed, in a conditional request that costs nothing when none did. Finishing checks do not
 * count as a change to GitHub, so while any are running the whole is asked for each time.
 */
export class GitHub implements TrackerProvider {
  readonly #fetch: typeof globalThis.fetch;
  readonly #token: () => Promise<string | null>;
  readonly #known = new Map<string, { etag: string | null; fullAt: number; pending: boolean }>();

  constructor({ fetch = globalThis.fetch, token = ghToken }: GitHubOptions = {}) {
    this.#fetch = fetch;
    this.#token = token;
  }

  has(repo: string): boolean {
    return /^github\.com\/[^/]+\/[^/]+$/.test(repo);
  }

  forget(repo: string): void {
    this.#known.delete(repo);
  }

  async list(repo: string, now: number): Promise<RepoWork | null> {
    const [, owner = '', name = ''] = repo.split('/');
    const token = await this.#token();
    if (!token) throw new TrackerError('not signed in to GitHub; run: gh auth login');

    const known = this.#known.get(repo);
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues`;
    const probe = await this.#ask(token, `${path}?state=all&sort=updated&per_page=1`, now, {
      ...(known?.etag && { headers: { 'if-none-match': known.etag } }),
    });
    await probe.body?.cancel();
    const same = probe.status === 304;
    if (same && known && !known.pending && now - known.fullAt < fullEveryMs) return null;

    const reply = await this.#ask(token, '/graphql', now, {
      method: 'POST',
      body: JSON.stringify({ query, variables: { owner, name } }),
    });
    const body: unknown = await reply.json().catch(() => null);
    let work: RepoWork;
    try {
      work = readWork(repo, body);
    } catch {
      const errors = (body as { errors?: { type?: string; message?: string }[] } | null)?.errors;
      const limited = errors?.some(({ type }) => type === 'RATE_LIMITED');
      throw new TrackerError(
        errors?.[0]?.message ?? 'GitHub’s answer was not understood',
        limited ? retryAt(reply, now) : null,
      );
    }
    this.#known.set(repo, {
      etag: same ? (known?.etag ?? null) : probe.headers.get('etag'),
      fullAt: now,
      pending: work.items.some((each) => each.checks === 'pending'),
    });
    return work;
  }

  async #ask(token: string, path: string, now: number, init: RequestInit): Promise<Response> {
    let reply: Response;
    try {
      reply = await this.#fetch(api + path, {
        ...init,
        headers: {
          ...init.headers,
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'agent-fleet',
        },
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new TrackerError('GitHub could not be reached');
    }
    if (reply.ok || reply.status === 304) return reply;
    await reply.body?.cancel();
    const limited =
      reply.status === 429 || (reply.status === 403 && reply.headers.get('x-ratelimit-remaining') === '0');
    if (limited || reply.headers.has('retry-after')) {
      throw new TrackerError('GitHub’s rate limit is reached', retryAt(reply, now));
    }
    if (reply.status === 401) throw new TrackerError('GitHub refused the sign-in; run: gh auth login');
    if (reply.status === 404)
      throw new TrackerError('GitHub has no such repository, or your sign-in may not see it');
    throw new TrackerError(`GitHub answered ${reply.status}`);
  }
}

function retryAt(reply: Response, now: number): number {
  const seconds = Number(reply.headers.get('retry-after') ?? Number.NaN);
  if (Number.isFinite(seconds)) return now + seconds * 1000;
  const reset = Number(reply.headers.get('x-ratelimit-reset') ?? Number.NaN) * 1000;
  return reset > now ? reset : now + 5 * 60 * 1000;
}
