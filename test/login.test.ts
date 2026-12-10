import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { Run } from '../src/control/run.ts';
import { installLogin, loginItem, uninstallLogin } from '../src/daemon/login.ts';
import { fleet } from './support/cli.ts';
import { temporaryDirectory } from './support/daemon.ts';
import { write } from './support/transcript.ts';

const options = {
  ...{ home: "/Users/me/it's <&> 100%/.agent-fleet", port: 4711, script: '/opt/fleet/dist/cli/main.js' },
  ...{ userHome: '/Users/me', node: '/no/such/node', uid: 501, keep: ['CODEX_HOME', 'OTHER'] },
  env: { PATH: '/opt/homebrew/bin:/usr/bin', CODEX_HOME: '/Users/me/codex', SECRET_TOKEN: 'SECRET' },
};

describe('on macOS', () => {
  const item = loginItem({ ...options, platform: 'darwin' });

  test('a launch agent runs the daemon, and again when it fails', () => {
    expect(item.path).toBe('/Users/me/Library/LaunchAgents/io.github.wkusnierczyk.agent-fleet.plist');
    expect(item.start).toEqual([['launchctl', 'bootstrap', 'gui/501', item.path]]);
    expect(item.stop).toEqual([['launchctl', 'bootout', 'gui/501/io.github.wkusnierczyk.agent-fleet']]);
    expect(item.content).not.toContain('SECRET');
  });

  test.runIf(process.platform === 'darwin')('macOS reads it as it is meant', () => {
    const path = join(temporaryDirectory(), 'agent.plist');
    write(path, item.content);
    const read = JSON.parse(
      execFileSync('plutil', ['-convert', 'json', '-o', '-', path], { encoding: 'utf8' }),
    );
    expect(read).toEqual({
      Label: 'io.github.wkusnierczyk.agent-fleet',
      ProgramArguments: ['/no/such/node', options.script, 'daemon', '--port', '4711'],
      EnvironmentVariables: {
        ...{ AGENT_FLEET_HOME: options.home, PATH: options.env.PATH, CODEX_HOME: '/Users/me/codex' },
      },
      RunAtLoad: true,
      KeepAlive: { SuccessfulExit: false },
      ThrottleInterval: 30,
      StandardErrorPath: `${options.home}/daemon.log`,
    });
  });
});

test('on Linux a user unit runs it', () => {
  const item = loginItem({ ...options, home: '/home/me/a "b" $c 100%', platform: 'linux' });
  expect(item.path).toBe('/Users/me/.config/systemd/user/agent-fleet.service');
  expect(item.content).toContain(
    'ExecStart="/no/such/node" "/opt/fleet/dist/cli/main.js" "daemon" "--port" "4711"\n',
  );
  expect(item.content).toContain('Environment="AGENT_FLEET_HOME=/home/me/a \\"b\\" $c 100%%"\n');
  expect(item.content).toContain('StandardError=append:/home/me/a "b" $c 100%%/daemon.log\n');
  expect(item.start.at(-1)).toEqual(['systemctl', '--user', 'enable', '--now', 'agent-fleet.service']);
  expect(item.content).not.toContain('SECRET');
});

test('elsewhere it is refused', () => {
  expect(() => loginItem({ ...options, platform: 'win32' })).toThrow(/not supported/);
});

test('Node goes by the name on the path, which outlives an upgrade', () => {
  const directory = temporaryDirectory();
  symlinkSync(process.execPath, join(directory, 'node'));
  const { content } = loginItem({
    ...options,
    platform: 'darwin',
    node: process.execPath,
    env: { PATH: directory },
  });
  expect(content).toContain(`<string>${join(directory, 'node')}</string>`);
});

describe('installing', () => {
  const setup = (code = 0) => {
    const userHome = temporaryDirectory();
    const home = join(userHome, '.agent-fleet');
    const item = loginItem({ ...options, userHome, home, platform: 'darwin' });
    const commands: string[] = [];
    const run: Run = async (command, args) => {
      commands.push([command, ...args].slice(0, 2).join(' '));
      return { code, out: '', err: code ? 'Input/output error' : '' };
    };
    return { home, item, commands, run };
  };

  test('writes the file and starts it; again, it stops the old one first', async () => {
    const { home, item, commands, run } = setup();
    await installLogin(item, home, run);
    expect(readFileSync(item.path, 'utf8')).toBe(item.content);
    expect(statSync(item.path).mode & 0o777).toBe(0o600);
    await installLogin(item, home, run);
    expect(commands).toEqual(['launchctl bootstrap', 'launchctl bootout', 'launchctl bootstrap']);
    expect(await uninstallLogin(item, run)).toBe(true);
    expect(existsSync(item.path)).toBe(false);
    expect(await uninstallLogin(item, run)).toBe(false);
  });

  test('says when it did not start', async () => {
    const { home, item, run } = setup(5);
    await expect(installLogin(item, home, run)).rejects.toThrow(
      /not started: launchctl bootstrap .*Input\/output error/,
    );
  });
});

test('fleet daemon install --dry-run prints the file and writes nothing', async () => {
  const home = join(temporaryDirectory(), 'home');
  const { code, out } = await fleet(home, 'daemon', 'install', '--dry-run', '--port', '4999');
  expect(code).toBe(0);
  expect(out).toContain('main.js');
  expect(out).toContain('4999');
  expect(existsSync(home)).toBe(false);
});
