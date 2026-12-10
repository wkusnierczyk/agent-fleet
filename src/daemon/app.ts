import type { HttpBindings } from '@hono/node-server';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { type HookEvent, readHookEvent } from '../providers/claude/hook-event.ts';
import type { Store } from '../store/store.ts';
import { version } from '../version.ts';
import { Access } from './access.ts';
import type { Changes } from './changes.ts';
import type { WorkQueue } from './queue.ts';
import { eventRoutes } from './routes/events.ts';
import { projectRoutes } from './routes/projects.ts';

export interface AppOptions {
  token: string;
  /** Lets its holder send hook events and nothing else: the agents' own settings carry it. */
  hookToken: string;
  store: Store;
  changes: Changes;
  /** Where the work goes that a request leaves for after its reply. */
  queue: WorkQueue;
  /** Processes a hook event, after the hook has its reply. */
  onHook: (event: HookEvent) => void;
  now?: () => number;
}

/** The daemon's HTTP routes. `Access` says who may call which. */
export function createApp({ token, hookToken, store, changes, queue, onHook, now = Date.now }: AppOptions) {
  const app = new Hono<{ Bindings: HttpBindings }>();

  const access = new Access(token, hookToken, now);
  app.use(access.guard);
  app.route('/', access.routes());

  app.get('/api/health', (c) => c.json({ name: 'agent-fleet', version }));

  app.get('/api/sessions', (c) => c.json(store.sessions({ ended: c.req.query('ended') === '1' })));

  app.route('/api', eventRoutes(changes));
  app.route('/api', projectRoutes(store, now));

  // An empty object is a hook reply that changes nothing.
  app.post('/hooks/claude', bodyLimit({ maxSize: 64 * 1024 * 1024 }), async (c) => {
    let input: unknown;
    try {
      input = await c.req.json();
    } catch {
      return c.json({ error: 'not JSON' }, 400);
    }
    const event = readHookEvent(input, now(), Number(c.req.header('x-fleet-pid')));
    if (!event) return c.json({ error: 'not a hook event' }, 400);
    c.env.outgoing.once('close', queue.hold());
    queue.add(() => onHook(event));
    return c.json({});
  });

  return app;
}
