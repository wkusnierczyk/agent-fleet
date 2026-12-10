import type { Finding } from '../../model.ts';

/** A file written; a plan when it is where Claude Code keeps its plans. */
export const fileFinding = (path: string, at: number): Finding => ({
  type: 'artifact',
  at,
  kind: /\/\.claude[^/]*\/plans\/[^/]+\.md$/.test(path) ? 'plan' : 'file',
  link: path,
});

/** Published pages linked to in a text. Of the text, only these links are kept. */
export const pageFindings = (text: string, at: number): Finding[] =>
  [...text.matchAll(/https:\/\/claude\.ai\/(?:public\/|code\/)?artifacts?\/[A-Za-z0-9-]{8,64}/g)].map(
    ([link]) => ({
      type: 'artifact',
      at,
      kind: 'page',
      link,
    }),
  );

/** A pull request, when the text is the address of one. */
export function pullFindings(url: string, at: number): Finding[] {
  const link = /^https:\/\/[a-z0-9.-]+\/[\w.-]+\/[\w./-]+\/(?:pull|merge_requests)\/\d+$/i.exec(url)?.[0];
  return link ? [{ type: 'artifact', at, kind: 'pr', link }] : [];
}
