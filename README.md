# agent-fleet

One console over every coding-agent project you run. It is being built to show project status, sessions, tasks, issues, PRs, artifacts and live token use against plan limits, and to interrupt, stop, park and resume sessions, across several subscriptions and providers.

Version 0.1.0 is the first step: a local daemon that sees every Claude Code session on the machine, and a command that lists them with their state and tokens.

## Install

Needs Node 22.22 or later, on macOS or Linux.

```sh
git clone https://github.com/wkusnierczyk/agent-fleet.git
cd agent-fleet
npm ci && npm run build
npm link   # puts `fleet` on the path
```

## Use

```sh
fleet daemon            # runs in the foreground
fleet sessions --watch  # in another terminal
```

```
SESSION   STATE                DIRECTORY    BRANCH        MODEL               IN    OUT  CACHE R  CACHE W  ACTIVE
3f6c1a20  working              ~/dev/shop   12-checkout   claude-opus-5-5  4.21k  88.1k    12.4M     610k  2s ago
b81d77e4  waiting: permission  ~/dev/notes  main          claude-opus-5-5    912  10.3k    1.02M     154k  40s ago
```

| Command | What it does |
| --- | --- |
| `fleet daemon` | Runs the daemon on `127.0.0.1:4711` |
| `fleet sessions` | Lists sessions. `--watch`, `--all` (ended ones too), `--json` |
| `fleet status` | Says whether the daemon runs, and what it has seen |
| `fleet hooks install` | Adds the hooks to Claude Code's user-level settings. `--dry-run` shows the change first |
| `fleet hooks uninstall`, `fleet hooks status` | Takes them out; says whether they are in |

The daemon works without the hooks, from Claude Code's transcripts and process files. The hooks make state changes immediate, and tell a permission prompt from a question. They only observe, and a session carries on as usual when the daemon is down.

## What it stores

Everything is under `~/.agent-fleet` (or `AGENT_FLEET_HOME`), readable by you alone: session ids, directories, branches, models, states, times and token counts. Prompts, replies, and tool input and output are never stored, and nothing leaves the machine. Outside that directory it writes only the hooks block in Claude Code's `settings.json`, and only when you run `fleet hooks install` or `uninstall`.

## Develop

`npm run check` runs the types, lint, build and tests, and is what CI runs. Work goes on one issue, one branch and one pull request at a time, into the open `dev-<version>` branch. `main` moves only when a release is fast-forwarded onto it.

## Documents

- [Design](docs/design.md): goals, domain model, architecture, phased plan. [What was built differently](docs/design.md#changes-since-the-draft).
- [Discussion log](docs/discussion.md): a review of existing tools, and how the design came about.
- [Release notes](release-notes/).
