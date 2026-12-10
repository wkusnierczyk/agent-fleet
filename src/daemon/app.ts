import type { HttpBindings } from '@hono/node-server';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { type HookEvent, readHookEvent } from '../providers/claude/hook-event.ts';
import type { Store } from '../store/store.ts';
import { version } from '../version.ts';
import type { WorkQueue } from './queue.ts';
import { projectRoutes } from './routes/projects.ts';
import { authorised } from './token.ts';

export interface AppOptions {
  token: string;
  /** Lets its holder send hook events and nothing else: the agents' own settings carry it. */
  hookToken: string;
  store: Store;
  /** Where the work goes that a request leaves for after its reply. */
  queue: WorkQueue;
  /** Processes a hook event, after the hook has its reply. */
  onHook: (event: HookEvent) => void;
  now?: () => number;
}

/** The names a request may call the daemon by. Any other `Host` is a web page pointing its own name at loopback. */
const hostNames = new Set(['127.0.0.1', 'localhost']);

/** The daemon's HTTP routes. Every one of them needs the token. */
export function createApp({ token, hookToken, store, queue, onHook, now = Date.now }: AppOptions) {
  const app = new Hono<{ Bindings: HttpBindings }>();

  app.use(async (c, next) => {
    if (!hostNames.has(new URL(c.req.url).hostname)) return c.json({ error: 'unknown host' }, 403);
    const wanted = c.req.path.startsWith('/hooks/') ? hookToken : token;
    if (!authorised(c.req.header('authorization'), wanted)) return c.json({ error: 'unauthorised' }, 401);
    return next();
  });

  app.get('/api/health', (c) => c.json({ name: 'agent-fleet', version }));

  app.get('/api/sessions', (c) => c.json(store.sessions({ ended: c.req.query('ended') === '1' })));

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
