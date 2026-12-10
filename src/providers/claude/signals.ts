import { idlePrompt, type Signal, type SignalKind } from '../../core/session-state.ts';
import type { HookEvent } from './hook-event.ts';

const kinds: Record<string, SignalKind> = {
  SessionStart: 'started',
  UserPromptSubmit: 'prompted',
  PreToolUse: 'activity',
  PostToolBatch: 'batch',
  Stop: 'finished',
  StopFailure: 'finished',
  SubagentStop: 'finished',
  SessionEnd: 'ended',
};

/** The notifications that mean the session waits for the user. The others only inform. */
const waits = new Set([
  'permission_prompt',
  idlePrompt,
  'elicitation_dialog',
  'elicitation_url_dialog',
  'agent_needs_input',
]);

/** Tools that are themselves a question to the user. */
const questions = new Set(['AskUserQuestion', 'ExitPlanMode']);

function classify({ name, detail }: HookEvent): Pick<Signal, 'kind' | 'reason'> {
  if (name === 'Notification' && detail && waits.has(detail)) return { kind: 'waiting', reason: detail };
  if (name === 'PreToolUse' && detail && questions.has(detail))
    return { kind: 'waiting', reason: 'question' };
  return { kind: kinds[name] ?? 'note', reason: name === 'SessionEnd' ? detail : null };
}

/** What a hook event says about its session. */
export function hookSignal(event: HookEvent): Signal {
  const { sessionId, at, agentId, cwd, transcriptPath, permissionMode, model, pid } = event;
  return {
    ...classify(event),
    provider: 'claude',
    sessionId,
    at,
    agentId,
    cwd,
    transcriptPath,
    permissionMode,
    model,
    pid,
  };
}
