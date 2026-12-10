import { Hono } from 'hono';
import { z } from 'zod';
import { burnRate, dayStart } from '../../core/usage.ts';
import { usageGroups } from '../../model.ts';
import type { Store } from '../../store/store.ts';
import { refuse } from './body.ts';

const query = z.strictObject({
  by: z.enum(usageGroups).default('project'),
  /** Local calendar days, today included; `0` is everything there is. */
  days: z.coerce.number().int().min(0).max(3660).default(1),
  session: z.string().optional(),
  project: z.coerce.number().int().optional(),
});

/** Token use and its cost at the API's prices, summed. */
export function usageRoutes(store: Store, now: () => number): Hono {
  const app = new Hono();

  app.get('/usage', (c) => {
    const result = query.safeParse(c.req.query());
    if (!result.success) throw refuse(400, z.prettifyError(result.error));
    const { by, days, session, project } = result.data;
    return c.json(
      store.usage(by, {
        from: days === 0 ? 0 : dayStart(now(), days - 1),
        ...(session !== undefined && { sessionId: session }),
        ...(project !== undefined && { projectId: project }),
      }),
    );
  });

  app.get('/burn', (c) => c.json(burnRate(store, now())));

  return app;
}
