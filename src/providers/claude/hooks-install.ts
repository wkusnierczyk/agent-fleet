import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

/** The variable, set in the settings' `env`, that the HTTP hooks take their token from. */
const tokenVariable = 'AGENT_FLEET_HOOK_TOKEN';

/** A shell comment that tells the console's command hooks from others. */
const mark = '# agent-fleet';

/**
 * Sent by the script: `SessionStart` takes no HTTP hook, and the script can also tell which process the
 * session runs in. `SessionEnd` goes the same way because an HTTP hook that fails there prints an error.
 */
const scriptEvents = ['SessionStart', 'SessionEnd'] as const;

/** Sent over HTTP. Not `WorktreeCreate`: a hook on it takes the place of Claude Code's own git command. */
const httpEvents = [
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolBatch',
  'Notification',
  'Stop',
  'StopFailure',
  'SubagentStart',
  'SubagentStop',
  'TeammateIdle',
  'TaskCreated',
  'TaskCompleted',
  'CwdChanged',
] as const;

export const hookEvents: readonly string[] = [...scriptEvents, ...httpEvents];

export interface HooksTarget {
  /** The console's own directory. */
  home: string;
  /** The Claude config directory. */
  claudeDir: string;
  /** Where the daemon listens. */
  url: string;
  /** Good for sending hook events and telemetry, and nothing else. */
  hookToken: string;
  /** Whether Claude Code is to send its telemetry too. Left out, it stays as it is. */
  telemetry?: boolean | undefined;
}

type Json = Record<string, unknown>;
interface Group extends Json {
  hooks: Json[];
}

const quoted = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`;
const scriptPath = (home: string): string => join(home, 'hooks', 'forward.sh');
const headersPath = (home: string): string => join(home, 'hooks', 'headers');

/**
 * Forwards the event on stdin, with the `claude` process it came from. Says nothing and succeeds
 * whatever happens, so a session is never held up or disturbed.
 */
const script = ({ home, url }: HooksTarget): string => `#!/bin/sh
# Written by \`fleet hooks install\`; run it again to update.
pid=$PPID
while [ "\${pid:-0}" -gt 1 ]; do
  case "$(ps -o comm= -p "$pid" 2>/dev/null)" in
    claude | */claude) break ;;
  esac
  pid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')
done
curl --silent --output /dev/null --connect-timeout 1 --max-time 1 \\
  --header @${quoted(headersPath(home))} --header "X-Fleet-Pid: \${pid:-0}" \\
  --data-binary @- ${quoted(`${url}/hooks/claude`)} 2>/dev/null
exit 0
`;

function groups(target: HooksTarget): Record<string, Group> {
  const command = { type: 'command', command: `${quoted(scriptPath(target.home))} ${mark}`, timeout: 5 };
  const http = {
    type: 'http',
    url: `${target.url}/hooks/claude`,
    timeout: 2,
    headers: { Authorization: `Bearer $${tokenVariable}` },
    allowedEnvVars: [tokenVariable],
  };
  return Object.fromEntries([
    ...scriptEvents.map((event) => [event, { hooks: [command] }]),
    ...httpEvents.map((event) => [event, { hooks: [http] }]),
  ]);
}

/**
 * Claude Code's documented telemetry, its events only, sent to the daemon. Metrics would repeat the
 * same counts as sums. Prompts and replies are logged only with further settings, which are not made.
 */
const telemetryEnv = ({ url, hookToken }: HooksTarget): Record<string, string> => ({
  CLAUDE_CODE_ENABLE_TELEMETRY: '1',
  OTEL_LOGS_EXPORTER: 'otlp',
  OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `${url}/otlp/v1/logs`,
  OTEL_EXPORTER_OTLP_LOGS_HEADERS: `Authorization=Bearer ${hookToken}`,
});

const telemetryKeys = Object.keys(telemetryEnv({ home: '', claudeDir: '', url: '', hookToken: '' }));

const sendsTelemetry = (env: unknown): boolean =>
  /^http:\/\/127\.0\.0\.1:\d+\/otlp\/v1\/logs$/.test(
    String((env as Json | undefined)?.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT),
  );

/** Whether a hook is the console's, whichever port or directory it was installed with. */
function isOurs(hook: Json): boolean {
  if (hook.type === 'http') {
    return Array.isArray(hook.allowedEnvVars) && hook.allowedEnvVars.includes(tokenVariable);
  }
  return typeof hook.command === 'string' && hook.command.endsWith(mark);
}

const isGroup = (value: unknown): value is Group => Array.isArray((value as Group | null)?.hooks);

/** The settings without anything of the console's; what it added to hold its own goes too. */
export function withoutHooks(settings: Json): Json {
  const { hooks, env, ...rest } = structuredClone(settings);
  const result: Json = {};
  for (const key of Object.keys(settings)) {
    if (key === 'hooks') {
      const kept: Json = {};
      for (const [event, list] of Object.entries(hooks as Json)) {
        if (!Array.isArray(list) || !list.some((group) => isGroup(group) && group.hooks.some(isOurs))) {
          kept[event] = list;
          continue;
        }
        const others = list.flatMap((group) => {
          if (!isGroup(group) || !group.hooks.some(isOurs)) return [group];
          const left = group.hooks.filter((hook) => !isOurs(hook));
          return left.length > 0 ? [{ ...group, hooks: left }] : [];
        });
        if (others.length > 0) kept[event] = others;
      }
      if (Object.keys(kept).length > 0 || Object.keys(hooks as Json).length === 0) result.hooks = kept;
    } else if (key === 'env' && tokenVariable in (env as Json)) {
      const ours = [tokenVariable, ...(sendsTelemetry(env) ? telemetryKeys : [])];
      const others = Object.entries(env as Json).filter(([name]) => !ours.includes(name));
      if (others.length > 0) result.env = Object.fromEntries(others);
    } else {
      result[key] = key === 'env' ? env : rest[key];
    }
  }
  return result;
}

/** The settings with the console's hooks beside the ones already there. */
export function withHooks(settings: Json, target: HooksTarget): Json {
  const result = withoutHooks(settings);
  const hooks = { ...(result.hooks as Json | undefined) };
  for (const [event, group] of Object.entries(groups(target))) {
    hooks[event] = [...((hooks[event] as unknown[]) ?? []), group];
  }
  result.hooks = hooks;
  const env: Json = { ...(result.env as Json | undefined), [tokenVariable]: target.hookToken };
  if (target.telemetry ?? sendsTelemetry(settings.env)) {
    const taken = Object.keys(env).filter((name) => name.startsWith('OTEL_') || telemetryKeys.includes(name));
    if (taken.length > 0) {
      throw new Error(
        `The settings already send telemetry elsewhere (${taken.join(', ')}); nothing was changed.`,
      );
    }
    Object.assign(env, telemetryEnv(target));
  }
  result.env = env;
  return result;
}

interface SettingsFile {
  path: string;
  text: string | null;
  settings: Json;
}

function readSettings(claudeDir: string): SettingsFile {
  let path = join(claudeDir, 'settings.json');
  let text: string | null = null;
  try {
    path = realpathSync(path); // a link, such as one into a dotfiles repository, stays a link
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (text === null || text.trim() === '') return { path, text, settings: {} };
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON; nothing was changed.`);
  }
  const isObject = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value);
  const { hooks = {}, env = {} } = (settings ?? {}) as Json;
  if (!isObject(settings) || !isObject(hooks) || !isObject(env)) {
    throw new Error(`${path} is not in the shape of Claude Code's settings; nothing was changed.`);
  }
  return { path, text, settings: settings as Json };
}

export interface Change {
  path: string;
  changed: boolean;
  before: Json;
  after: Json;
  /** The copy made of the file as it was. */
  backup: string | null;
}

function write({ path, text, settings }: SettingsFile, after: Json, home: string, dryRun: boolean): Change {
  const change: Change = {
    path,
    changed: !isDeepStrictEqual(settings, after),
    before: settings,
    after,
    backup: null,
  };
  if (!change.changed || dryRun) return change;
  let mode = 0o600;
  if (text !== null) {
    mode = statSync(path).mode & 0o777;
    const backups = join(home, 'backups');
    mkdirSync(backups, { recursive: true, mode: 0o700 });
    change.backup = join(backups, `${basename(path)}.${new Date().toISOString().replaceAll(':', '-')}`);
    writeFileSync(change.backup, text, { mode: 0o600 });
  }
  const indent = /^\{\r?\n([ \t]+)/.exec(text ?? '')?.[1] ?? '  ';
  const end = text === null || text.endsWith('\n') ? '\n' : '';
  // Written beside the file and renamed over it, so Claude Code never reads half a file.
  const temporary = `${path}.agent-fleet`;
  writeFileSync(temporary, JSON.stringify(after, null, indent) + end, { mode });
  chmodSync(temporary, mode);
  renameSync(temporary, path);
  return change;
}

export function installHooks(target: HooksTarget, { dryRun = false } = {}): Change {
  const file = readSettings(target.claudeDir);
  const after = withHooks(file.settings, target);
  if (!dryRun) {
    mkdirSync(join(target.home, 'hooks'), { recursive: true, mode: 0o700 });
    writeFileSync(headersPath(target.home), `Authorization: Bearer ${target.hookToken}\n`, { mode: 0o600 });
    writeFileSync(scriptPath(target.home), script(target), { mode: 0o700 });
    chmodSync(scriptPath(target.home), 0o700);
  }
  return write(file, after, target.home, dryRun);
}

/** Takes the hooks out of the settings. The script stays: a running session may still call it. */
export function uninstallHooks(home: string, claudeDir: string, { dryRun = false } = {}): Change {
  const file = readSettings(claudeDir);
  return write(file, withoutHooks(file.settings), home, dryRun);
}

export type HooksStatus = 'installed' | 'outdated' | 'not installed';

export function hooksStatus(target: HooksTarget): HooksStatus {
  const { settings } = readSettings(target.claudeDir);
  if (isDeepStrictEqual(settings, withoutHooks(settings))) return 'not installed';
  return isDeepStrictEqual(settings, withHooks(settings, target)) ? 'installed' : 'outdated';
}
