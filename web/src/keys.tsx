import { useEffect, useRef } from 'react';

export interface KeyActions {
  /** Each takes the id of the session or project the keyboard is at. */
  interrupt: (sessionId: string) => void;
  park: (projectId: number) => void;
  reveal: (sessionId: string) => void;
  help: () => void;
  /** The project whose page is open. */
  page: number | null;
}

const keys: [key: string, does: string][] = [
  ['j', 'Next card or row'],
  ['k', 'Previous card or row'],
  ['Enter', 'Open it'],
  ['i', 'Interrupt the session'],
  ['p', 'Park the project, after a question'],
  ['g', 'Go to the session’s terminal or page'],
  ['?', 'Show or hide this list'],
];

/** Whether what has the focus takes letters itself. */
function takesText(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || target.closest('input, textarea, select, [contenteditable]') !== null)
  );
}

/** Moves the focus among the cards and rows, in the order they stand on the page. */
function move(step: 1 | -1): void {
  const items = [...document.querySelectorAll<HTMLElement>('[data-item]')];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = at === -1 ? (step === 1 ? 0 : items.length - 1) : at + step;
  items[Math.min(Math.max(next, 0), items.length - 1)]?.focus();
}

/** The keyboard, for the whole page. Never while something is typed, and never with a modifier. */
export function useKeys(actions: KeyActions): void {
  const current = useRef(actions);
  current.current = actions;
  useEffect(() => {
    const press = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.repeat && event.key !== 'j' && event.key !== 'k') return;
      if (takesText(event.target)) return;
      const { interrupt, park, reveal, help, page } = current.current;
      const item = document.activeElement?.closest<HTMLElement>('[data-item]');
      const session = item?.dataset.session;
      const project = item?.dataset.project ? Number(item.dataset.project) : page;
      const does: Record<string, () => void> = {
        j: () => move(1),
        k: () => move(-1),
        i: () => session && interrupt(session),
        p: () => project !== null && park(project),
        g: () => session && reveal(session),
        '?': help,
      };
      const action = does[event.key];
      if (!action) return;
      event.preventDefault();
      action();
    };
    document.addEventListener('keydown', press);
    return () => document.removeEventListener('keydown', press);
  }, []);
}

export function KeyHelp({ onClose }: { onClose: () => void }) {
  return (
    <aside className="keys" aria-label="Keyboard">
      <dl>
        {keys.map(([key, does]) => (
          <div key={key}>
            <dt>
              <kbd>{key}</kbd>
            </dt>
            <dd>{does}</dd>
          </div>
        ))}
      </dl>
      <button type="button" onClick={onClose}>
        Close
      </button>
    </aside>
  );
}
