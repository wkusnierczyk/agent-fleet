import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Dispatcher, type Driver } from '../control/dispatcher.ts';
import { ITerm2 } from '../control/iterm2.ts';
import { KeyDriver } from '../control/keys.ts';
import { Parking } from '../control/parking.ts';
import type { LiveStatus } from '../control/plan.ts';
import { ProcessTable } from '../control/process-table.ts';
import { type Run, run } from '../control/run.ts';
import { StopDriver } from '../control/stop.ts';
import { Tmux } from '../control/tmux.ts';
import { Correlator } from '../core/correlator.ts';
import { Limits } from '../core/limits.ts';
import type { ManagedDriver, ProviderAdapter, ProviderEvent, Replies } from '../core/provider.ts';
import { type TrackerProvider, WorkPoller } from '../core/work.ts';
import { WorkspaceTracker } from '../core/workspaces.ts';
import type { AccountSource, Session, UsageSample } from '../model.ts';
import { databasePath, endpointPath, hookTokenPath, tokenPath } from '../paths.ts';
import { allProviders } from '../providers/index.ts';
import { Store } from '../store/store.ts';
import { createApp } from './app.ts';
import { Changes } from './changes.ts';
import { WorkQueue } from './queue.ts';
import type { Launcher } from './routes/managed.ts';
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
  /** The agent programs the daemon knows; all there are when left out. */
  providers?: readonly ProviderAdapter[];
  /** The accounts whose sessions to follow; none when left out. */
  accounts?: readonly AccountSource[];
  /** Where issues and pull requests are asked for; nowhere when left out. */
  trackers?: readonly TrackerProvider[];
  log?: (message: string) => void;
  /** In tests: stands in for the processing of a hook event. */
  process?: (event: ProviderEvent) => void;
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
  const takeHook = (event: ProviderEvent, halted: boolean) =>
    store.transaction(() => {
      const { sessionId, at, name, detail, findings, signal } = event;
      correlator.signal(signal);
      // No event tells when a hook's reply ends the turn.
      if (halted) correlator.signal({ ...signal, kind: 'finished' });
      for (const finding of findings) store.addFinding(sessionId, finding);
      store.addEvent({ sessionId, at, name, detail });
    });
  const takeUsage = (samples: UsageSample[], provider: string) =>
    store.transaction(() => {
      for (const sample of samples) {
        // Telemetry can be the first to tell of a session.
        correlator.signal({ kind: 'note', provider, sessionId: sample.sessionId, at: sample.at });
        store.recordUsage(sample);
      }
    });
  const providers = new Map(
    (options.providers ?? allProviders()).map((provider) => [provider.name, provider]),
  );
  const context = { store, correlator, home, log, exists: options.processExists };
  const accounts = (options.accounts ?? []).flatMap((source) => {
    const adapter = providers.get(source.provider)?.open(source, context);
    if (!adapter) log(`no such provider: ${source.provider}`);
    return adapter ? [{ source, adapter }] : [];
  });
  const limits = accounts.map(({ source, adapter }) => new Limits(store, source.provider, adapter.limits));

  const replies = new Map<string, Replies>();
  for (const provider of providers.values()) {
    const opened = provider.openReplies?.(store);
    if (opened) replies.set(provider.name, opened);
  }
  const managerOf = (sessionId: string): ManagedDriver | undefined =>
    accounts.map(({ adapter }) => adapter.managed).find((managed) => managed?.has(sessionId)) ?? undefined;
  const isManaged = (sessionId: string) => managerOf(sessionId) !== undefined;
  correlator.isRunning = isManaged;
  const live = (sessionId: string): LiveStatus | null => {
    for (const { adapter } of accounts) {
      const status = adapter.live(sessionId);
      if (status) return status;
    }
    return null;
  };

  const commands = options.run ?? run;
  const screenOf = (session: Session) => providers.get(session.provider)?.screen;
  /** Hands an operation on to the driver that has the session. */
  const through = (find: (session: Session) => Driver | undefined): Driver => ({
    send: async (operation, session, ...rest) =>
      (await find(session)?.send(operation, session, ...rest)) ?? { outcome: 'failed' },
  });
  const dispatcher = new Dispatcher({
    store,
    live,
    managed: isManaged,
    drivers: {
      sdk: through(({ id }) => managerOf(id)),
      hook: through(({ provider }) => replies.get(provider)),
      tmux: new KeyDriver(new Tmux(commands), live, screenOf),
      iterm2: new KeyDriver(new ITerm2(commands), live, screenOf),
      signal: new StopDriver({ run: commands }),
    },
  });
  const accountOf = (sessionId: string) => {
    const provider = store.session(sessionId)?.provider;
    return accounts.find(({ source }) => source.provider === provider)?.adapter;
  };
  const resume = (sessionId: string) => accountOf(sessionId)?.resume(sessionId) ?? null;
  const parking = new Parking({ store, dispatcher, run: commands, resume });
  const launcher: Launcher = {
    managerOf,
    async launch(request) {
      const account = request.resume
        ? accountOf(request.resume)
        : accounts.find(({ adapter }) => adapter.managed)?.adapter;
      if (!account?.managed) throw new Error('there is no account to run it with');
      return account.managed.launch(request);
    },
  };
  const app = createApp({
    token,
    hookToken,
    store,
    limits,
    dispatcher,
    parking,
    launcher,
    changes,
    queue,
    providers,
    onHook: options.process ?? takeHook,
    reply: (provider, event) => {
      try {
        return replies.get(provider)?.reply(event, Date.now()) ?? { body: {}, halted: false };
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

  const table = new ProcessTable(store, commands);
  let tabled: Promise<void> = table.poll();
  const tabler = setInterval(() => {
    tabled = tabled.then(() => table.poll()).catch((error) => log(`process table not read: ${error}`));
  }, tableEveryMs);
  const poll = () => {
    for (const { adapter } of accounts) adapter.poll();
    correlator.sweep(Date.now());
    for (const each of replies.values()) each.sweep(Date.now());
    store.forgetResumed();
  };
  queue.add(poll);
  const poller = setInterval(() => queue.add(poll), pollEveryMs);
  for (const { adapter } of accounts) adapter.start();
  void workspaces.placeAll();
  const pollLimits = () => Promise.all(limits.map((each) => each.poll(Date.now())));
  let limitsPolled = pollLimits();
  const limitsPoller = setInterval(() => {
    limitsPolled = pollLimits();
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
      await new Promise((resolve) => {
        server.close(resolve);
        if ('closeAllConnections' in server) server.closeAllConnections();
      });
      await queue.drained();
      for (const each of replies.values()) each.close(Date.now());
      await Promise.all(accounts.map(({ adapter }) => adapter.stop()));
      await dispatcher.settled();
      await workspaces.stop();
      if (readEndpoint(home)?.url === url) rmSync(endpointPath(home), { force: true });
      store.close();
    },
  };
}
