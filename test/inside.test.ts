import { describe, expect, test } from 'vitest';
import type { Agent, Finding, Task } from '../src/model.ts';
import { readTranscriptLine } from '../src/providers/claude/transcript.ts';
import { Store } from '../src/store/store.ts';
import { call, hook, post, testDaemon } from './support/daemon.ts';
import { session } from './support/sessions.ts';
import { assistant, toolResult, toolUse } from './support/transcript.ts';

const t = (second: number) => `2026-12-01T10:00:${String(second).padStart(2, '0')}.000Z`;
const s1 = { sessionId: 's1' };

/** A store that was told what these transcript lines say, the last ones first when `reversed`. */
function fromTranscript(records: object[], reversed = false): Store {
  const store = new Store(':memory:');
  store.insertSession(session());
  const entries = records.map((record) =>
    readTranscriptLine(JSON.stringify(record), { ...s1, agentId: null }),
  );
  expect(JSON.stringify(entries)).not.toContain('SECRET');
  for (const entry of reversed ? entries.reverse() : entries) {
    for (const finding of entry?.findings ?? []) store.addFinding('s1', finding);
  }
  return store;
}

const brief = (agents: Agent[]) => agents.map(({ id, kind, state }) => [id, kind, state]);
const briefTasks = (tasks: Task[]) => tasks.map(({ id, title, state }) => [id, title, state]);

describe('the agents and tasks of a session are the same', () => {
  const agents = [
    ['a1', 'Explore', 'ended'],
    ['a2', 'general-purpose', 'working'],
  ];
  const tasks = [
    ['1', 'Write it', 'done'],
    ['2', 'Test it', 'open'],
  ];

  test('from its hooks', async () => {
    const daemon = await testDaemon();
    const send = (name: string, over: object) =>
      post(daemon, '/hooks/claude', hook(name, { cwd: null, ...over }));
    const a1 = { agent_id: 'a1', agent_type: 'Explore' };
    await send('TaskCreated', { task_id: '1', task_subject: 'Write it', task_description: 'SECRET' });
    await send('TaskCreated', { task_id: '2', task_subject: 'Test it' });
    await send('SubagentStart', a1);
    await send('PreToolUse', { ...a1, tool_name: 'Read', tool_input: { file_path: 'SECRET' } });
    await send('SubagentStart', { agent_id: 'a2', agent_type: 'general-purpose' });
    await send('SubagentStop', { ...a1, last_assistant_message: 'SECRET' });
    await send('TaskCompleted', { task_id: '1', task_subject: 'Write it' });
    await daemon.settled();
    const list = async (what: string, scope: string) =>
      (await call(daemon, 'GET', `/api/${what}?${scope}`)).json() as Promise<never>;
    expect(brief(await list('agents', 'session=s1'))).toEqual(agents);
    expect(briefTasks(await list('tasks', 'session=s1'))).toEqual(tasks);
    expect(await list('agents', 'session=other')).toEqual([]);
    expect((await call(daemon, 'GET', '/api/agents')).status).toBe(400);
  });

  test.each([false, true])('from its transcript (read backwards: %s)', (reversed) => {
    const create = (second: number, id: string, subject: string) => [
      toolUse(t(second), 'TaskCreate', { subject, description: 'SECRET' }),
      toolResult(t(second), { toolUseResult: { task: { id, subject } } }),
    ];
    const launched = { status: 'async_launched', agentId: 'a2', prompt: 'SECRET' };
    const completed = { status: 'completed', agentId: 'a1', agentType: 'Explore', content: 'SECRET' };
    const store = fromTranscript(
      [
        ...create(1, '1', 'Write it'),
        ...create(2, '2', 'Test it'),
        ...create(3, '3', 'Drop it'),
        toolUse(t(4), 'TaskUpdate', { taskId: '1', status: 'in_progress' }),
        toolUse(t(5), 'Read', { file_path: 'SECRET' }, { agentId: 'a1', attributionAgent: 'Explore' }),
        assistant(t(6), { stop: 'end_turn' }, { agentId: 'a1', attributionAgent: 'Explore' }),
        toolResult(t(7), { toolUseResult: completed }),
        toolResult(t(8), { toolUseResult: launched }),
        toolUse(t(9), 'Read', {}, { agentId: 'a2', attributionAgent: 'general-purpose' }),
        toolUse(t(10), 'TaskUpdate', { taskId: '1', status: 'completed' }),
        toolUse(t(11), 'TaskUpdate', { taskId: '3', status: 'deleted' }),
      ],
      reversed,
    );
    expect(brief(store.agents(s1))).toEqual(agents);
    expect(briefTasks(store.tasks(s1))).toEqual(tasks);
  });
});

test('a teammate rests, and an agent sent back to work is at work', () => {
  const store = new Store(':memory:');
  store.insertSession(session());
  const agent = (at: number, state: Agent['state']): Finding => ({
    type: 'agent',
    at,
    id: 'a',
    kind: null,
    state,
  });
  const state = () => store.agents(s1)[0]?.state;
  for (const [at, next] of [
    [1, 'working'],
    [2, 'idle'],
    [3, 'working'],
    [4, 'ended'],
    [5, 'working'],
  ] as const) {
    store.addFinding('s1', agent(at, next));
    expect(state()).toBe(next);
  }
  // Whatever it was doing, it ended with its session.
  store.updateSession({ id: 's1', state: 'ended' });
  expect(state()).toBe('ended');
});

test('a project has the agents and tasks of all its sessions', () => {
  const store = new Store(':memory:');
  const projectId = store.addProject({ name: 'App', status: 'pending', notes: '', createdAt: 0 });
  store.fileRepo('/a', projectId);
  for (const [id, path] of [
    ['s1', '/a'],
    ['s2', '/a/b'],
    ['s3', '/c'],
  ] as const) {
    store.saveWorkspace({
      path,
      key: path,
      git: false,
      root: path,
      remote: null,
      branch: null,
      worktree: false,
    });
    store.insertSession(session({ id }));
    store.setSessionWorkspace(id, path);
    store.addFinding(id, { type: 'task', at: 1, id: '1', title: `of ${id}`, state: null });
    store.addFinding(id, { type: 'agent', at: 1, id: 'a', kind: null, state: 'working' });
  }
  expect(store.tasks({ projectId }).map((task) => task.title)).toEqual(['of s1', 'of s2']);
  expect(store.agents({ projectId })).toHaveLength(2);
});
