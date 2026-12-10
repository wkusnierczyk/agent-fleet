import { describe, expect, test } from 'vitest';
import type { Artifact } from '../src/model.ts';
import { readHookEvent } from '../src/providers/claude/hook-event.ts';
import { readTranscriptLine } from '../src/providers/claude/transcript.ts';
import { Store } from '../src/store/store.ts';
import { call, hook, post, testDaemon } from './support/daemon.ts';
import { session } from './support/sessions.ts';
import { assistant, toolResult } from './support/transcript.ts';

const t = '2026-12-01T10:00:00.000Z';
const links = (record: object) => {
  const entry = readTranscriptLine(JSON.stringify(record), { sessionId: 's1', agentId: null });
  expect(JSON.stringify(entry)).not.toContain('SECRET');
  return entry?.findings.flatMap((f) => (f.type === 'artifact' ? [[f.kind, f.link]] : []));
};
const page = 'https://claude.ai/artifact/5mVpJkbZrAUK1xgEcY5N71';

test('of a batch of tool calls only the paths of written files are kept', () => {
  const tool_calls = [
    {
      tool_name: 'Write',
      tool_input: { file_path: '/a/new.ts', content: 'SECRET' },
      tool_response: 'SECRET',
    },
    { tool_name: 'Edit', tool_input: { file_path: '/a/old.ts', old_string: 'SECRET', new_string: 'SECRET' } },
    { tool_name: 'NotebookEdit', tool_input: { notebook_path: '/a/n.ipynb', new_source: 'SECRET' } },
    { tool_name: 'Read', tool_input: { file_path: '/a/SECRET' } },
    { tool_name: 'Bash', tool_input: { command: 'SECRET > /a/out' } },
    { tool_name: 'Write', tool_input: { file_path: 7 } },
    { tool_name: 'Write' },
    null,
  ];
  const event = readHookEvent(hook('PostToolBatch', { tool_calls }), 1);
  expect(JSON.stringify(event)).not.toContain('SECRET');
  expect(event?.findings.map((f) => f.type === 'artifact' && f.link)).toEqual([
    '/a/new.ts',
    '/a/old.ts',
    '/a/n.ipynb',
  ]);
  expect(readHookEvent(hook('PostToolBatch', { tool_calls: 'none' }), 1)?.findings).toEqual([]);
});

describe('a transcript tells of', () => {
  test('files written, and plans by where they are', () => {
    const result = (toolUseResult: object) => links(toolResult(t, { toolUseResult }));
    expect(result({ filePath: '/a/new.ts', content: 'SECRET' })).toEqual([['file', '/a/new.ts']]);
    expect(result({ filePath: '/h/.claude/plans/a-plan.md' })).toEqual([
      ['plan', '/h/.claude/plans/a-plan.md'],
    ]);
    expect(result({ file: { filePath: '/a/SECRET', content: 'SECRET' } })).toEqual([]);
  });

  test('published pages, from the tool, a link record or a reply', () => {
    expect(links(toolResult(t, { toolUseResult: { url: page, title: 'SECRET' } }))).toEqual([['page', page]]);
    expect(links({ type: 'frame-link', frameUrl: page, title: 'SECRET', timestamp: t })).toEqual([
      ['page', page],
    ]);
    const text = `SECRET (${page}), and https://claude.ai/public/artifacts/0123-4567-89ab but not https://claude.ai/code/session_1`;
    expect(links(assistant(t, { content: [{ type: 'text', text }] }))).toEqual([
      ['page', page],
      ['page', 'https://claude.ai/public/artifacts/0123-4567-89ab'],
    ]);
  });

  test('pull requests', () => {
    const pr = (prUrl: string) => links({ type: 'pr-link', prUrl, prNumber: 7, timestamp: t });
    expect(pr('https://github.com/o/app/pull/7')).toEqual([['pr', 'https://github.com/o/app/pull/7']]);
    expect(pr('javascript:alert(1)//github.com/o/app/pull/7')).toBeUndefined();
  });
});

test('a file written many times is one artifact, with its first and last time', () => {
  const store = new Store(':memory:');
  store.insertSession(session());
  for (const at of [5, 2, 9]) store.addFinding('s1', { type: 'artifact', at, kind: 'file', link: '/a' });
  expect(store.artifacts({ sessionId: 's1' })).toEqual<Artifact[]>([
    { sessionId: 's1', kind: 'file', link: '/a', firstAt: 2, lastAt: 9 },
  ]);
});

test('the daemon lists them', async () => {
  const daemon = await testDaemon();
  const tool_calls = [{ tool_name: 'Write', tool_input: { file_path: '/a/new.ts' } }];
  await post(daemon, '/hooks/claude', hook('PostToolBatch', { tool_calls, cwd: null }));
  await daemon.settled();
  const reply = await call(daemon, 'GET', '/api/artifacts?session=s1');
  expect(await reply.json()).toMatchObject([{ sessionId: 's1', kind: 'file', link: '/a/new.ts' }]);
});
