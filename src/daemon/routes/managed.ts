import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { launchModes } from '../../model.ts';
import type { ManagedSessions } from '../../providers/claude/managed.ts';
import type { Store } from '../../store/store.ts';
import { readBody, refuse } from './body.ts';

const launch = z.strictObject({
  cwd: z.string().refine(isAbsolute, 'has to be a whole path'),
  prompt: z.string().trim().min(1).max(100_000),
  model: z
    .string()
    .regex(/^[\w.:[\]/@-]+$/)
    .optional(),
  // There is no default: how much a session may do without asking is for the user to say.
  permissionMode: z.enum(launchModes),
  resume: z.uuid().optional(),
});

const answer = z.strictObject({
  question: z.string(),
  allow: z.boolean(),
  /** The chosen answer to each question, by its text. */
  answers: z.record(z.string(), z.string().max(4000)).optional(),
});

/** Starting sessions, and what those the console started ask and say. */
export function managedRoutes(store: Store, managed: ManagedSessions): Hono {
  const app = new Hono();

  app.post('/launch', async (c) => {
    const request = await readBody(c, launch);
    if (!statSync(request.cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw refuse(400, `${request.cwd} is not a directory on this machine`);
    }
    if (request.resume) {
      const known = store.session(request.resume);
      if (!known) throw refuse(404, 'no such session');
      if (known.state !== 'ended') throw refuse(409, 'the session is still running; stop it first');
    }
    return c.json({ sessionId: await managed.launch(request) }, 201);
  });

  app.get('/sessions/:session/managed', (c) => {
    const status = managed.status(c.req.param('session'));
    if (!status) throw refuse(404, 'the console does not run this session');
    return c.json(status);
  });

  app.post('/sessions/:session/answer', async (c) => {
    const { question, allow, answers } = await readBody(c, answer);
    if (!managed.answer(c.req.param('session'), question, allow, answers)) {
      throw refuse(409, 'the session does not ask this any more');
    }
    return c.body(null, 204);
  });

  return app;
}
