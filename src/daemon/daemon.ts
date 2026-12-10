import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { readConfig } from '../config.ts';
import { Dispatcher } from '../control/dispatcher.ts';
import { HookReplies } from '../control/hook-replies.ts';
import { ITerm2 } from '../control/iterm2.ts';
import { KeyDriver } from '../control/keys.ts';
import { Parking } from '../control/parking.ts';
import { ProcessTable } from '../control/process-table.ts';
import { type Run, run } from '../control/run.ts';
import { StopDriver } from '../control/stop.ts';
import { Tmux } from '../control/tmux.ts';
import { Correlator } from '../core/correlator.ts';
import { Limits } from '../core/limits.ts';
import { type TrackerProvider, WorkPoller } from '../core/work.ts';
import { WorkspaceTracker } from '../core/workspaces.ts';
import type { UsageSample } from '../model.ts';
import { databasePath, endpointPath, hookTokenPath, rateLimitsPath, tokenPath } from '../paths.ts';
import type { HookEvent } from '../providers/claude/hook-event.ts';
import { EndpointLimits, StatusLineLimits } from '../providers/claude/limits.ts';
import { ManagedSessions, type StartQuery } from '../providers/claude/managed.ts';
import { ProcessFiles } from '../providers/claude/process-files.ts';
import { hookSignal } from '../providers/claude/signals.ts';
import { TranscriptWatcher } from '../providers/claude/transcript-watcher.ts';
import { Store } from '../store/store.ts';
import { createApp } from './app.ts';
import { Changes } from './changes.ts';
import { WorkQueue } from './queue.ts';
import { loadToken } from './token.ts';

export const defaultPort = 4711;

/** How often the process table is read, for sessions' terminals. */
const tableEveryMs = 5000;

/** How often the issues and pull requests are looked at. */
const workEveryMs = 60_000;

/** How often the plan's limits are read. */
const limitsEveryMs = 10_000;

/** How often the branch of each running session's workspace is looked at. */
const refreshEveryMs = 30_000;

/** How often the running processes are looked at. */
const pollEveryMs = 1000;

const loopback = new Set(['127.0.0.1', '::1']);

export interface DaemonOptions {
  home: string;
  /** 0 picks a free port. */
  port?: number;
  host?: string;
  /** The Claude config directory whose sessions to follow; none when left out. */
  claudeDir?: string;
  /** Where issues and pull requests are asked for; nowhere when left out. */
  trackers?: readonly TrackerProvider[];
  log?: (message: string) => void;
  /** In tests: stands in for the processing of a hook event. */
  process?: (event: HookEvent) => void;
  /** In tests: stands in for the Agent SDK. */
  startQuery?: StartQuery;
  /** In tests: stands in for running commands. */
  run?: Run;
  /** In tests: stands in for the check that a process exists. */
  processExists?: (pid: number) => boolean;
}

export interface Daemon {
  url: string;
  token: string;
  hookToken: string;
  store: Store;
  /** Resolves once the events received so far are processed. */
  settled(): Promise<void>;
  stop(): Promise<void>;
}

/** Where a running daemon listens, as it wrote it on start. */
export interface Endpoint {
  url: string;
  pid: number;
}

export function readEndpoint(home: string): Endpoint | null {
  try {
    return JSON.parse(readFileSync(endpointPath(home), 'utf8')) as Endpoint;
  } catch {
    return null;
  }
}

export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const { home, port = defaultPort, host = '127.0.0.1', log = () => {} } = options;
  if (!loopback.has(host)) throw new Error(`The daemon listens on loopback only, not on ${host}.`);

  const token = loadToken(tokenPath(home));
  const hookToken = loadToken(hookTokenPath(home));
  const changes = new Changes();
  const store = new Store(databasePath(home), (topic) => changes.touch(topic));
  const queue = new WorkQueue((error) => log(`event not processed: ${error}`));
  const correlator = new Correlator(store, options.processExists);
  const workspaces = new WorkspaceTracker(store, log);
  correlator.onSession = (session) => workspaces.note(session);
  const takeHook = (event: HookEvent, halted: boolean) =>
    store.transaction(() => {
      const signal = hookSignal(event);
      correlator.signal(signal);
      // Claude Code sends no event when a hook's reply ends the turn.
      if (halted) correlator.signal({ ...signal, kind: 'finished' });
      const { sessionId, at, name, detail, findings } = event;
      for (const finding of findings) store.addFinding(sessionId, finding);
      store.addEvent({ sessionId, at, name, detail });
    });
  const takeUsage = (samples: UsageSample[]) =>
    store.transaction(() => {
      for (const sample of samples) {
        // Telemetry can be the first to tell of a session.
        correlator.signal({ kind: 'note', provider: 'claude', sessionId: sample.sessionId, at: sample.at });
        store.recordUsage(sample);
      }
    });
  const limits = new Limits(
    store,
    'claude',
    options.claudeDir
      ? [
          new StatusLineLimits([rateLimitsPath(home), join(options.claudeDir, 'plan-usage.json')]),
          new EndpointLimits({
            claudeDir: options.claudeDir,
            enabled: () => readConfig(home)['limits.claude-endpoint'],
          }),
        ]
      : [],
  );
  const { claudeDir } = options;
  const processes = claudeDir
    ? new ProcessFiles(join(claudeDir, 'sessions'), correlator, options.processExists)
    : null;
  const managed = new ManagedSessions({
    correlator,
    log,
    claudeDir,
    ...(options.startQuery && { start: options.startQuery }),
  });
  correlator.isRunning = managed.has;
  const replies = new HookReplies(store);
  const live = (id: string) => processes?.live(id) ?? null;
  const commands = options.run ?? run;
  const dispatcher = new Dispatcher({
    store,
    live,
    managed: managed.has,
    drivers: {
      sdk: managed,
      hook: replies,
      tmux: new KeyDriver(new Tmux(commands), live),
      iterm2: new KeyDriver(new ITerm2(commands), live),
      signal: new StopDriver({ run: commands }),
    },
  });
  const parking = new Parking({ store, dispatcher, run: commands });
  const onHook = options.process ?? takeHook;
  const app = createApp({
    token,
    hookToken,
    store,
    limits,
    dispatcher,
    parking,
    managed,
    changes,
    queue,
    onHook,
    reply: (event) => {
      try {
        return replies.reply(event, Date.now());
      } catch (error) {
        log(`no reply to a hook: ${error}`); // the session goes on as if nothing had been asked
        return { body: {}, halted: false };
      }
    },
    onUsage: takeUsage,
  });

  const server = serve({ fetch: app.fetch, port, hostname: host });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
  } catch (error) {
    store.close();
    throw error;
  }

  const address = server.address() as AddressInfo;
  const url = `http://${host.includes(':') ? `[${host}]` : host}:${address.port}`;
  const endpoint: Endpoint = { url, pid: globalThis.process.pid };
  writeFileSync(endpointPath(home), `${JSON.stringify(endpoint)}\n`, { mode: 0o600 });
  log(`listening on ${url}`);

  const transcripts = claudeDir
    ? new TranscriptWatcher({ store, correlator, log, root: join(claudeDir, 'projects') })
    : null;
  const table = new ProcessTable(store, commands);
  let tabled: Promise<void> = table.poll();
  const tabler = setInterval(() => {
    tabled = tabled.then(() => table.poll()).catch((error) => log(`process table not read: ${error}`));
  }, tableEveryMs);
  const poll = () => {
    processes?.poll();
    correlator.sweep(Date.now());
    replies.sweep(Date.now());
    store.forgetResumed();
  };
  queue.add(poll);
  const poller = setInterval(() => queue.add(poll), pollEveryMs);
  transcripts?.start();
  void workspaces.placeAll();
  let limitsPolled = limits.poll(Date.now());
  const limitsPoller = setInterval(() => {
    limitsPolled = limits.poll(Date.now());
  }, limitsEveryMs);
  const work = new WorkPoller(store, options.trackers ?? []);
  let workPolled: Promise<void> | null = null;
  const pollWork = () => {
    workPolled ??= work
      .poll(Date.now())
      .catch((error) => log(`work items not read: ${error}`))
      .finally(() => {
        workPolled = null;
      });
  };
  pollWork();
  // A repository just filed is asked for at once.
  let filed = store.filedRepos().join('\n');
  const unsubscribe = changes.subscribe(() => {
    const now = store.filedRepos().join('\n');
    if (now !== filed) pollWork();
    filed = now;
  });
  const workPoller = setInterval(pollWork, workEveryMs);
  const refresher = setInterval(() => void workspaces.refresh(), refreshEveryMs);

  return {
    url,
    token,
    hookToken,
    store,
    async settled() {
      await queue.drained();
      await workspaces.settle();
    },
    async stop() {
      clearInterval(poller);
      clearInterval(tabler);
      await tabled;
      clearInterval(refresher);
      clearInterval(limitsPoller);
      clearInterval(workPoller);
      unsubscribe();
      await limitsPolled;
      await workPolled;
      await transcripts?.stop();
      await new Promise((resolve) => {
        server.close(resolve);
        if ('closeAllConnections' in server) server.closeAllConnections();
      });
      await queue.drained();
      replies.close(Date.now());
      await managed.stop();
      await dispatcher.settled();
      await workspaces.stop();
      if (readEndpoint(home)?.url === url) rmSync(endpointPath(home), { force: true });
      store.close();
    },
  };
}
