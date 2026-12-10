import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { Dispatcher } from '../../control/dispatcher.ts';
import { type Keyboard, KeysError } from '../../control/keys.ts';
import type { Parking } from '../../control/parking.ts';
import { operations, type Surface } from '../../model.ts';
import type { Store } from '../../store/store.ts';
import { idOf, readBody, refuse } from './body.ts';

/** How to reach the terminals of each kind; none for a kind that cannot be reached. */
export type Keyboards = Partial<Record<Surface, Keyboard>>;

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
export function controlRoutes(
  store: Store,
  dispatcher: Dispatcher,
  parking: Parking,
  keyboards: Keyboards,
): Hono {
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

  app.post('/sessions/:session/reveal', async (c) => {
    const session = store.session(c.req.param('session'));
    if (!session) throw refuse(404, 'no such session');
    const keyboard = session.surface === null ? undefined : keyboards[session.surface];
    if (!keyboard || session.state === 'ended')
      throw refuse(409, 'its terminal cannot be brought up from here');
    try {
      await keyboard.reveal(session);
    } catch (error) {
      if (error instanceof KeysError) throw refuse(409, error.message);
      throw error;
    }
    return c.body(null, 204);
  });

  const project = (c: Context) => {
    const found = store.project(idOf(c));
    if (!found) throw refuse(404, 'no such project');
    return found.id;
  };

  app.post('/projects/:id/park', async (c) => {
    const id = project(c);
    await readBody(
      c,
      z.strictObject({ confirmed: z.literal(true, 'parking a project needs a confirmation') }),
    );
    return c.json(await parking.park(id));
  });

  app.get('/projects/:id/parked', (c) => c.json(store.parkedSessions(project(c))));

  app.post('/projects/:id/resume', async (c) => c.json(await parking.resume(project(c))));

  app.get('/actions', (c) => {
    const { session, project } = c.req.query();
    if (session !== undefined) return c.json(store.actions({ sessionId: session }));
    if (project !== undefined) return c.json(store.actions({ projectId: Number(project) }));
    return c.json(store.actions());
  });

  return app;
}
