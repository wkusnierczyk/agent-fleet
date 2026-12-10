import { useState } from 'react';
import type { InboxItem, ProjectCard } from '../../src/model.ts';
import { Ago, homePath, lastPart, plural } from './parts.tsx';

export interface InboxActions {
  file: (key: string, projectId: number) => Promise<boolean>;
  /** Makes a project of it. */
  create: (name: string, key: string) => Promise<boolean>;
}

function Item({
  item,
  projects,
  now,
  actions,
}: {
  item: InboxItem;
  projects: Pick<ProjectCard, 'id' | 'name'>[];
  now: number;
  actions: InboxActions;
}) {
  const [name, setName] = useState(lastPart(item.key));
  return (
    <li>
      <div>
        <code title={item.paths.join('\n')}>{homePath(item.key)}</code>
        <p className="faint">
          {plural(item.sessions, 'session')}, the last <Ago at={item.lastActivityAt} now={now} />
        </p>
      </div>
      <form
        className="actions"
        onSubmit={(event) => {
          event.preventDefault();
          void actions.create(name.trim(), item.key);
        }}
      >
        <input
          aria-label={`Name of a new project for ${item.key}`}
          value={name}
          onChange={(event) => setName(event.target.value)}
          required
          maxLength={100}
        />
        <button type="submit">New project</button>
      </form>
      {projects.length > 0 && (
        <select
          aria-label={`Project for ${item.key}`}
          value=""
          onChange={(event) => void actions.file(item.key, Number(event.target.value))}
        >
          <option value="" disabled>
            Add to…
          </option>
          {projects.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      )}
    </li>
  );
}

/** Where sessions ran that no project has. Filing a place takes its later sessions along. */
export function Inbox({
  items,
  projects,
  now,
  actions,
}: {
  items: InboxItem[] | undefined;
  projects: Pick<ProjectCard, 'id' | 'name'>[];
  now: number;
  actions: InboxActions;
}) {
  if (!items) return null;
  return (
    <div className="inbox">
      <h1>Inbox</h1>
      {items.length === 0 ? (
        <p className="faint">Every place a session ran in belongs to a project.</p>
      ) : (
        <>
          <p className="faint">
            Sessions ran in these repositories and directories, which belong to no project yet. Later sessions
            there follow the choice you make here.
          </p>
          <ul>
            {items.map((item) => (
              <Item key={item.key} item={item} projects={projects} now={now} actions={actions} />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
