import { randomUUID } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { Options, PermissionResult, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { DriverResult } from '../../control/dispatcher.ts';
import type { SignalSink } from '../../core/correlator.ts';
import { LaunchError, type ManagedDriver } from '../../core/provider.ts';
import type { Signal } from '../../core/session-state.ts';
import type { LaunchRequest, ManagedStatus, Operation, PendingQuestion, Session } from '../../model.ts';
import { directoryEnv } from './directory.ts';

/** The SDK's `query`, so that tests can stand in for it. */
export type StartQuery = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;

const startQuery = async (): Promise<StartQuery> => (await import('@anthropic-ai/claude-agent-sdk')).query;

/** The user's own `claude`, so that managed and other sessions are of one version; else the SDK's. */
export function findClaude(env: NodeJS.ProcessEnv = process.env): string | undefined {
  // A daemon started at login has a short PATH.
  const usual = [join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const directory of [...(env.PATH ?? '').split(delimiter), ...usual]) {
    if (!directory) continue;
    const path = join(directory, 'claude');
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {}
  }
  return undefined;
}

/** The environment for a session of its own, also when the daemon was started from inside another one. */
function cleanEnvironment(claudeDir: string | undefined): Record<string, string> {
  const inherited =
    /^(?:CLAUDECODE$|CLAUDE_CODE_(?:SESSION|CHILD|MESSAGING|BRIDGE|ENTRYPOINT|EXECPATH)|CLAUDE_PID$|AI_AGENT$)/;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !inherited.test(name)) env[name] = value;
  }
  return claudeDir === undefined ? env : { ...env, ...directoryEnv(claudeDir) };
}

/** What is sent to a session, as the SDK reads it: an endless list that messages are added to. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  readonly #messages: SDKUserMessage[] = [];
  #wake: (() => void) | null = null;
  #closed = false;

  add(text: string): void {
    this.#messages.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
    this.#wake?.();
  }

  close(): void {
    this.#closed = true;
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage, void> {
    while (!this.#closed) {
      const next = this.#messages.shift();
      if (next) yield next;
      else {
        await new Promise<void>((resolve) => {
          this.#wake = resolve;
        });
      }
    }
  }
}

interface Managed {
  query: Query;
  inbox: Inbox;
  cwd: string;
  questions: Map<
    string,
    { question: PendingQuestion; input: Record<string, unknown>; answer: (r: PermissionResult) => void }
  >;
  lastReply: string | null;
  ended: Promise<void>;
}

const detailLength = 4000;

/** What a tool is about to do, for the user to judge: the command, the file, or the whole input. */
function detailOf(tool: string, input: Record<string, unknown>): string {
  const main = tool === 'Bash' ? input.command : undefined;
  const text = typeof main === 'string' ? main : JSON.stringify(input, null, 2);
  // Cut in the middle of what is asked about, a harmless beginning could hide the rest.
  return text.length > detailLength
    ? `${text.slice(0, detailLength)}\n… and ${text.length - detailLength} more characters`
    : text;
}

function optionsOf(input: Record<string, unknown>): PendingQuestion['choices'] {
  if (!Array.isArray(input.questions)) return [];
  return input.questions.flatMap((each: { question?: unknown; multiSelect?: unknown; options?: unknown }) => {
    const options = Array.isArray(each.options) ? each.options : [];
    if (typeof each.question !== 'string') return [];
    const labels = options.map((option: { label?: unknown }) => String(option?.label ?? '')).filter(Boolean);
    return [{ question: each.question, options: labels, several: each.multiSelect === true }];
  });
}

export interface ManagedOptions {
  correlator: SignalSink;
  log?: (message: string) => void;
  claudeDir?: string | undefined;
  start?: StartQuery;
  now?: () => number;
}

/**
 * Sessions the console starts itself, through the Claude Agent SDK. They run as children of the daemon
 * and end with it, and can be resumed. They report through the same hooks, transcripts and process
 * files as any other; what the SDK tells comes on top. What a session asks and answers is held in
 * memory for the console's pages, and never stored.
 */
export class ManagedSessions implements ManagedDriver {
  readonly #correlator: SignalSink;
  readonly #log: (message: string) => void;
  readonly #claudeDir: string | undefined;
  readonly #start: StartQuery | undefined;
  readonly #now: () => number;
  readonly #sessions = new Map<string, Managed>();
  /** Those that are being started. */
  readonly #starting = new Set<string>();

  constructor({ correlator, log = () => {}, claudeDir, start, now = Date.now }: ManagedOptions) {
    this.#correlator = correlator;
    this.#log = log;
    this.#claudeDir = claudeDir;
    this.#start = start;
    this.#now = now;
  }

  readonly has = (sessionId: string): boolean => this.#sessions.has(sessionId);

  /** Starts a session, or takes up one that has ended. Resolves to its id. */
  async launch(request: LaunchRequest): Promise<string> {
    const id = request.resume ?? randomUUID();
    if (this.has(id) || this.#starting.has(id)) throw new LaunchError('the session is running already');
    this.#starting.add(id);
    try {
      await this.#launch(id, request);
      return id;
    } finally {
      this.#starting.delete(id);
    }
  }

  async #launch(id: string, { cwd, prompt, model, permissionMode, resume }: LaunchRequest): Promise<void> {
    const start = this.#start ?? (await startQuery());
    const inbox = new Inbox();
    const questions: Managed['questions'] = new Map();
    const executable = this.#start ? undefined : findClaude();
    const query = start({
      prompt: inbox,
      options: {
        cwd,
        permissionMode,
        ...(resume ? { resume } : { sessionId: id }),
        ...(model && { model }),
        ...(executable && { pathToClaudeCodeExecutable: executable }),
        env: cleanEnvironment(this.#claudeDir),
        stderr: (text) => this.#log(`session ${id.slice(0, 8)}: ${text.trim()}`),
        canUseTool: (tool, input, { signal, requestId, title, agentID }) =>
          new Promise((resolve) => {
            const settle = (result: PermissionResult) => {
              if (!questions.delete(requestId)) return;
              if (questions.size === 0) this.#signal(id, 'prompted');
              resolve(result);
            };
            const choices = tool === 'AskUserQuestion' ? optionsOf(input) : [];
            const question: PendingQuestion = {
              ...{ id: requestId, tool, title: title ?? null, agentId: agentID ?? null },
              ...{ detail: choices.length > 0 ? '' : detailOf(tool, input), choices, askedAt: this.#now() },
            };
            questions.set(requestId, { question, input, answer: settle });
            // Claude Code withdraws a question when its turn is interrupted.
            signal.addEventListener('abort', () =>
              settle({ behavior: 'deny', message: 'The question was withdrawn.' }),
            );
            this.#signal(id, 'waiting', tool === 'AskUserQuestion' ? 'question' : 'permission_prompt');
          }),
      },
    });
    const managed: Managed = { query, inbox, cwd, questions, lastReply: null, ended: Promise.resolve() };
    this.#sessions.set(id, managed);
    this.#signal(id, 'started');
    managed.ended = this.#follow(id, managed);
    inbox.add(prompt);
    this.#signal(id, 'prompted');
  }

  #signal(sessionId: string, kind: Signal['kind'], reason: string | null = null): void {
    const cwd = this.#sessions.get(sessionId)?.cwd ?? null;
    this.#correlator.signal({
      sessionId,
      provider: 'claude',
      at: this.#now(),
      kind,
      reason,
      cwd,
      managed: true,
    });
  }

  async #follow(id: string, managed: Managed): Promise<void> {
    let reason = 'closed';
    try {
      for await (const message of managed.query) {
        if (message.type === 'assistant' && message.parent_tool_use_id === null) {
          const text = message.message.content
            .flatMap((block) => (block.type === 'text' ? [block.text] : []))
            .join('\n');
          if (text) managed.lastReply = text;
        } else if (message.type === 'result') {
          this.#signal(id, 'finished');
        }
      }
    } catch (error) {
      reason = 'error';
      this.#log(`session ${id.slice(0, 8)} ended: ${error}`);
    }
    managed.inbox.close();
    this.#sessions.delete(id);
    this.#correlator.signal({ sessionId: id, provider: 'claude', at: this.#now(), kind: 'ended', reason });
  }

  async send(operation: Operation, session: Session, _: unknown, text: string): Promise<DriverResult> {
    const managed = this.#sessions.get(session.id);
    if (!managed) return { outcome: 'failed', reason: 'The session has ended.' };
    if (operation === 'message') {
      managed.inbox.add(text);
      if (session.state !== 'waiting' || session.waitingFor === 'idle_prompt')
        this.#signal(session.id, 'prompted');
      return { outcome: 'done' };
    }
    if (operation === 'interrupt') {
      await managed.query.interrupt();
      this.#signal(session.id, 'finished');
      return { outcome: 'done' };
    }
    await this.#close(managed);
    return { outcome: 'done' };
  }

  async #close(managed: Managed): Promise<void> {
    managed.inbox.close();
    managed.query.close();
    await managed.ended;
  }

  status(sessionId: string): ManagedStatus | null {
    const managed = this.#sessions.get(sessionId);
    if (!managed) return null;
    return {
      lastReply: managed.lastReply,
      questions: [...managed.questions.values()].map(({ question }) => question),
    };
  }

  /** Answers a question the session asks. False when it is not asked any more. */
  answer(
    sessionId: string,
    questionId: string,
    allow: boolean,
    answers: Record<string, string> = {},
  ): boolean {
    const asked = this.#sessions.get(sessionId)?.questions.get(questionId);
    if (!asked) return false;
    if (!allow) asked.answer({ behavior: 'deny', message: 'The user said no.' });
    else if (asked.question.choices.length > 0)
      asked.answer({ behavior: 'allow', updatedInput: { ...asked.input, answers } });
    else asked.answer({ behavior: 'allow', updatedInput: asked.input });
    return true;
  }

  /** Ends every session; the daemon is stopping. */
  async stop(): Promise<void> {
    await Promise.all([...this.#sessions.values()].map((managed) => this.#close(managed)));
  }
}
