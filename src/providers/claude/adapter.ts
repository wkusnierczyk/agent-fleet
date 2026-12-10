import { join } from 'node:path';
import { readConfig } from '../../config.ts';
import type { AccountAdapter, ProviderAdapter } from '../../core/provider.ts';
import { TranscriptWatcher } from '../transcript-watcher.ts';
import { claudeCommands } from './commands.ts';
import { claudeConfigDir, directoryEnv, rateLimitsPath } from './directory.ts';
import { readHookEvent } from './hook-event.ts';
import { HookReplies } from './hook-replies.ts';
import { EndpointLimits, StatusLineLimits } from './limits.ts';
import { ManagedSessions, type StartQuery } from './managed.ts';
import { ProcessFiles } from './process-files.ts';
import { promptText, showsQuestion } from './screen.ts';
import { hookSignal } from './signals.ts';
import { readApiRequests } from './telemetry.ts';
import { claudeTranscripts } from './transcript.ts';

/** Claude Code. `start` stands in for the Agent SDK in tests. */
export const claudeProvider = ({ start }: { start?: StartQuery } = {}): ProviderAdapter => ({
  name: 'claude',
  directoryVariable: 'CLAUDE_CONFIG_DIR',
  defaultDirectory: claudeConfigDir,
  screen: { showsQuestion, promptText },
  commands: claudeCommands,
  readTelemetry: readApiRequests,
  openReplies: (store) => new HookReplies(store),

  readHook(input, at, pid) {
    const event = readHookEvent(input, at, pid);
    return event && { ...event, signal: hookSignal(event) };
  },

  open({ directory }, { store, correlator, home, log, exists }): AccountAdapter {
    const processes = new ProcessFiles(join(directory, 'sessions'), correlator, exists);
    const transcripts = new TranscriptWatcher({
      store,
      correlator,
      log,
      reader: claudeTranscripts,
      root: join(directory, 'projects'),
    });
    const managed = new ManagedSessions({ correlator, log, claudeDir: directory, ...(start && { start }) });
    return {
      managed,
      live: processes.live,
      limits: [
        new StatusLineLimits([rateLimitsPath(home, directory), join(directory, 'plan-usage.json')]),
        new EndpointLimits({
          claudeDir: directory,
          enabled: () => readConfig(home)['limits.claude-endpoint'],
        }),
      ],
      start: () => transcripts.start(),
      poll: () => processes.poll(),
      async stop() {
        await transcripts.stop();
        await managed.stop();
      },
      resume: (sessionId) => ({
        env: directoryEnv(directory),
        command: ['claude', '--resume', sessionId],
      }),
    };
  },
});
