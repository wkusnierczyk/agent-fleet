/** The domain's records, as the store keeps them and the API returns them. Times are epoch milliseconds. */

export type SessionState = 'working' | 'waiting' | 'idle' | 'ended';

/** Where a session can be reached. */
export type Surface = 'tmux' | 'iterm2' | 'terminal';

export interface Session {
  /** The provider's own session id; a Claude Code transcript's file name. */
  id: string;
  provider: string;
  /** The account it runs on; null until that is known. */
  account: number | null;
  state: SessionState;
  /** When the state last changed. */
  stateAt: number;
  /** Why it waits, e.g. `permission_prompt`; set only while waiting. */
  waitingFor: string | null;
  /** The subagent that waits; null when it is the session's own conversation. */
  waitingAgentId: string | null;
  cwd: string | null;
  /** Where it was first seen. */
  startCwd: string | null;
  /** The path of the workspace it belongs to; null until that is found out. */
  workspace: string | null;
  branch: string | null;
  transcriptPath: string | null;
  model: string | null;
  permissionMode: string | null;
  pid: number | null;
  /** When that process started, which tells it from a later one with the same number. */
  pidStartedAt: number | null;
  /** Its terminal, such as `ttys003`. */
  tty: string | null;
  /** What its terminal is in; null while that is not known, or it has none. */
  surface: Surface | null;
  /** Its tmux pane, such as `%3`. */
  pane: string | null;
  /** Whether the console started it. */
  managed: boolean;
  /** Its Remote Control page, while that is on. */
  remoteUrl: string | null;
  startedAt: number;
  lastActivityAt: number;
  endedAt: number | null;
  endReason: string | null;
}

/** What is known of a session from one signal. Fields left out keep their stored value. */
export type SessionPatch = Pick<Session, 'id'> & Partial<Omit<Session, 'id'>>;

export interface SessionEvent {
  sessionId: string;
  at: number;
  name: string;
  /** Names the event's kind further: a tool's name, a notification's type, an end reason. Never content. */
  detail: string | null;
}

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface UsageSample extends TokenCounts {
  sessionId: string;
  /** The provider's id for the API request. One request is one sample, whichever source reports it. */
  requestId: string;
  at: number;
  model: string | null;
  /** The subagent that made the request; null for the session itself. */
  agentId: string | null;
  /** What the request would cost at the API's prices, in US dollars; null when nobody said. */
  cost: number | null;
}

export interface SessionSummary extends Session {
  /** The project its workspace belongs to; null while that is in the inbox. */
  projectId: number | null;
  tokens: TokenCounts;
}

/** How far a transcript has been read. */
export interface TranscriptPosition {
  path: string;
  inode: number;
  offset: number;
  /** The parser's version; a newer parser reads the file again. */
  parser: number;
}

/** A directory sessions run in: a git work tree, or a plain directory. */
export interface Workspace {
  /** The work tree's top level, or the directory itself. */
  path: string;
  /** What names the repository, the same for all its clones and work trees; a plain directory's path. */
  key: string;
  git: boolean;
  /** The top level of the main work tree. */
  root: string;
  remote: string | null;
  branch: string | null;
  /** Whether it is a work tree beside the main one. */
  worktree: boolean;
}

export interface FiledWorkspace extends Workspace {
  projectId: number | null;
}

/** What the user can set. */
export const settableStatuses = ['pending', 'planned', 'parked', 'complete'] as const;
export type SettableStatus = (typeof settableStatuses)[number];

export interface Project {
  id: number;
  name: string;
  status: SettableStatus;
  notes: string;
  createdAt: number;
  /** Only issues with this label are the project's; null for all of its repositories'. */
  issueLabel: string | null;
  /** Only issues of this milestone are the project's; null for all. */
  issueMilestone: string | null;
  /** The keys of its repositories and directories. */
  repos: string[];
}

/** Workspaces of one repository that no project has yet. */
export interface InboxItem {
  key: string;
  paths: string[];
  sessions: number;
  lastActivityAt: number;
}

/** What usage can be summed by. `day` is the local calendar day, as `2026-12-31`. */
export const usageGroups = ['project', 'account', 'session', 'workspace', 'agent', 'model', 'day'] as const;
export type UsageGroup = (typeof usageGroups)[number];

export interface UsageSum extends TokenCounts {
  /** What was summed: an id, a path, a name or a day. Null for usage that belongs to none. */
  key: string | number | null;
  requests: number;
  /** The cost at the API's prices of the requests whose cost is known; not what a subscription pays. */
  cost: number;
  costedRequests: number;
}

export interface UsageFilter {
  from?: number;
  /** Up to, and not including. */
  to?: number;
  sessionId?: string;
  projectId?: number;
  accountId?: number;
}

/** How fast tokens were used lately, per minute. */
export interface BurnRate extends TokenCounts {
  minutes: number;
}

/** A plan's window, such as `five_hour`. */
export interface LimitWindow {
  name: string;
  /** In percent of what the plan allows. */
  used: number;
  resetsAt: number | null;
}

export interface LimitReading {
  /** When it was true, which can be well before it was read. */
  at: number;
  windows: LimitWindow[];
}

export interface LimitStatus {
  account: Pick<Account, 'id' | 'name'>;
  provider: string;
  /** Who said it; null when nobody did. */
  source: string | null;
  readAt: number | null;
  /** Empty when the limits are unknown. */
  windows: (LimitWindow & {
    /** When it runs out at the pace of the last half hour; null when it does not before it resets. */
    projectedAt: number | null;
    /** When the window began; null when its length is not known. */
    from: number | null;
    /** What each project used in it, on this account. */
    usage: UsageSum[];
  })[];
}

export type CheckState = 'passing' | 'failing' | 'pending';
export type ReviewState = 'approved' | 'changes_requested' | 'review_required';

/** An open issue or pull request, of whichever tracker. */
export interface WorkItem {
  /** The key of the repository, as in `Workspace.key`. */
  repo: string;
  kind: 'issue' | 'pr';
  number: number;
  title: string;
  url: string;
  updatedAt: number;
  labels: string[];
  milestone: string | null;
  /** The rest is for pull requests alone. */
  draft: boolean;
  /** Its head branch, when that is in the repository itself and not in a fork. */
  branch: string | null;
  checks: CheckState | null;
  review: ReviewState | null;
}

/** What a tracker says of a repository at one time. */
export interface RepoWork {
  items: WorkItem[];
  openIssues: number;
  openPrs: number;
  closedIssues: number;
  mergedPrs: number;
}

export interface RepoStatus extends Omit<RepoWork, 'items'> {
  repo: string;
  /** When the items were last known to be right. */
  checkedAt: number;
  /** Why the last attempt failed; the items are then those of `checkedAt`. */
  error: string | null;
}

export interface ProjectWork {
  items: (WorkItem & {
    /** Sessions on the pull request's branch. */
    sessions: string[];
  })[];
  repos: RepoStatus[];
}

export type AgentState = 'working' | 'idle' | 'ended';

/** A subagent or teammate inside a session. */
export interface Agent {
  sessionId: string;
  id: string;
  /** What it is, such as `Explore`; null until somebody says. */
  kind: string | null;
  state: AgentState;
  startedAt: number;
  lastActivityAt: number;
}

export type TaskState = 'open' | 'working' | 'done';

/** An entry of a session's own task list. */
export interface Task {
  sessionId: string;
  id: string;
  title: string | null;
  state: TaskState;
  createdAt: number;
  updatedAt: number;
}

/** A file written, a plan, a pull request, or a page published on claude.ai. */
export const artifactKinds = ['file', 'plan', 'pr', 'page'] as const;
export type ArtifactKind = (typeof artifactKinds)[number];

/** Something a session made. */
export interface Artifact {
  sessionId: string;
  kind: ArtifactKind;
  /** A path or a URL. */
  link: string;
  firstAt: number;
  lastAt: number;
}

/** Something learned of what is inside a session, from a hook or a transcript. */
export type Finding =
  | { type: 'agent'; at: number; id: string; kind: string | null; state: AgentState }
  | { type: 'task'; at: number; id: string; title: string | null; state: TaskState | 'deleted' | null }
  | { type: 'artifact'; at: number; kind: ArtifactKind; link: string };

/** Whose records to list. */
export type Scope = { sessionId: string } | { projectId: number };

/** A project's status as shown: what the user set, or *progressing* while a session is active. */
export type ProjectStatus = SettableStatus | 'progressing';
export const projectStatuses = ['progressing', 'pending', 'planned', 'parked', 'complete'] as const;

export interface ProjectHint {
  status: SettableStatus;
  reason: string;
}

/** A project as the board shows it. */
export interface ProjectCard extends Omit<Project, 'status'> {
  status: ProjectStatus;
  setStatus: SettableStatus;
  hint: ProjectHint | null;
  /** The sessions that have not ended. */
  sessions: Pick<Session, 'id' | 'state' | 'waitingFor'>[];
  lastActivityAt: number | null;
  today: UsageSum | null;
  openIssues: number;
  openPrs: number;
  /** How many of its open pull requests have checks in each state. */
  checks: Record<CheckState, number>;
  /** Why its issues and pull requests may be out of date. */
  workError: string | null;
  /** How many sessions that were stopped to park it can be resumed. */
  resumable: number;
}

/** The kinds of record a client may hold a copy of; the event stream names those that changed. */
export const topics = ['sessions', 'projects', 'usage', 'limits', 'work'] as const;
export type Topic = (typeof topics)[number];

export const operations = ['interrupt', 'stop', 'message'] as const;
/** What can be asked of a session: to end its turn, to end altogether, or to take a message. */
export type Operation = (typeof operations)[number];

/** How it is done: in the reply to a hook, with keys in its terminal, with a signal to its process, or, for one the console started, through the SDK. */
export type Mechanism = 'hook' | 'tmux' | 'iterm2' | 'signal' | 'sdk';

/** What would be done, the first way first, or why nothing can be. */
export type ControlPlan = { mechanisms: Mechanism[] } | { refused: string };

/** An entry of the log of everything the console did to a session, or would not do. */
export interface Action {
  id: number;
  sessionId: string;
  operation: Operation;
  mechanism: Mechanism | null;
  /** `pending` is waiting for the session's next tool call. */
  outcome: 'pending' | 'done' | 'refused' | 'failed';
  reason: string | null;
  requestedAt: number;
  finishedAt: number | null;
}

/** A session that was stopped to park its project. */
export interface ParkedSession {
  sessionId: string;
  /** Where it has to be resumed. */
  directory: string | null;
  parkedAt: number;
}

export interface ParkResult {
  stopped: string[];
  /** Those that would not stop, each with the reason. With any, the project is parked only in part. */
  running: { sessionId: string; reason: string }[];
}

export interface ResumeResult {
  sessionId: string;
  /** Whether it was started, in a new tmux window. */
  started: boolean;
  /** What starts it by hand. Null when its directory is not there any more. */
  command: string | null;
  reason: string | null;
}

/** How much a session may do without asking. Never all of it: the mode that asks for nothing is not offered. */
export const launchModes = ['default', 'acceptEdits', 'plan', 'auto'] as const;
export type LaunchMode = (typeof launchModes)[number];

export interface LaunchRequest {
  cwd: string;
  prompt: string;
  model?: string | undefined;
  permissionMode: LaunchMode;
  /** The id of an ended session to go on with. */
  resume?: string | undefined;
  /** The account to run it on. Can be left out when only one will do, and is not asked about with `resume`. */
  account?: number | undefined;
}

/** What a managed session asks and waits for. */
export interface PendingQuestion {
  id: string;
  tool: string;
  /** Claude Code's own wording of the question, when it gives one. */
  title: string | null;
  /** Set when a subagent asks. */
  agentId: string | null;
  /** What the tool is about to do. */
  detail: string;
  /** For a question with answers to choose from. */
  choices: { question: string; options: string[]; several: boolean }[];
  askedAt: number;
}

/** What a managed session shows. Held in memory only. */
export interface ManagedStatus {
  lastReply: string | null;
  questions: PendingQuestion[];
}

/** A provider's directory with its own sign-in, settings and sessions. */
export interface AccountSource {
  provider: string;
  directory: string;
}

export interface Account extends AccountSource {
  id: number;
  name: string;
  /** The user's own note of the plan it is on. */
  plan: string | null;
  createdAt: number;
}

export interface AccountInfo extends Account {
  /** Whether the console can start sessions on it. */
  launches: boolean;
}
