import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AccountAdapter, ProviderAdapter } from '../../core/provider.ts';
import { TranscriptWatcher } from '../transcript-watcher.ts';
import { geminiChats } from './chat.ts';

/**
 * Gemini CLI, from the chats it writes: its sessions and their token use. It keeps the plan's limits in
 * memory alone, so they are unknown. What else could be had, and how, is in `docs/providers/gemini.md`.
 */
export const geminiProvider = (): ProviderAdapter => ({
  name: 'gemini',
  directoryVariable: 'GEMINI_CLI_HOME',
  // The variable names the directory that `.gemini` is in.
  defaultDirectory: (env = process.env) => join(env.GEMINI_CLI_HOME || homedir(), '.gemini'),

  open({ directory }, { store, correlator, log }): AccountAdapter {
    const root = join(directory, 'tmp');
    const chats = new TranscriptWatcher({ store, correlator, log, root, reader: geminiChats });
    const home = dirname(directory);
    return {
      managed: null,
      live: () => null,
      limits: [],
      start: () => chats.start(),
      stop: () => chats.stop(),
      poll: () => {},
      resume: (sessionId) => ({
        env: home === homedir() ? {} : { GEMINI_CLI_HOME: home },
        command: ['gemini', '--resume', sessionId],
      }),
    };
  },
});
