import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { Scope } from '../../model.ts';
import type { Store } from '../../store/store.ts';
import { refuse } from './body.ts';

const scopeQuery = z.union([
  z.strictObject({ session: z.string() }).transform(({ session }) => ({ sessionId: session })),
  z.strictObject({ project: z.coerce.number().int() }).transform(({ project }) => ({ projectId: project })),
]);

function scopeOf(c: Context): Scope {
  const result = scopeQuery.safeParse(c.req.query());
  if (!result.success) throw refuse(400, 'give either session=<id> or project=<id>');
  return result.data;
}

/** Sessions, and what is inside them. */
export function sessionRoutes(store: Store): Hono {
  const app = new Hono();
  app.get('/sessions', (c) => c.json(store.sessions({ ended: c.req.query('ended') === '1' })));
  app.get('/agents', (c) => c.json(store.agents(scopeOf(c))));
  app.get('/tasks', (c) => c.json(store.tasks(scopeOf(c))));
  app.get('/artifacts', (c) => c.json(store.artifacts(scopeOf(c))));
  return app;
}
