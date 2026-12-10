import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { topics } from '../../model.ts';
import type { Changes } from '../changes.ts';

/** How often a quiet stream says it is alive; a client that hears nothing for longer is cut off. */
export const heartbeatMs = 10_000;

/**
 * `GET /events`: server-sent events naming the kinds of record that changed. A client asks for those
 * again through the other routes. The first event names every kind, so a client that reconnects
 * catches up on what it missed.
 */
export function eventRoutes(changes: Changes): Hono {
  const app = new Hono();
  app.get('/events', (c) =>
    streamSSE(c, async (stream) => {
      const send = (event: string, data: unknown) => stream.writeSSE({ event, data: JSON.stringify(data) });
      const unsubscribe = changes.subscribe((changed) => void send('change', changed));
      stream.onAbort(unsubscribe);
      await send('change', topics);
      while (!stream.aborted) {
        await stream.sleep(heartbeatMs);
        await send('alive', null);
      }
    }),
  );
  return app;
}
