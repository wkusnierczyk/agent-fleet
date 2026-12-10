import type { ProviderAdapter } from '../core/provider.ts';
import { claudeProvider } from './claude/adapter.ts';
import { codexProvider } from './codex/adapter.ts';
import { geminiProvider } from './gemini/adapter.ts';

/** Every agent program the console knows. */
export const allProviders = (): ProviderAdapter[] => [claudeProvider(), codexProvider(), geminiProvider()];
