import type { CheckState, Project, ProjectCard, SessionSummary } from '../model.ts';
import type { Store } from '../store/store.ts';
import { projectHint, projectStatus } from './lifecycle.ts';
import { dayStart } from './usage.ts';
import { projectWork } from './work.ts';

/** Every project with what the board shows of it. */
export function board(store: Store, now: number): ProjectCard[] {
  const owner = new Map(store.workspaces().map(({ path, projectId }) => [path, projectId]));
  const byProject = new Map<number, SessionSummary[]>();
  for (const session of store.sessions({ ended: true })) {
    const id = owner.get(session.workspace ?? '');
    if (id != null) byProject.set(id, [...(byProject.get(id) ?? []), session]);
  }
  const today = new Map(store.usage('project', { from: dayStart(now) }).map((sum) => [sum.key, sum]));
  return store.projects().map((project) => card(store, project, byProject.get(project.id) ?? [], today, now));
}

function card(
  store: Store,
  project: Project,
  all: SessionSummary[],
  today: Map<unknown, ProjectCard['today'] & object>,
  now: number,
): ProjectCard {
  const sessions = all.filter(({ state }) => state !== 'ended');
  const { items, repos } = projectWork(store, project);
  const pulls = items.filter(({ kind }) => kind === 'pr');
  const narrowed = project.issueLabel !== null || project.issueMilestone !== null;
  const listed = items.length - pulls.length;
  const total = (key: 'openIssues' | 'openPrs' | 'closedIssues' | 'mergedPrs') =>
    repos.reduce((sum, repo) => sum + repo[key], 0);
  const situation = {
    project,
    sessions,
    lastActivityAt: all.length > 0 ? Math.max(...all.map((session) => session.lastActivityAt)) : null,
    // The tracker gives the newest hundred; its own count covers the rest, but not a filter.
    openIssues: narrowed ? listed : total('openIssues'),
    openPrs: total('openPrs'),
    finished: total('closedIssues') + total('mergedPrs'),
    workKnown:
      project.repos.length > 0 && project.repos.every((key) => repos.some((r) => r.repo === key && !r.error)),
    hasPlan: store.artifacts({ projectId: project.id }).some(({ kind }) => kind === 'plan'),
  };
  const checks = (state: CheckState) => pulls.filter((pull) => pull.checks === state).length;
  return {
    ...project,
    status: projectStatus(situation),
    setStatus: project.status,
    hint: projectHint(situation, now),
    sessions: sessions.map(({ id, state, waitingFor }) => ({ id, state, waitingFor })),
    lastActivityAt: situation.lastActivityAt,
    today: today.get(project.id) ?? null,
    openIssues: situation.openIssues,
    openPrs: situation.openPrs,
    checks: { passing: checks('passing'), failing: checks('failing'), pending: checks('pending') },
    resumable: store.parkedSessions(project.id).length,
    workError: repos.find(({ error }) => error)?.error ?? null,
  };
}
