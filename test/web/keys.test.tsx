import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test, vi } from 'vitest';
import { App } from '../../web/src/app.tsx';
import { ago, card, fakeDaemon, summary } from './support.tsx';

const waiting = { state: 'waiting', waitingFor: 'idle_prompt' } as const;
const running = [{ id: 's1', state: 'working', waitingFor: null }] as const;

async function open(answers: Record<string, unknown> = {}) {
  const daemon = fakeDaemon({
    '/board': [
      card({ id: 1, name: 'One', status: 'progressing', sessions: [...running], lastActivityAt: ago(1) }),
      card({ id: 2, name: 'Two' }),
    ],
    '/sessions?ended=1': [
      summary({ id: 's1', ...waiting, stateAt: ago(9), surface: 'iterm2', projectId: 1 }),
      summary({ id: 's2', ...waiting, stateAt: ago(5), remoteUrl: 'https://claude.ai/code/session_2' }),
      summary({ id: 's3', projectId: 1, state: 'working' }),
    ],
    '/projects/1/work': { items: [], repos: [] },
    '/projects/2/work': { items: [], repos: [] },
    ...answers,
  });
  render(<App />);
  await screen.findByRole('article', { name: 'Two' });
  return daemon;
}
const focused = () => document.activeElement?.textContent;

test('j and k go through the rows and cards, and stop at the ends', async () => {
  await open();
  const seen: unknown[] = [];
  for (const key of ['j', 'j', 'j', 'j', 'j', 'k', 'k', 'k', 'k']) {
    await userEvent.keyboard(key);
    seen.push(focused());
  }
  const [terminal, page] = ['Show in iTerm2', 'Open the session'];
  expect(seen).toEqual([terminal, page, 'One', 'Two', 'Two', 'One', page, terminal, terminal]);
});

describe('g goes to the session', () => {
  test('in its terminal', async () => {
    const daemon = await open();
    await userEvent.keyboard('jg');
    expect(daemon.requests).toMatchObject([{ method: 'POST', path: '/sessions/s1/reveal' }]);
  });

  test('or on its page', async () => {
    const opened = vi.spyOn(window, 'open').mockReturnValue(null);
    const daemon = await open();
    await userEvent.keyboard('jjg');
    expect(opened).toHaveBeenCalledWith('https://claude.ai/code/session_2', '_blank', 'noopener');
    expect(daemon.requests).toEqual([]);
    opened.mockRestore();
  });
});

describe('i interrupts', () => {
  const path = '/sessions/s3/control';
  const toSession = async () => {
    window.location.hash = '#/project/1';
    const row = await screen.findByRole('row', { name: /s3/ });
    row.querySelector('button')?.focus();
  };

  test('the session in focus, and says why when it cannot', async () => {
    const refused = {
      id: 1,
      operation: 'interrupt',
      mechanism: null,
      outcome: 'refused',
      reason: 'It is not working.',
    };
    const daemon = await open({ [`POST ${path}`]: refused });
    await toSession();
    await userEvent.keyboard('i');
    expect(daemon.requests).toEqual([{ method: 'POST', path, body: { operation: 'interrupt' } }]);
    expect((await screen.findByRole('alert')).textContent).toContain('It is not working.');
  });

  test('nothing when no session is in focus', async () => {
    const daemon = await open();
    await userEvent.keyboard('i');
    await userEvent.keyboard('jjji'); // a project's card
    expect(daemon.requests).toEqual([]);
  });
});

test('p asks before it parks, from the board and from the project’s page, each time anew', async () => {
  const daemon = await open();
  await userEvent.keyboard('jjjp');
  expect(await screen.findByRole('button', { name: 'Park One' })).toBeDefined();
  await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
  await userEvent.keyboard('p');
  expect(await screen.findByRole('button', { name: 'Park One' })).toBeDefined();
  window.location.hash = '#/';
  await screen.findByRole('article', { name: 'Two' });
  window.location.hash = '#/project/1';
  expect(await screen.findByRole('button', { name: 'Park…' })).toBeDefined();
  expect(daemon.requests).toEqual([]);
});

test('? shows the keys, and hides them', async () => {
  await open();
  await userEvent.keyboard('?');
  expect(screen.getByRole('complementary', { name: 'Keyboard' }).textContent).toMatch(
    /Interrupt the session/,
  );
  await userEvent.keyboard('?');
  expect(screen.queryByRole('complementary', { name: 'Keyboard' })).toBeNull();
});

test('no key does anything while a text is typed, in a choice, or with a modifier', async () => {
  const daemon = await open();
  window.location.hash = '#/project/1';
  await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  const name = screen.getByLabelText<HTMLInputElement>('Name');
  await userEvent.clear(name);
  await userEvent.type(name, 'jkipg?');
  expect(name.value).toBe('jkipg?');
  screen.getByLabelText('Notes').focus();
  await userEvent.keyboard('jkipg?');
  screen.getByLabelText('Status').focus();
  await userEvent.keyboard('jkipg?');
  (document.activeElement as HTMLElement).blur();
  await userEvent.keyboard('{Control>}jkipg?{/Control}{Meta>}jkipg{/Meta}{Alt>}jkipg{/Alt}');
  expect(daemon.requests).toEqual([]);
  expect(screen.queryByRole('complementary', { name: 'Keyboard' })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Park One$/ })).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(document.body));
});
