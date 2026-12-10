/**
 * What the screen of a Claude Code session shows, read just before a key is sent. It is a second look,
 * beside what the process says of itself: the words on the screen are not documented and can change,
 * so they can only ever stop a key, never allow one.
 */

/**
 * Whether a question or a menu shows, where a key would be an answer. It takes the place of the prompt,
 * so with a prompt on the screen such words are only part of the conversation above.
 */
export function showsQuestion(screen: string): boolean {
  if (promptText(screen) !== null) return false;
  return (
    /❯\s*\d+\.\s/.test(screen) || // the choice a menu stands on
    /\bDo you want\b|\bWould you like\b/.test(screen) ||
    /\bEsc to (?:cancel|exit|go back)\b|\bEnter to (?:confirm|select|continue)\b/i.test(screen)
  );
}

/** What is typed into the prompt so far; null when no prompt shows. */
export function promptText(screen: string): string | null {
  // The prompt stands between two rules at the bottom; earlier prompts in the text above have none.
  const lines = screen.split('\n').map((line) => line.replace(/[│|]/g, ' ').trim());
  const rule = (line: string | undefined) => line !== undefined && /^[─━╭╰╮╯-]{10,}/.test(line);
  for (let end = lines.length - 1; end > 0; end -= 1) {
    if (!rule(lines[end])) continue;
    let start = end - 1;
    while (start >= 0 && !rule(lines[start])) start -= 1;
    const [first = '', ...rest] = lines.slice(start + 1, end);
    const typed = /^[❯>]\s*(.*)$/.exec(first.replaceAll(' ', ' '));
    if (start >= 0 && typed) return [typed[1], ...rest].join('\n').trim();
  }
  return null;
}

/** A text safe to type: no control characters, which would be keys of their own, but new lines and tabs. */
export function typeable(text: string): string {
  return (
    text
      .replaceAll('\r\n', '\n')
      .replaceAll('\r', '\n')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is taken out
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
      .trim()
  );
}
