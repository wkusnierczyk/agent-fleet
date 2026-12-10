import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';
import { temporaryDirectory } from './support/daemon.ts';
import { write } from './support/transcript.ts';

function check(over: { version?: string; lock?: string; notes?: string | null }, tag?: string) {
  const { version = '1.2.3', lock = version, notes = `# agent-fleet ${version}\n` } = over;
  const cwd = temporaryDirectory();
  write(`${cwd}/package.json`, JSON.stringify({ version }));
  write(`${cwd}/package-lock.json`, JSON.stringify({ version: lock }));
  if (notes !== null) write(`${cwd}/release-notes/${version}.md`, notes);
  const args = [resolve('scripts/check-release.mjs'), ...(tag ? [tag] : [])];
  const { status, stderr } = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
  return { status, stderr };
}

test('a release that agrees with itself passes', () => {
  expect(check({}, 'v1.2.3')).toEqual({ status: 0, stderr: '' });
  expect(check({}).status).toBe(0);
});

test.each<[string, Parameters<typeof check>, string]>([
  ['another tag', [{}, 'v1.2.4'], 'the tag is v1.2.4'],
  ['a version in development', [{ version: '1.2.3-dev' }], 'not a release'],
  ['another version in the lock file', [{ lock: '1.2.2' }], 'package-lock.json'],
  ['no notes', [{ notes: null }], 'is missing'],
  ['notes of another version', [{ notes: '# agent-fleet 1.2.2\n' }], 'does not start with'],
])('%s is refused', (_, args, fault) => {
  const { status, stderr } = check(...args);
  expect(status).toBe(1);
  expect(stderr).toContain(fault);
});
