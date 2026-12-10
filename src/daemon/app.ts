import { fileURLToPath } from 'node:url';
import type { HttpBindings } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Dispatcher } from '../control/dispatcher.ts';
import type { Parking } from '../control/parking.ts';
import type { ProviderAdapter, ProviderEvent } from '../core/provider.ts';
import type { UsageSample } from '../model.ts';
import type { Store } from '../store/store.ts';
import { version } from '../version.ts';
import { Access } from './access.ts';
import type { Accounts } from './accounts.ts';
import type { Changes } from './changes.ts';
import type { WorkQueue } from './queue.ts';
import { accountRoutes } from './routes/accounts.ts';
import { controlRoutes, type Keyboards } from './routes/control.ts';
import { eventRoutes } from './routes/events.ts';
import { type Launcher, managedRoutes } from './routes/managed.ts';
import { projectRoutes } from './routes/projects.ts';
import { sessionRoutes } from './routes/sessions.ts';
import { usageRoutes } from './routes/usage.ts';

export interface AppOptions {
  token: string;
  /** Lets its holder send hook events and nothing else: the agents' own settings carry it. */
  hookToken: string;
  store: Store;
  accounts: Accounts;
  dispatcher: Dispatcher;
  parking: Parking;
  keyboards: Keyboards;
  launcher: Launcher;
  changes: Changes;
  /** Where the work goes that a request leaves for after its reply. */
  queue: WorkQueue;
  /** Processes a hook event, after the hook has its reply. */
  onHook: (event: ProviderEvent, halted: boolean) => void;
  /** What to say to the session in the reply to a hook event; it is worked out while the session waits. */
  reply: (provider: string, event: ProviderEvent) => { body: object; halted: boolean };
  onUsage: (samples: UsageSample[], provider: string) => void;
  providers: ReadonlyMap<string, ProviderAdapter>;
  now?: () => number;
}

/** The built pages, beside the built daemon; run from the sources, those of the last build. */
const pages = fileURLToPath(new URL('../../dist/web', import.meta.url));

/** The pages load nothing from elsewhere, run no script but their own, and show in no other page. */
const pageHeaders = {
  'content-security-policy':
    "default-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

/** A hook event carries whole tool results. */
const maxBody = 64 * 1024 * 1024;

/** The daemon's HTTP routes. `Access` says who may call which. */
export function createApp({
  token,
  hookToken,
  store,
  accounts,
  dispatcher,
  parking,
  keyboards,
  launcher,
  changes,
  queue,
  onHook,
  reply,
  onUsage,
  providers,
  now = Date.now,
}: AppOptions) {
  const app = new Hono<{ Bindings: HttpBindings }>();

  const access = new Access(token, hookToken, now);
  app.use(access.guard);
  app.route('/', access.routes());

  app.get('/api/health', (c) => c.json({ name: 'agent-fleet', version }));

  app.use(async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(pageHeaders)) c.res.headers.set(name, value);
  });

  app.route('/api', eventRoutes(changes));
  app.route('/api', projectRoutes(store, now));

  app.route('/api', sessionRoutes(store));
  app.route('/api', controlRoutes(store, dispatcher, parking, keyboards));
  app.route('/api', managedRoutes(store, launcher));
  app.route('/api', usageRoutes(store, now));

  app.route('/api', accountRoutes(accounts, providers, now));

  app.post('/hooks/:provider', bodyLimit({ maxSize: maxBody }), async (c) => {
    const provider = providers.get(c.req.param('provider'));
    if (!provider?.readHook) return c.json({ error: 'no such provider' }, 404);
    let input: unknown;
    try {
      input = await c.req.json();
    } catch {
      return c.json({ error: 'not JSON' }, 400);
    }
    const event = provider.readHook(input, now(), Number(c.req.header('x-fleet-pid')));
    if (!event) return c.json({ error: 'not a hook event' }, 400);
    c.env.outgoing.once('close', queue.hold());
    const { body, halted } = reply(provider.name, event);
    queue.add(() => onHook(event, halted));
    return c.json(body);
  });

  // Telemetry, as OTLP over HTTP in JSON. An empty object says that everything was taken.
  app.post('/otlp/v1/logs', bodyLimit({ maxSize: maxBody }), async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    for (const provider of providers.values()) {
      const samples = provider.readTelemetry?.(body) ?? [];
      if (samples.length > 0) queue.add(() => onUsage(samples, provider.name));
    }
    return c.json({});
  });

  app.use(serveStatic({ root: pages }));

  return app;
}
