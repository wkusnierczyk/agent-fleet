import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  hookEvents,
  hooksStatus,
  installHooks,
  uninstallHooks,
  withoutHooks,
} from '../src/providers/claude/hooks-install.ts';
import { hook, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { write } from './support/transcript.ts';

const mine = { type: 'command', command: '"/opt/other" handle' };
const existing = {
  model: 'opus',
  env: { OTHER: '1' },
  hooks: {
    Stop: [{ hooks: [mine] }],
    PreToolUse: [{ matcher: 'Bash', hooks: [mine] }],
    PermissionRequest: [{ hooks: [mine] }],
  },
  permissions: { allow: ['Bash(ls)'] },
};

function setup(settings?: string) {
  const base = temporaryDirectory();
  const target = {
    home: join(base, '.agent-fleet'),
    claudeDir: join(base, '.claude'),
    url: 'http://127.0.0.1:4711',
    hookToken: 'hook-token',
  };
  const path = join(target.claudeDir, 'settings.json');
  write(path, settings ?? '');
  return { base, target, path, text: () => readFileSync(path, 'utf8') };
}

describe('install', () => {
  test.each<[string, string]>([
    ['with other hooks', `${JSON.stringify(existing, null, 2)}\n`],
    ['indented by four, with no last newline', JSON.stringify(existing, null, 4)],
    ['indented by tabs', JSON.stringify(existing, null, '\t')],
    ['with nothing of the kind', '{\n  "model": "opus"\n}\n'],
  ])('then uninstall leaves the file as it was, %s', (_, before) => {
    const { target, text } = setup(before);
    installHooks(target);
    expect(text()).not.toBe(before);
    uninstallHooks(target.home, target.claudeDir);
    expect(text()).toBe(before);
  });

  test('adds to the hooks and settings already there', () => {
    const { target, text } = setup(JSON.stringify(existing));
    installHooks(target);
    const after = JSON.parse(text());
    expect(after).toMatchObject({ model: 'opus', permissions: existing.permissions, env: { OTHER: '1' } });
    expect(after.hooks.Stop).toHaveLength(2);
    expect(after.hooks.PreToolUse[0]).toEqual(existing.hooks.PreToolUse[0]);
    expect(after.hooks.PermissionRequest).toEqual(existing.hooks.PermissionRequest);
    for (const event of hookEvents) expect(after.hooks[event].at(-1).hooks).toHaveLength(1);
    expect(withoutHooks(after)).toEqual(existing);
  });

  test('never blocks, never waits long, and never replaces a default of Claude Code’s', () => {
    const { target, text } = setup('{}');
    installHooks(target);
    expect(text()).not.toMatch(/onFailure/);
    const { hooks } = JSON.parse(text());
    for (const event of hookEvents) expect(hooks[event][0].hooks[0].timeout).toBeLessThanOrEqual(5);
    expect(hooks.SessionStart[0].hooks[0].type).toBe('command');
    expect(hookEvents).not.toContain('WorktreeCreate');
  });

  test('twice is the same as once, and follows a new port', () => {
    const { target, text } = setup(JSON.stringify(existing));
    expect(hooksStatus(target)).toBe('not installed');
    installHooks(target);
    const once = text();
    expect(installHooks(target).changed).toBe(false);
    expect(text()).toBe(once);
    expect(hooksStatus(target)).toBe('installed');
    const moved = { ...target, url: 'http://127.0.0.1:5000' };
    expect(hooksStatus(moved)).toBe('outdated');
    installHooks(moved);
    expect(text()).toBe(once.replaceAll(':4711', ':5000'));
  });

  test('keeps a copy, the file’s mode, and a link a link', () => {
    const { base, target } = setup();
    const real = join(base, 'dotfiles', 'settings.json');
    write(real, JSON.stringify(existing));
    const linked = { ...target, claudeDir: join(base, 'linked') };
    write(join(linked.claudeDir, 'x'), '');
    symlinkSync(real, join(linked.claudeDir, 'settings.json'));
    const mode = statSync(real).mode;
    const { backup } = installHooks(linked);
    expect(readFileSync(backup ?? '', 'utf8')).toBe(JSON.stringify(existing));
    expect(lstatSync(join(linked.claudeDir, 'settings.json')).isSymbolicLink()).toBe(true);
    expect(statSync(real).mode).toBe(mode);
    expect(JSON.parse(readFileSync(real, 'utf8')).hooks.Stop).toHaveLength(2);
  });

  test('as a dry run writes nothing', () => {
    const { target, text } = setup('{}');
    const change = installHooks(target, { dryRun: true });
    expect(change.changed).toBe(true);
    expect(change.after).toHaveProperty('hooks.Stop');
    expect(text()).toBe('{}');
    expect(existsSync(target.home)).toBe(false);
  });

  test.each(['{ nonsense', '[]', '{"hooks": []}', '{"env": 3}'])('leaves %j alone', (before) => {
    const { target, text } = setup(before);
    expect(() => installHooks(target)).toThrow(/nothing was changed/);
    expect(text()).toBe(before);
  });
});

describe('the script', () => {
  const run = (claudeDir: string) => {
    const { hooks } = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf8'));
    return hooks.SessionStart[0].hooks[0].command as string;
  };

  test('sends the event with its claude process', async () => {
    const daemon = await testDaemon({ processExists: () => true });
    const base = temporaryDirectory();
    const target = { ...daemon, home: join(base, "it's agent-fleet"), claudeDir: join(base, '.claude') };
    write(join(target.claudeDir, 'settings.json'), '{}');
    installHooks(target);
    // A shell that goes by the name of `claude` stands in for the agent; the hook runs under it.
    const claude = join(base, 'claude');
    symlinkSync('/bin/sh', claude);
    const agent = spawn(claude, ['-c', `sh -c "$HOOK"; sleep 1`], {
      env: { ...process.env, HOOK: run(target.claudeDir) },
    });
    agent.stdin.end(JSON.stringify(hook('SessionStart', { source: 'startup', model: 'opus' })));
    await vi.waitFor(() => expect(daemon.store.session('s1')).toBeDefined(), 3000);
    expect(daemon.store.session('s1')).toMatchObject({ model: 'opus', state: 'idle', pid: agent.pid });
    agent.kill();
  });

  test('succeeds in silence with the daemon down', () => {
    const { target } = setup('{}');
    installHooks({ ...target, url: 'http://127.0.0.1:9' });
    const result = spawnSync('sh', ['-c', run(target.claudeDir)], { input: '{}', encoding: 'utf8' });
    expect([result.status, result.stdout, result.stderr]).toEqual([0, '', '']);
  });

  test('keeps its token from other users and from the process list', () => {
    const { target } = setup('{}');
    installHooks(target);
    const directory = join(target.home, 'hooks');
    expect(readFileSync(join(directory, 'forward.sh'), 'utf8')).not.toContain(target.hookToken);
    for (const name of readdirSync(directory)) expect(statSync(join(directory, name)).mode & 0o077).toBe(0);
  });
});
