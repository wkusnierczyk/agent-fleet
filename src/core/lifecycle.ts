import type { Project, ProjectHint, ProjectStatus, Session } from '../model.ts';

const day = 24 * 60 * 60 * 1000;
/** A project this long without a sign of life may want to be parked. */
export const quietDays = 7;

/** What the status and the hints of a project are drawn from. */
export interface Situation {
  project: Pick<Project, 'status'>;
  sessions: Pick<Session, 'state'>[];
  /** The last sign of life of any of its sessions, ended ones included; null when it never had one. */
  lastActivityAt: number | null;
  /** Open issues that are the project's own. */
  openIssues: number;
  openPrs: number;
  /** Issues closed and pull requests merged. */
  finished: number;
  /** Whether the counts are known to be right for all of its repositories. */
  workKnown: boolean;
  /** Whether a session wrote a plan. */
  hasPlan: boolean;
}

/** *Progressing* shows in the sessions alone; every other status is the one the user set. */
export function projectStatus({ project, sessions }: Pick<Situation, 'project' | 'sessions'>): ProjectStatus {
  const active = sessions.some(({ state }) => state === 'working' || state === 'waiting');
  return active ? 'progressing' : project.status;
}

/** A change of status the user may want to make. The console never makes it by itself. */
export function projectHint(situation: Situation, now: number): ProjectHint | null {
  const { project, lastActivityAt, openIssues, openPrs, finished, workKnown, hasPlan } = situation;
  if (projectStatus(situation) === 'progressing') return null;
  const quiet = now - (lastActivityAt ?? Number.NEGATIVE_INFINITY);
  if (project.status !== 'complete' && workKnown && openIssues === 0 && openPrs === 0 && finished > 0) {
    return { status: 'complete', reason: 'every issue is closed and every pull request merged' };
  }
  if (project.status !== 'pending' && project.status !== 'planned') return null;
  if (lastActivityAt !== null && quiet > quietDays * day) {
    return { status: 'parked', reason: `nothing has happened for ${Math.floor(quiet / day)} days` };
  }
  if (project.status === 'pending' && quiet > day && (openIssues > 0 || hasPlan)) {
    return { status: 'planned', reason: openIssues > 0 ? 'it has open issues' : 'it has a plan' };
  }
  return null;
}
