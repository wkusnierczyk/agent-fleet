import { Hono } from 'hono';
import { z } from 'zod';
import { board } from '../../core/board.ts';
import { projectWork } from '../../core/work.ts';
import { settableStatuses } from '../../model.ts';
import type { ProjectChange, Store } from '../../store/store.ts';
import { idOf, readBody, refuse } from './body.ts';

const name = z.string().trim().min(1).max(100);
const key = z.string().min(1).max(1000);
const fields = {
  name: name.optional(),
  status: z.enum(settableStatuses).optional(),
  notes: z.string().max(10_000).optional(),
  issueLabel: z.string().trim().min(1).max(200).nullable().optional(),
  issueMilestone: z.string().trim().min(1).max(200).nullable().optional(),
};
const newProject = z.strictObject({ ...fields, name, repos: z.array(key).optional() });
const projectChange = z.strictObject(fields);
const filing = z.strictObject({ key, projectId: z.int().nullable() });

/** Projects, what belongs to them, and the inbox of what belongs to none. */
export function projectRoutes(store: Store, now: () => number): Hono {
  const app = new Hono();

  const existing = (id: number) => {
    const project = store.project(id);
    if (!project) throw refuse(404, 'no such project');
    return project;
  };
  const unused = (wanted: string | undefined, id?: number) => {
    const same = store.projects().find((p) => p.name.toLowerCase() === wanted?.toLowerCase());
    if (same && same.id !== id) throw refuse(409, `there is a project named ${same.name} already`);
  };

  app.get('/board', (c) => c.json(board(store, now())));

  app.get('/projects', (c) => c.json(store.projects()));

  app.post('/projects', async (c) => {
    const { repos = [], name, status = 'pending', notes = '', ...filter } = await readBody(c, newProject);
    unused(name);
    const id = store.transaction(() => {
      const id = store.addProject({ name, status, notes, createdAt: now() });
      store.updateProject(id, filter as ProjectChange);
      for (const repo of repos) store.fileRepo(repo, id);
      return id;
    });
    return c.json(store.project(id), 201);
  });

  app.patch('/projects/:id', async (c) => {
    const { id } = existing(idOf(c));
    const change = await readBody(c, projectChange);
    unused(change.name, id);
    store.updateProject(id, change as ProjectChange);
    return c.json(store.project(id));
  });

  app.delete('/projects/:id', (c) => {
    store.removeProject(existing(idOf(c)).id);
    return c.body(null, 204);
  });

  app.get('/projects/:id/work', (c) => c.json(projectWork(store, existing(idOf(c)))));

  app.get('/workspaces', (c) => c.json(store.workspaces()));

  app.get('/inbox', (c) => c.json(store.inbox()));

  // Filing a repository is a rule: its later workspaces and sessions follow it.
  app.put('/filing', async (c) => {
    const { key, projectId } = await readBody(c, filing);
    if (projectId !== null) existing(projectId);
    store.fileRepo(key, projectId);
    return c.body(null, 204);
  });

  return app;
}
