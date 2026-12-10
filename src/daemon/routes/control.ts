import { Hono } from 'hono';
import { z } from 'zod';
import type { Dispatcher } from '../../control/dispatcher.ts';
import { operations } from '../../model.ts';
import type { Store } from '../../store/store.ts';
import { readBody, refuse } from './body.ts';

const request = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('interrupt') }),
  // Whoever asks says that the user was asked.
  z.strictObject({
    operation: z.literal('stop'),
    confirmed: z.literal(true, 'stopping a session needs a confirmation'),
  }),
  z.strictObject({ operation: z.literal('message'), text: z.string().trim().min(1).max(8000) }),
]);

/** What can be done to a session, doing it, and the log of what was done. */
export function controlRoutes(store: Store, dispatcher: Dispatcher): Hono {
  const app = new Hono();

  app.get('/sessions/:session/control', (c) => {
    const id = c.req.param('session');
    const plans = operations.map((operation) => [operation, dispatcher.plan(operation, id)]);
    if (plans.some(([, plan]) => plan === undefined)) throw refuse(404, 'no such session');
    return c.json(Object.fromEntries(plans));
  });

  app.post('/sessions/:session/control', async (c) => {
    const body = await readBody(c, request);
    const text = body.operation === 'message' ? body.text : '';
    const action = await dispatcher.send(body.operation, c.req.param('session'), text);
    if (!action) throw refuse(404, 'no such session');
    return c.json(action);
  });

  app.get('/actions', (c) => {
    const { session, project } = c.req.query();
    if (session !== undefined) return c.json(store.actions({ sessionId: session }));
    if (project !== undefined) return c.json(store.actions({ projectId: Number(project) }));
    return c.json(store.actions());
  });

  return app;
}
