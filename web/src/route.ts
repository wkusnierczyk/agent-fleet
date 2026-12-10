import { useSyncExternalStore } from 'react';

export type Route = { page: 'board' } | { page: 'inbox' } | { page: 'project'; id: number; tab: string };

export function readRoute(hash: string): Route {
  const [, page, id, tab = 'sessions'] = hash.replace(/^#/, '').split('/');
  if (page === 'inbox') return { page };
  if (page === 'project' && /^\d+$/.test(id ?? '')) return { page, id: Number(id), tab };
  return { page: 'board' };
}

const subscribe = (listener: () => void) => {
  window.addEventListener('hashchange', listener);
  return () => window.removeEventListener('hashchange', listener);
};

export const useRoute = (): Route => readRoute(useSyncExternalStore(subscribe, () => window.location.hash));
