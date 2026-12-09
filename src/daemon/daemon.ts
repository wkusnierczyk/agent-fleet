import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { databasePath, endpointPath } from '../paths.ts';
import type { HookEvent } from '../providers/claude/hook-event.ts';
import { Store } from '../store/store.ts';
import { createApp } from './app.ts';
import { WorkQueue } from './queue.ts';
import { loadToken } from './token.ts';

export const defaultPort = 4711;

const loopback = new Set(['127.0.0.1', '::1']);

export interface DaemonOptions {
  home: string;
  /** 0 picks a free port. */
  port?: number;
  host?: string;
  log?: (message: string) => void;
  /** Processes a hook event, after the hook has its reply. */
  process?: (store: Store, event: HookEvent) => void;
}

export interface Daemon {
  url: string;
  token: string;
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
  const { home, port = defaultPort, host = '127.0.0.1', log = () => {}, process: work = () => {} } = options;
  if (!loopback.has(host)) throw new Error(`The daemon listens on loopback only, not on ${host}.`);

  const token = loadToken(home);
  const store = new Store(databasePath(home));
  const queue = new WorkQueue((error) => log(`event not processed: ${error}`));
  const app = createApp({ token, queue, onHook: (event) => work(store, event) });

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

  return {
    url,
    token,
    store,
    settled: () => queue.drained(),
    async stop() {
      await new Promise((resolve) => {
        server.close(resolve);
        if ('closeAllConnections' in server) server.closeAllConnections();
      });
      await queue.drained();
      if (readEndpoint(home)?.url === url) rmSync(endpointPath(home), { force: true });
      store.close();
    },
  };
}
