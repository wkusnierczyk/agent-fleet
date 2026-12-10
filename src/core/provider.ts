import type { Command } from 'commander';
import type { Driver } from '../control/dispatcher.ts';
import type { LiveStatus } from '../control/plan.ts';
import type { AccountSource, Finding, LaunchRequest, ManagedStatus, UsageSample } from '../model.ts';
import type { Store } from '../store/store.ts';
import type { SignalSink } from './correlator.ts';
import type { LimitsProvider } from './limits.ts';
import type { Signal } from './session-state.ts';

/**
 * What the console needs of an agent program, in five parts: finding its sessions, their token use, the
 * plan's limits, control over sessions started elsewhere, and sessions of the console's own. Each part
 * can be missing. Everything that is particular to one program is behind this interface, in its
 * directory under `src/providers/`; nothing outside names a program, which `test/providers.test.ts` holds.
 */
export interface ProviderAdapter {
  /** The name in the store and in addresses, such as `/hooks/<name>`. */
  readonly name: string;
  /** The variable that moves the program's directory. */
  readonly directoryVariable: string;
  /** Where the program keeps its things, unless told otherwise. */
  defaultDirectory(env?: NodeJS.ProcessEnv): string;
  /** Follows the sessions of one account. */
  open(account: AccountSource, context: ProviderContext): AccountAdapter;
  /** Reads a hook event; null when it is not one. */
  readHook?(input: unknown, at: number, pid: number): ProviderEvent | null;
  /** What to say in the replies to hook events. */
  openReplies?(store: Store): Replies;
  /** The requests in an OTLP export of logs; none when the export is another program's. */
  readTelemetry?(body: unknown): UsageSample[];
  /** How to read the program's screen, for the keys. */
  readonly screen?: ScreenReader;
  /** What the program needs on the command line, such as installing its hooks. */
  commands?(defaults: { port: number }): Command[];
}

export interface ProviderContext {
  store: Store;
  correlator: SignalSink;
  /** The console's own directory. */
  home: string;
  log: (message: string) => void;
  exists?: ((pid: number) => boolean) | undefined;
}

/** One account of a provider: a directory with its own sign-in, settings and sessions. */
export interface AccountAdapter {
  /** Starts to follow what the program writes; reading what is there goes on in the background. */
  start(): void;
  stop(): Promise<void>;
  /** Called every second. */
  poll(): void;
  /** What a session's own process says it is doing at this moment; null when it does not say. */
  live(sessionId: string): LiveStatus | null;
  readonly limits: readonly LimitsProvider[];
  /** Runs sessions of the console's own; null when the program cannot be run that way. */
  readonly managed: ManagedDriver | null;
  /** What takes up an ended session in a terminal, started in the session's directory. */
  resume(sessionId: string): ResumeCommand;
}

export interface ResumeCommand {
  /** Variables that name the account, when it is not the program's default. */
  env: Record<string, string>;
  command: string[];
}

/** A hook event as the console keeps it, with what it says of its session. */
export interface ProviderEvent {
  name: string;
  sessionId: string;
  at: number;
  agentId: string | null;
  detail: string | null;
  signal: Signal;
  findings: Finding[];
}

/** Reaches sessions through the replies to their hooks. */
export interface Replies extends Driver {
  /** The reply to an event. `halted` says that it ends the session's turn. */
  reply(event: ProviderEvent, now: number): { body: object; halted: boolean };
  /** Closes what has waited too long. Called every second. */
  sweep(now: number): void;
  close(now: number): void;
}

/** A launch that cannot be done as asked; the message is for the user. */
export class LaunchError extends Error {}

/** Runs sessions of the console's own. */
export interface ManagedDriver extends Driver {
  has(sessionId: string): boolean;
  /** Resolves to the session's id. Throws `LaunchError`. */
  launch(request: LaunchRequest): Promise<string>;
  status(sessionId: string): ManagedStatus | null;
  answer(sessionId: string, question: string, allow: boolean, answers?: Record<string, string>): boolean;
  stop(): Promise<void>;
}

export interface ScreenReader {
  /** Whether a question or a menu shows, where a key would be an answer. */
  showsQuestion(screen: string): boolean;
  /** What is typed into the prompt so far; null when no prompt shows. */
  promptText(screen: string): string | null;
}
