# Discussion log. Landscape review and design brief

Date: 2026-11-27  
Participants: Wacek Kuśnierczyk, Claude  
Outcome: trial Kandev; draft a build-your-own design ([design.md](design.md))

The conversation that led to this repo, lightly edited: links replace inline citations and the conversation-practice notes are left out.

## 1. The ask

> i'm driving several code projects concurrently using one claude subscription.
> i have one or more sessions open for each of them in the terminal (or devin), with chrome remote controll tabs for nicer formatting.
>
> we've previously looked at tools that multiplex (a la tmux) agents.
> i'd like to have a view of all the projects running within one subscription, with their current status (pending, planned, progressing, parked, complete; we can discuss the semantics later), with an overview of tasks, issues (gh or other), prs, agents, artifacts, etc all easily accessible from the interface.
> the token consumption should also be visible in real time.
> additionally i would enjoy controls to pause/stop specific projects (would send requests to respective sessions).
>
> as an extension, i would like an overview of not only one claude subscription, but multiple, potentially from different providers.
>
> is there a tool like this out there?

## 2. Landscape review

No single tool does all of it. The pieces exist across about three categories, and the biggest gap is how a tool gets hold of your sessions, more than any one feature.

**The core problem is launching vs attaching.** Almost every orchestrator wants to start the sessions itself, usually as tmux sessions in git worktrees. That's what lets it pause, stop or send input to them. Existing sessions (terminals, Devin, Remote Control tabs) are something most tools can't take over. Also, none of them treats "project" as a first-class object with a lifecycle like pending, planned, parked. They track tasks and sessions, and project status at best falls out of a board.

### Category 1. Orchestrators with a board, issues and PRs

- **[Kandev](https://github.com/kdlbs/kandev)** comes closest to the full list. It supports many agent CLIs (Claude Code, Codex, GitHub Copilot, Gemini CLI, Amp, Auggie, OpenCode, Cursor, Devin and more). It connects to GitHub, GitLab, Jira, Linear, Sentry and Azure DevOps to pull issues into the kanban, link tasks to PRs and surface review activity inline. Its stated aim is a single control plane you can drive from anywhere, including a phone.
- **[Agetor](https://github.com/alamops/agetor)** is relevant for the multi-subscription extension. It runs a second Claude or Codex account in parallel, with a dedicated `$HOME` per account so logins, history and config never collide.
- **[Agent Orchestrator](https://github.com/ComposioHQ/agent-orchestrator)** runs multiple agents in isolated worktrees, each with its own PR, supervised from a single control surface. It's heavier and more automated than wanted here.
- **[Coral](https://github.com/cdknorow/coral/wiki)** wraps Claude Code, Codex, Gemini CLI and Pi.dev. Its dashboard has Attach, Kill, Restart and Resume for each agent's tmux session. That covers stop and pause, but only for sessions Coral launched.

### Category 2. Control plane over existing sessions

- **[agentctl](https://github.com/OrgLoop/agentctl)** is the only one found that's built around adopting existing sessions. It reads native sources (`~/.claude/`, `~/.pi/`, running processes) and provides one control plane to list, inspect, stop, launch and resume agent sessions. It has a CLI and a daemon but no dashboard, so it's a candidate backend for a custom view.

### Category 3. Token and limit monitoring

- **Live tokens per session**: tools like [claude-code-session-tracker](https://libraries.io/npm/claude-code-session-tracker), [claude-view](https://recca0120.github.io/en/2026/04/07/claude-view-mission-control/) and [claude-token-dashboard](https://pypi.org/project/claude-token-dashboard/) all tail the JSONL logs in `~/.claude/projects/`. Some also call Anthropic's `/api/oauth/usage` endpoint to get actual plan usage.
- **Across providers**: **[CodexBar](https://github.com/steipete/CodexBar)** tracks usage limits for about 29 providers (Claude, Codex, Cursor, Copilot, Gemini and others). It has account switchers and a bundled `codexbar` CLI that another dashboard could read from. It runs on macOS, and Linux gets only the CLI.

### What exists vs what is wanted

| Want | Status |
| --- | --- |
| Project overview with lifecycle status | Missing. Boards track tasks, not projects |
| Tasks, issues, PRs per project | Kandev comes closest |
| Live tokens per session or project | Solved (JSONL tailing) |
| Pause and stop specific sessions | Only for sessions the tool launched; agentctl handles existing ones |
| Multiple subscriptions and providers | CodexBar for limits; Agetor for running parallel accounts |

### Two caveats

- **Pausing.** Claude Code has no real pause command. "Stop" means interrupting the session (Esc or SIGINT through tmux), and "pause" in practice means stop and resume later. Any tool's pause button is doing that underneath.
- **Maturity.** This review is based on READMEs, and most of these projects are months old.

### Recommendation

Try Kandev for a week on one or two projects, with CodexBar running alongside. If launching sessions through Kandev instead of your terminals feels wrong, that tells you the missing piece is attaching to sessions you already run. Then building a thin project layer on agentctl plus the JSONL logs plus `gh` makes sense, and that's a fairly small build.

## 3. Decision and design brief

> i'll check out kandev.
> meanwhile i'll ask you to create a design doc for the case i decide to build the tool myself.
> obviosuly we can reuse existing solutions, but i'd rather use libraries, sdks, etc than wrap around a complete tool to modify its functionality.

The result is [design.md](design.md). Key choices made while drafting it:

- **Adopt, don't require.** The console attaches to sessions started anywhere, using Claude Code hooks (push), transcript tailing (backfill) and the process table (control handle).
- **One uniform control path.** A hook that returns `{"continue": false}` halts any hooked session at its next tool call, whatever surface it runs in. tmux, iTerm2 and SDK paths are faster add-ons.
- **Documented interfaces first.** Hooks, OpenTelemetry, the Claude Agent SDK, ACP and the Codex app-server. The undocumented plan-limits endpoint is isolated behind an adapter.
- **TypeScript**, because the relevant SDKs are TypeScript-first.
- **Read-only first.** Control ships only after the console has proven it sees sessions correctly.

## 4. Earlier context

A previous conversation (February 2026, "Parallel development in multiple Claude Code sessions") covered Claude Code agent teams: the `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS` flag and tmux or iTerm2 split panes through `it2`. Agent teams coordinate within one session tree. They don't give the cross-project view asked for here.
