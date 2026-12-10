import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import type { Run } from '../control/run.ts';

const label = 'io.github.wkusnierczyk.agent-fleet';

export interface LoginOptions {
  home: string;
  port: number;
  /** The command's own file. */
  script: string;
  /** Further variables of the user's to hand on, such as those that name a provider's directory. */
  keep?: readonly string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  userHome?: string;
  node?: string;
  uid?: number;
}

/** What makes the daemon run at login: a file, and the commands that put it to use or out of it. */
export interface LoginItem {
  path: string;
  content: string;
  start: string[][];
  stop: string[][];
}

/** Node by the name it has on the path, which outlives an upgrade; else the one that runs now. */
function stableNode(node: string, env: NodeJS.ProcessEnv): string {
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return null;
    }
  };
  const named = (env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((directory) => join(directory, basename(node)));
  const own = real(node);
  return named.find((path) => own !== null && real(path) === own) ?? node;
}

/** A program started at login knows nothing of the user's shell, so what matters is handed on. */
function environment(home: string, env: NodeJS.ProcessEnv, keep: readonly string[]): [string, string][] {
  return [
    ['AGENT_FLEET_HOME', home],
    ...['PATH', ...keep].flatMap((name): [string, string][] => (env[name] ? [[name, env[name]]] : [])),
  ];
}

const xml = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function loginItem(options: LoginOptions): LoginItem {
  const { home, port, script, env = process.env, platform = process.platform } = options;
  const { userHome = homedir(), node = process.execPath, uid = process.getuid?.() ?? 0 } = options;
  const command = [stableNode(node, env), script, 'daemon', '--port', String(port)];
  const variables = environment(home, env, options.keep ?? []);

  if (platform === 'darwin') {
    const path = join(userHome, 'Library', 'LaunchAgents', `${label}.plist`);
    const strings = command.map((word) => `    <string>${xml(word)}</string>`).join('\n');
    const pairs = variables
      .map(([name, value]) => `    <key>${name}</key>\n    <string>${xml(value)}</string>`)
      .join('\n');
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${strings}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${pairs}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardErrorPath</key>
  <string>${xml(join(home, 'daemon.log'))}</string>
</dict>
</plist>
`;
    return {
      path,
      content,
      start: [['launchctl', 'bootstrap', `gui/${uid}`, path]],
      stop: [['launchctl', 'bootout', `gui/${uid}/${label}`]],
    };
  }

  if (platform !== 'linux') throw new Error(`Running at login is not supported on ${platform}.`);
  // systemd reads backslashes, quotes, percent and dollar signs in its own way.
  const quoted = (word: string) =>
    `"${word.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;
  const unit = 'agent-fleet.service';
  return {
    path: join(env.XDG_CONFIG_HOME || join(userHome, '.config'), 'systemd', 'user', unit),
    content: `[Unit]
Description=agent-fleet, a console over coding-agent sessions

[Service]
ExecStart=${command.map((word) => quoted(word).replaceAll('$', '$$$$')).join(' ')}
${variables.map(([name, value]) => `Environment=${quoted(`${name}=${value}`)}`).join('\n')}
Restart=on-failure
RestartSec=30
StandardError=append:${join(home, 'daemon.log').replaceAll('%', '%%')}

[Install]
WantedBy=default.target
`,
    start: [
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', unit],
    ],
    stop: [['systemctl', '--user', 'disable', '--now', unit]],
  };
}

async function runAll(run: Run, commands: string[][]): Promise<string | null> {
  for (const [command = '', ...args] of commands) {
    const { code, err } = await run(command, args);
    if (code !== 0) return `${[command, ...args].join(' ')}: ${err.trim() || `ended with ${code}`}`;
  }
  return null;
}

/** Writes the file and starts the daemon with it. One that was installed before is replaced. */
export async function installLogin(item: LoginItem, home: string, run: Run): Promise<void> {
  if (existsSync(item.path)) await runAll(run, item.stop);
  mkdirSync(home, { recursive: true, mode: 0o700 }); // the log goes there
  mkdirSync(dirname(item.path), { recursive: true });
  writeFileSync(item.path, item.content, { mode: 0o600 });
  const fault = await runAll(run, item.start);
  if (fault) throw new Error(`${item.path} is written, but the daemon was not started: ${fault}`);
}

/** Stops the daemon and takes the file away. False when there was none. */
export async function uninstallLogin(item: LoginItem, run: Run): Promise<boolean> {
  if (!existsSync(item.path)) return false;
  await runAll(run, item.stop); // it may not be running; the file goes either way
  rmSync(item.path);
  return true;
}
