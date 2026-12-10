import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { readConfig } from '../config.ts';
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
import {
  LaunchError,
  type ManagedDriver,
  type ProviderAdapter,
  type ProviderEvent,
  type Replies,
} from '../core/provider.ts';
import { type TrackerProvider, WorkPoller } from '../core/work.ts';
import { WorkspaceTracker } from '../core/workspaces.ts';
import type { AccountSource, Session, UsageSample } from '../model.ts';
import { databasePath, endpointPath, hookTokenPath, remoteTokenPath, tokenPath } from '../paths.ts';
import { allProviders } from '../providers/index.ts';
import { Store } from '../store/store.ts';
import { Access, RemoteAccess } from './access.ts';
import { Accounts } from './accounts.ts';
import { type AppOptions, createApp } from './app.ts';
import { Changes } from './changes.ts';
import { type Notice, Notifier } from './notifier.ts';
import { WorkQueue } from './queue.ts';
import { RemoteListener, type Tailnet } from './remote.ts';
import type { Launcher } from './routes/managed.ts';
import { findTailnetAddress, inTailnet } from './tailnet.ts';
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

/** How often it is looked whether other machines are to be served, and at which address. */
const remoteEveryMs = 2000;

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
  /** Added, under the name of its provider, where the provider has no account yet. */
  accounts?: readonly AccountSource[];
  /** Where issues and pull requests are asked for; nowhere when left out. */
  trackers?: readonly TrackerProvider[];
  /** Shows a notice to the user; nothing is shown when left out. */
  notify?: (notice: Notice) => void;
  log?: (message: string) => void;
  /** In tests: stands in for the processing of a hook event. */
  process?: (event: ProviderEvent) => void;
  /** In tests: stands in for Tailscale. */
  tailnet?: Tailnet;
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
      const account = accounts.holding(signal.provider, signal.transcriptPath);
      correlator.signal({ ...signal, account });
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
  // The usual accounts are added once; after that the user says which there are.
  for (const source of options.accounts ?? []) {
    if (store.accounts().some(({ provider }) => provider === source.provider)) continue;
    store.addAccount({ ...source, name: source.provider, plan: null, createdAt: Date.now() });
  }
  const accounts = new Accounts({
    store,
    correlator,
    providers,
    context: { home, log, exists: options.processExists },
  });

  const replies = new Map<string, Replies>();
  for (const provider of providers.values()) {
    const opened = provider.openReplies?.(store);
    if (opened) replies.set(provider.name, opened);
  }
  const managerOf = (sessionId: string): ManagedDriver | undefined =>
    accounts
      .all()
      .map(({ adapter }) => adapter.managed)
      .find((managed) => managed?.has(sessionId)) ?? undefined;
  const isManaged = (sessionId: string) => managerOf(sessionId) !== undefined;
  correlator.isRunning = isManaged;
  const live = (sessionId: string): LiveStatus | null => {
    const own = accounts.of(sessionId);
    for (const { adapter } of own ? [own] : accounts.all()) {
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
  const keyboards = { tmux: new Tmux(commands), iterm2: new ITerm2(commands) };
  const dispatcher = new Dispatcher({
    store,
    live,
    managed: isManaged,
    drivers: {
      sdk: through(({ id }) => managerOf(id)),
      hook: through(({ provider }) => replies.get(provider)),
      tmux: new KeyDriver(keyboards.tmux, live, screenOf),
      iterm2: new KeyDriver(keyboards.iterm2, live, screenOf),
      signal: new StopDriver({ run: commands, current: (id) => store.session(id) }),
    },
  });
  const resume = (sessionId: string) => accounts.of(sessionId)?.adapter.resume(sessionId) ?? null;
  const parking = new Parking({ store, dispatcher, run: commands, resume });
  const launcher: Launcher = {
    managerOf,
    async launch(request) {
      const able = accounts.all().filter(({ adapter }) => adapter.managed);
      const own = request.resume ? accounts.of(request.resume) : undefined;
      const wanted = own ?? able.find(({ account }) => account.id === request.account);
      const chosen = wanted ?? (able.length === 1 && request.account === undefined ? able[0] : undefined);
      if (!chosen?.adapter.managed) {
        const names = able.map(({ account }) => account.name).join(', ');
        throw new LaunchError(able.length > 1 ? `say on which account: ${names}` : 'no account can run it');
      }
      return chosen.adapter.managed.launch(request);
    },
  };
  const tailnet = options.tailnet ?? { find: findTailnetAddress, includes: inTailnet };
  const remote = new RemoteAccess(loadToken(remoteTokenPath(home)), Date.now, {
    enabled: () => readConfig(home)['remote.listen'],
    controls: () => readConfig(home)['remote.control'],
    knows: tailnet.includes,
  });
  const appOptions: Omit<AppOptions, 'access'> = {
    store,
    accounts,
    dispatcher,
    parking,
    keyboards,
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
  };
  const app = createApp({ ...appOptions, access: new Access(token, hookToken, Date.now, remote) });

  const notifier = new Notifier({
    store,
    config: () => readConfig(home),
    since: Date.now(),
    show: (notice) => {
      if (options.notify) options.notify(notice);
    },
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
  dispatcher.recover(); // only now is it sure that no other daemon holds what still waits

  const remoteListener = new RemoteListener({
    app: createApp({ ...appOptions, access: remote }),
    access: remote,
    port: port === 0 ? 0 : address.port,
    wanted: () => readConfig(home)['remote.listen'],
    tailnet,
    log,
  });
  let remoteChecked = remoteListener.check();
  const remoteChecker = setInterval(() => {
    remoteChecked = remoteChecked.then(() => remoteListener.check());
  }, remoteEveryMs);

  const table = new ProcessTable(store, commands);
  let tabled: Promise<void> = table.poll();
  const tabler = setInterval(() => {
    tabled = tabled.then(() => table.poll()).catch((error) => log(`process table not read: ${error}`));
  }, tableEveryMs);
  const poll = () => {
    for (const { adapter } of accounts.all()) adapter.poll();
    correlator.sweep(Date.now());
    for (const each of replies.values()) each.sweep(Date.now());
    store.forgetResumed();
    notifier.sessions(Date.now());
  };
  queue.add(poll);
  const poller = setInterval(() => queue.add(poll), pollEveryMs);
  accounts.start();
  void workspaces.placeAll();
  const pollLimits = async () => {
    await Promise.all(
      accounts
        .all()
        .map(({ limits, account }) =>
          limits.poll(Date.now()).catch((error) => log(`limits of ${account.name} not read: ${error}`)),
        ),
    );
    const now = Date.now();
    notifier.limits(
      accounts.all().map(({ limits }) => limits.status(now)),
      now,
    );
  };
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
      clearInterval(remoteChecker);
      await remoteChecked;
      await remoteListener.close();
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
      await accounts.stop();
      await dispatcher.settled();
      await workspaces.stop();
      if (readEndpoint(home)?.url === url) rmSync(endpointPath(home), { force: true });
      store.close();
    },
  };
}
