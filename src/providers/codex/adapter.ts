import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AccountAdapter, ProviderAdapter } from '../../core/provider.ts';
import { TranscriptWatcher } from '../transcript-watcher.ts';
import { RolloutLimits } from './limits.ts';
import { codexRollouts } from './rollout.ts';

const usual = (): string => join(homedir(), '.codex');

/**
 * Codex CLI, from what it writes to its own directory: its sessions, their token use and the plan's
 * limits. Nothing there tells which process a session is or when it waits for an approval, so it cannot
 * be controlled, and an approval does not show.
 */
export const codexProvider = (): ProviderAdapter => ({
  name: 'codex',
  directoryVariable: 'CODEX_HOME',
  defaultDirectory: (env = process.env) => env.CODEX_HOME || usual(),

  open({ directory }, { store, correlator, log }): AccountAdapter {
    const root = join(directory, 'sessions');
    const rollouts = new TranscriptWatcher({ store, correlator, log, root, reader: codexRollouts });
    return {
      managed: null,
      live: () => null,
      limits: [new RolloutLimits(root)],
      start: () => rollouts.start(),
      stop: () => rollouts.stop(),
      poll: () => {},
      resume: (sessionId) => ({
        env: directory === usual() ? {} : { CODEX_HOME: directory },
        command: ['codex', 'resume', sessionId],
      }),
    };
  },
});
