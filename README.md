# agent-fleet

One console over every coding-agent project you run. It shows each project's status, sessions, tasks, issues, pull requests, artifacts and live token use against the plan's limits. It can interrupt and stop sessions, send them messages, park and resume a whole project, and start sessions of its own. It follows Claude Code, Codex CLI and Gemini CLI, on as many subscriptions as you have.

It finds sessions by itself. Nothing has to be started from it.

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
fleet daemon install  # runs now and at every login; `fleet daemon` runs it in the foreground
fleet hooks install   # optional: makes state changes immediate (--dry-run shows the change first)
fleet open            # opens the console in the browser
```

Where your sessions ran shows up in the inbox. Make projects of those places, and the rest follows.

| Command | What it does |
| --- | --- |
| `fleet daemon` | Runs the daemon on `127.0.0.1:4711`. `install` runs it at login, `uninstall` ends that |
| `fleet open` | Opens the console, signed in. `--print` gives the link, which works once; `--remote` one for your phone |
| `fleet sessions` | Lists sessions with state and tokens. `--watch`, `--all`, `--json` |
| `fleet projects` | Lists projects. `add`, `inbox`, `file`, `unfile`, `set`, `work`, `remove` |
| `fleet interrupt`, `stop`, `send` | Ends a session's turn, ends the session, sends it a message. Takes the first characters of its id |
| `fleet park`, `resume` | Stops a project's sessions, and takes them up again |
| `fleet launch` | Starts a session that the daemon runs, or goes on with an ended one (`--resume`) |
| `fleet log` | Everything that was done to sessions from here |
| `fleet accounts` | Lists the accounts that are followed. `add`, `remove` |
| `fleet usage` | Tokens by project. `--by session`, `agent`, `model`, `day`…, `--days 7` |
| `fleet limits` | How much of the plan's windows is used |
| `fleet status` | Whether the daemon runs, and what it has seen |
| `fleet hooks` | `install`, `uninstall`, `status`. `install --telemetry` adds the cost of each request |
| `fleet statusline` | For Claude Code's status line: saves the plan's limits. See below |
| `fleet menubar` | Who waits, and the fullest window, for SwiftBar or xbar |
| `fleet config` | Shows the settings, or changes one |

The daemon works without the hooks, from Claude Code's transcripts and process files. The hooks change nothing in a session unless you interrupt, stop or message it, and it carries on as usual when the daemon is down.

### Controlling sessions

A session in tmux or iTerm2 is interrupted at once, with Escape, and takes a message at once when it is at its prompt. Anywhere else, and for a message in the middle of a turn, the console answers one of the session's hooks, so it takes effect at the next tool call and needs `fleet hooks install`.

A key is sent only when the session's own process says it is working or at its prompt, and its screen shows no question. On a permission prompt a key could approve something, so none is ever sent there.

### Sessions the console starts

A session started from a project's page, or with `fleet launch`, runs under the daemon through the Claude Agent SDK, with your own `claude` and its settings. It has no terminal. What it asks shows at the top of the board, where you answer it. It ends with the daemon, and can be gone on with later, in the console or with `claude --resume`.

### Accounts and providers

The usual directories (`~/.claude`, `~/.codex`, `~/.gemini`) are followed from the start. Another account is a directory of its own, such as a second Claude Code config directory:

```sh
CLAUDE_CONFIG_DIR=~/.claude-work claude          # sign in there once
fleet accounts add work ~/.claude-work
fleet hooks install --claude-dir ~/.claude-work
```

Claude Code can be controlled and started from the console. For Codex CLI and Gemini CLI it shows sessions and usage, and for Codex the limits. Neither says on disk when it waits for an approval, so such a session shows as working. [What Gemini CLI offers](docs/providers/gemini.md).

### Plan limits

Codex writes its plan's limits into its sessions, where they are read. Claude Code tells them to its status line, and nowhere else that is documented. Either make `fleet statusline` the status line, in `~/.claude/settings.json`:

```json
{ "statusLine": { "type": "command", "command": "fleet statusline" } }
```

or, in a status line script of your own, hand it a copy of what the script reads:

```sh
input=$(cat)
printf '%s' "$input" | fleet statusline --quiet &
```

### Notifications, menu bar and phone

The daemon notifies you when a session starts to wait, and when 80 % of a plan's window is used. `fleet config` shows the settings for that.

For the menu bar, make an executable file such as `agent-fleet.10s.sh` in SwiftBar's or xbar's plugin folder:

```sh
#!/bin/sh
exec /opt/homebrew/bin/fleet menubar   # the whole path, as `which fleet` gives it
```

For your phone, both machines have to be in your Tailscale network:

```sh
fleet config remote.listen true
fleet open --remote   # a link that works once, for a minute
```

Those pages can only look, until `fleet config remote.control true`.

In the console, `?` shows the keys.

### GitHub

Issues and pull requests come through the `gh` command's sign-in (`gh auth login`), for repositories that belong to a project.

## What it stores

Everything is under `~/.agent-fleet` (or `AGENT_FLEET_HOME`), readable by you alone: sessions with their directories, branches, models, states and token counts; your projects; titles of tasks, issues and pull requests; paths of files written and links to published pages. Prompts, replies, and other tool input and output are never stored. What a session started by the console asks and says is held in memory while it runs.

The daemon listens on `127.0.0.1` only, and on the machine's Tailscale address if you turn on `remote.listen`. It calls GitHub for your projects' repositories and, only if you turn on `limits.claude-endpoint`, Anthropic for your limits. Outside its own directory it writes two things, each only when you ask: the hooks block in a Claude Code `settings.json` (`fleet hooks install`), and the file that runs the daemon at login (`fleet daemon install`).

## Develop

`npm run check` runs the types, lint, build and tests, and is what CI runs. Work goes on one issue, one branch and one pull request at a time, into the open `dev-<version>` branch. `main` moves only when a release is fast-forwarded onto it.

## Documents

- [Design](docs/design.md): goals, domain model, architecture, phased plan. [What was built differently](docs/design.md#changes-since-the-draft).
- [Discussion log](docs/discussion.md): a review of existing tools, and how the design came about.
- [Release notes](release-notes/).
