import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import type { ManagedDriver } from '../../core/provider.ts';
import { type LaunchRequest, launchModes } from '../../model.ts';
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
  account: z.int().optional(),
});

const answer = z.strictObject({
  question: z.string(),
  allow: z.boolean(),
  /** The chosen answer to each question, by its text. */
  answers: z.record(z.string(), z.string().max(4000)).optional(),
});

/** A launch that cannot be done as asked; the message is for the user. */
export class LaunchError extends Error {}

/** Finds who runs a session, and has new ones run. */
export interface Launcher {
  managerOf(sessionId: string): ManagedDriver | undefined;
  /** Resolves to the session's id. */
  launch(request: LaunchRequest): Promise<string>;
}

/** Starting sessions, and what those the console started ask and say. */
export function managedRoutes(store: Store, launcher: Launcher): Hono {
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
    try {
      return c.json({ sessionId: await launcher.launch(request) }, 201);
    } catch (error) {
      if (error instanceof LaunchError) throw refuse(400, error.message);
      throw error;
    }
  });

  app.get('/sessions/:session/managed', (c) => {
    const id = c.req.param('session');
    const status = launcher.managerOf(id)?.status(id);
    if (!status) throw refuse(404, 'the console does not run this session');
    return c.json(status);
  });

  app.post('/sessions/:session/answer', async (c) => {
    const { question, allow, answers } = await readBody(c, answer);
    const id = c.req.param('session');
    if (!launcher.managerOf(id)?.answer(id, question, allow, answers)) {
      throw refuse(409, 'the session does not ask this any more');
    }
    return c.body(null, 204);
  });

  return app;
}
