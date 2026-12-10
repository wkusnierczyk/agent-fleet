// Stands in for Claude Code in a terminal: draws its prompt, keeps its process file, and takes keys.
// Usage: node agent.mjs <config directory> <session id>. A prompt of `ask` shows a permission prompt.
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

process.title = 'claude';
const [, , directory, sessionId] = process.argv;
mkdirSync(join(directory, 'sessions'), { recursive: true });
const file = join(directory, 'sessions', `${process.pid}.json`);
const rule = '─'.repeat(40);
let typed = '';

function show(status, waitingFor) {
  const entry = {
    pid: process.pid,
    sessionId,
    cwd: process.cwd(),
    status,
    waitingFor,
    statusUpdatedAt: Date.now(),
  };
  writeFileSync(`${file}.new`, JSON.stringify(entry));
  renameSync(`${file}.new`, file);
  const body =
    status === 'waiting'
      ? 'Do you want to proceed?\r\n❯ 1. Yes\r\n  2. No\r\n'
      : `${rule}\r\n❯ ${typed}\r\n${rule}\r\n`;
  process.stdout.write(`\x1b[2J\x1b[H${status}\r\n${body}`);
  state = status;
}
let state = 'idle';

process.stdin.setRawMode(true);
process.stdout.write('\x1b[?2004h'); // bracketed paste, please
process.stdin.on('data', (data) => {
  const keys = data.toString();
  appendFileSync(join(directory, 'keys.log'), `${JSON.stringify({ state, keys })}\n`);
  if (keys === '\x1b') show('idle');
  else if (keys === '\r' && state === 'idle') {
    appendFileSync(join(directory, 'prompts.log'), `${JSON.stringify(typed)}\n`);
    const asks = typed === 'ask';
    typed = '';
    if (asks) show('waiting', 'permission prompt');
    else show('busy');
  } else if (state === 'idle') {
    typed += keys.replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', '');
    show('idle');
  }
});
show('idle');
