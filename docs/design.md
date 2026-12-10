# Agent fleet console. Design doc

Status: draft  
Date: 2026-11-27  
Author: Wacek Kuśnierczyk  
Source: [Claude doc](https://claude.ai/artifact/5mVpJkbZrAUK1xgEcY5N71)

## Summary

Build a local-first console that shows every coding project running on one or more AI subscriptions, with status, work items, live token use and per-project pause/stop. It attaches to sessions that already exist (terminal, Devin, Remote Control) instead of requiring them to be launched from the console.

### Problem

Several projects run concurrently, each with one or more agent sessions spread across terminal tabs and Remote Control browser tabs. There is no single place to see which project is moving, which is blocked on input, what it is costing, and what its issues and PRs look like. Existing orchestrators solve this only for sessions they launch themselves, and none treats the project as a first-class object.

### Goals

1. One view of all projects, each with a lifecycle status (pending, planned, progressing, parked, complete).
2. Per project: sessions and agents, tasks, issues (GitHub first, others later), PRs, artifacts, one click away.
3. Token consumption in near real time, per session, per project, per account, against plan limits.
4. Controls to interrupt, stop and resume a project's sessions, and to send a message into one.
5. Later: several subscriptions, possibly from different providers (Claude, Codex, Gemini), in the same view.

## Non-goals and constraints

The console observes and steers agents; it does not plan, decompose or merge work itself.

**Non-goals**

- An orchestrator that assigns tasks to agents or runs multi-agent pipelines. Agent teams, Kandev and similar already do this.
- A replacement terminal, IDE or chat UI. Sessions stay where they run; the console links out to them.
- Hosted multi-user service. Single user, own machines.

**Constraints**

- Compose libraries, SDKs and documented file formats. Do not wrap a complete third-party tool to change its behaviour.
- Local-first: all state on the user's machine, no third-party telemetry. Outbound calls only to providers and GitHub with the user's own credentials.
- macOS first (iTerm2, tmux, Keychain); Linux should not be ruled out by design.
- Adopt, don't require: a session started anywhere must show up without being relaunched. Launching from the console is a convenience, not the entry point.
- Read-only on agent data: never modify `~/.claude` transcripts or provider config. Writes are limited to the console's own store and its hook scripts.

## Domain model

The project is a user-owned grouping over workspaces; everything else (sessions, usage, issues) is discovered and attached to it by path or repo.

| Entity | Key fields | Source of truth |
| --- | --- | --- |
| Account | provider, plan, config dir, credential reference | Console config; credentials stay in Keychain or the provider's own store |
| Project | name, status, repos, notes | Console store (user-defined) |
| Workspace | path, repo, branch, worktree flag | Discovered from session cwd and `git` |
| Session | provider session id, account, workspace, surface, state, model | Hooks, transcripts, process table |
| Agent | parent session, kind (subagent, teammate), task | Hook events, transcript |
| Task | title, state, session | Agent task lists via hooks and transcript |
| Issue / PR | number, state, checks, review state | GitHub API (later GitLab, Linear) |
| Artifact | kind (file, PR, published page), link | Transcript tool calls, git, links pasted by user |
| Usage sample | time, session, input / output / cache tokens, cost estimate | Transcript `usage` records, OTel metrics |
| Limit snapshot | account, window (5-hour, weekly), utilisation, reset time | Provider usage endpoint |

One session belongs to exactly one account and one workspace. A workspace belongs to at most one project; unassigned workspaces land in an inbox for the user to file.

### Project lifecycle (draft semantics)

Only *progressing* is derived; the others are set by the user, with the console suggesting changes it can detect.

| Status | Meaning | Set by | Hint the console raises |
| --- | --- | --- | --- |
| Pending | Exists, no plan or work yet | User on creation | None |
| Planned | Plan, issues or tasks exist; no session active | User | Open issues or a plan file, no session in 24 h |
| Progressing | At least one session working or waiting for input | Derived | None |
| Parked | Deliberately stopped, resumable | User, or the Park control | Progressing with no activity for N days |
| Complete | Done; kept for history | User | All linked issues closed and PRs merged |

Session state is separate and fully derived: *working*, *waiting for input*, *idle*, *ended*.

## Architecture

One local daemon ingests events through documented interfaces, correlates them into projects, and sends control back through a single dispatcher; the UI is a thin client over its API.

```mermaid
flowchart TB
    sessions["Agent sessions<br/>Adopted: terminal, tmux, iTerm2, Remote Control<br/>Managed: Agent SDK, ACP, Codex app-server"]
    external["External services<br/>GitHub API, provider usage endpoints"]

    subgraph daemon["Console daemon on localhost"]
        hooks["Hook receiver<br/>session events"]
        otlp["OTLP receiver<br/>tokens, cost"]
        jsonl["JSONL tailer<br/>backfill"]
        adapters["Provider adapters<br/>limits, GitHub, trackers"]
        correlator["Correlator<br/>joins on session id; maps cwd to workspace and project"]
        store["SQLite store<br/>metadata and counts, no transcript content"]
        api["Local API<br/>REST for actions, SSE for live updates"]
        dispatcher["Control dispatcher<br/>hook reply, keystrokes, SDK calls; PID to pane map"]
    end

    ui["Web UI<br/>React on localhost"]

    sessions -- hooks --> hooks
    sessions -- OTLP --> otlp
    sessions -- JSONL files --> jsonl
    external -- "usage, issues, PRs" --> adapters
    hooks --> correlator
    otlp --> correlator
    jsonl --> correlator
    correlator --> store
    adapters --> store
    store --> api
    api <--> ui
    api --> dispatcher
    dispatcher == "interrupt, stop, send" ==> sessions
```

Everything inside the daemon is a library call or a file read; no third-party tool runs as a dependency. The dispatcher path is the only way the console writes to a session.

## Session discovery and attachment

Sessions are found through three layered signals keyed on the provider session id: hooks push events, transcripts fill gaps and history, and the process table supplies a control handle.

The console handles two kinds of session:

- **Adopted**: started anywhere by the user (terminal, tmux, iTerm2, Remote Control). The console observes it and can steer it only through the mechanisms in the control plane section.
- **Managed**: launched by the console through an SDK. Full control, but only for sessions started this way.

### Signals

1. **Hooks (push, primary).** A user-level hooks block in `~/.claude/settings.json` reports to the local daemon. Every event carries `session_id`, `transcript_path`, `cwd` and `permission_mode` ([hooks reference](https://code.claude.com/docs/en/hooks)). HTTP hooks POST the event JSON directly; `SessionStart` accepts only command handlers, so it uses a small script that forwards to the daemon.
2. **Transcripts (pull, backfill).** Watch `~/.claude/projects/**/*.jsonl` for sessions that started before the hooks were installed, and for history. The file name is the session id, so the two sources join without guessing.
3. **Process table (control handle).** Map each `claude` process to its session, tty and multiplexer pane. The hook command script reports its ancestor `claude` PID, which ties a session id to a process without heuristics.

### Events used

| Hook event | What the console learns |
| --- | --- |
| `SessionStart` (startup, resume, fork) | New or resumed session, model, cwd, PID |
| `UserPromptSubmit` | Session is working |
| `Stop`, `StopFailure` | Turn finished, or ended on an API error |
| `Notification` (`permission_prompt`, `idle_prompt`) | Session is waiting for the user |
| `SubagentStart`, `SubagentStop`, `TeammateIdle` | Agents inside the session |
| `TaskCreated`, `TaskCompleted` | Task list changes |
| `CwdChanged`, `WorktreeCreate` | Workspace changes |
| `PreToolUse`, `PostToolBatch` | Activity heartbeat; also the cooperative-stop point (see control plane) |
| `SessionEnd` | Session terminated, with reason |

### Mapping a session to a project

Resolve `cwd` to the git top-level and remote URL; match against the repos registered on each project. A worktree resolves to its main repo. An unmatched workspace goes to the inbox, and filing it once creates a rule so later sessions there are filed automatically.

### Surfaces and control handles

| Surface | How it is identified | Control handle |
| --- | --- | --- |
| tmux pane | PID's tty matched against `tmux list-panes -a` | `tmux send-keys` to the pane id |
| iTerm2 tab | tty matched through the iTerm2 Python API | iTerm2 API send-text |
| Plain terminal | PID and tty only | Signals and hooks only |
| Remote Control | Same local process; the browser is a view of it | As the underlying terminal, plus hooks |
| Managed (SDK) | Console holds the query object | SDK methods |

## Telemetry

Tokens come from two documented sources merged on `request_id`; plan limits come from a per-provider adapter, because no documented API exposes them.

### Token accounting

| Source | Latency | Gives | Notes |
| --- | --- | --- | --- |
| OpenTelemetry `claude_code.api_request` events | about 5 s (logs interval default) | Tokens by type, `cost_usd`, model, per request | Primary. Enabled with `CLAUDE_CODE_ENABLE_TELEMETRY=1` and an OTLP exporter pointed at the daemon |
| OpenTelemetry `claude_code.token.usage` / `cost.usage` metrics | 60 s default, lower with `OTEL_METRIC_EXPORT_INTERVAL` | Aggregates per `session.id`, model, agent attribution | Cross-check only |
| Transcript `usage` records | Seconds (file append) | Tokens per assistant message | Zero-config fallback and history; format is undocumented |

The telemetry variables go in the `env` block of the user-level settings so every session exports without per-shell setup. The daemon implements a minimal OTLP/HTTP JSON receiver rather than running a separate collector. Details: [monitoring docs](https://code.claude.com/docs/en/monitoring-usage).

Attribution runs request → session → workspace → project → account. Subagent and teammate usage stays under its parent session, with the agent id kept for drill-down. Cost on a subscription is API-equivalent and labelled as such; the real constraint is the plan window.

### Plan limits

Subscription limits are windows (a 5-hour session window and a weekly window for Claude), reported as utilisation and reset time. Community tools read them from an undocumented OAuth usage endpoint with the user's own token, which can change without notice. The design isolates this in a `LimitsProvider` adapter per provider that returns `unknown` on failure instead of guessing.

Derived on top: burn rate over the last 30 minutes, projected time to the window limit, and which projects consumed the window.

## Control plane

The uniform control path is the hook response: any hooked session can be halted at its next tool call or batch by returning `{"continue": false, "stopReason": …}`, regardless of where it runs. Faster, surface-specific paths are added on top where a handle exists.

### Operations

| Operation | Meaning | Native equivalent |
| --- | --- | --- |
| Interrupt | End the current turn, keep the session | Esc in the terminal; `interrupt()` in the SDK |
| Stop | End the session process | Exit, or SIGTERM |
| Park project | Stop every session in the project, record their ids, set status to Parked | None; console-level |
| Resume | Start a new turn in a recorded session | `claude --resume <id>`; `resume` option in the SDK |
| Send message | Deliver text to a session | Typing; `streamInput()` in the SDK |

Claude Code has no native pause. "Pause" in this design means interrupt or stop, then resume from the recorded session id; context is preserved by the transcript.

### Mechanism per surface

| Surface | Interrupt | Stop | Send message |
| --- | --- | --- | --- |
| Any hooked session | `continue: false` at next `PreToolUse` or `PostToolBatch` | Same, then SIGTERM if still alive | `additionalContext` on the next `PostToolUse` or `Stop` (mid-turn only) |
| tmux pane | `send-keys Escape` | `send-keys` exit, then SIGTERM | `send-keys -l` text, then Enter |
| iTerm2 tab | Python API: send Escape | Python API, then SIGTERM | Python API: send text |
| Managed (SDK) | `interrupt()` (streaming input mode only) | `close()` | `streamInput()` |

The hook path has bounded latency only while the agent is calling tools; a long model response finishes before the stop lands. The keystroke paths are immediate but depend on the terminal being in the expected state, so the daemon checks the session's last known state (working vs waiting) before sending keys.

### Safety rules

- Stop and Park ask for confirmation; Interrupt does not.
- Never send keystrokes to a pane whose session is waiting on a permission prompt; that could approve an action. Use the hook path or ask the user.
- If the last tool call was a `git` write in progress, delay SIGTERM until `PostToolUse` arrives or 30 s pass.
- Every control action is logged with time, session, mechanism and outcome.

## Integrations

Work items are pulled per registered repo and linked to sessions through the branch each workspace is on.

- **GitHub issues and PRs.** One GraphQL query per repo returns open issues, PRs, check status and review state. Poll with conditional requests (ETag); a 304 does not count against the rate limit. Webhooks would need a public endpoint and are out of scope for a local tool.
- **Linking.** A PR links to a session when its head branch equals the workspace branch. An issue links to a project by repo, optionally narrowed by a label or milestone set on the project.
- **Other trackers.** A `TrackerProvider` interface (list items, get item, link) keeps GitLab (relevant given the planned GitHub-to-GitLab mirrors), Linear and Jira as later adapters.
- **Tasks.** Built from `TaskCreated` / `TaskCompleted` hooks, with the transcript's task-tool calls as backfill.
- **Artifacts.** Files touched by `Write` / `Edit` tool calls (from `PostToolUse` input), PRs opened, plan files, and claude.ai artifact links found in assistant messages. Each is shown with the session that produced it.

## Multi-account and multi-provider

Each account is a separate config home, and each provider is an adapter implementing the same five capabilities; the core never branches on provider.

### Several subscriptions of one provider

Each Claude account lives in its own `CLAUDE_CONFIG_DIR` (own credentials, settings, transcripts). The console's account registry maps config directory to account, installs its hooks block in each, and reads each account's limits with that account's token. A shell alias or wrapper per account (`claude-work`, `claude-personal`) sets the variable; sessions then attribute themselves.

### Provider adapter interface

| Capability | Claude Code | Codex CLI | Gemini CLI |
| --- | --- | --- | --- |
| Discover sessions | Hooks + `~/.claude/projects` | User-level hooks in `~/.codex/hooks.json` ([docs](https://developers.openai.com/codex/config-advanced)) + rollouts in `$CODEX_HOME/sessions/YYYY/MM/DD/` | To verify |
| Token usage | OTel events + transcripts | Rollout token records | OTel (to verify) |
| Limits | Usage endpoint (undocumented) | To verify | To verify |
| Control adopted sessions | Hook response + keystrokes | Hook response (to verify) + keystrokes | Keystrokes |
| Managed sessions | Claude Agent SDK | `codex app-server` JSON-RPC ([docs](https://developers.openai.com/codex/app-server)) | ACP (native) |

Account separation for Codex uses `CODEX_HOME` the same way as `CLAUDE_CONFIG_DIR`. Usage is normalised to input, output, cache-read and cache-write tokens; limits are normalised to a list of windows, each with utilisation and reset time, because providers define different windows.

The extension needs no change to the domain model: `Account.provider` already exists, and sessions from any provider attach to the same projects.

## Build vs reuse

Write it in TypeScript on Node: the Claude Agent SDK, the ACP SDK and Octokit are all TypeScript-first, and the Codex app-server can generate TypeScript types for its own protocol.

### Libraries, SDKs and interfaces to use

| Need | Use | Why |
| --- | --- | --- |
| Managed Claude sessions | [`@anthropic-ai/claude-agent-sdk`](https://platform.claude.com/docs/en/agent-sdk/typescript) | `interrupt()`, `streamInput()`, `resume` in streaming input mode |
| Managed sessions, other providers | [`@agentclientprotocol/sdk`](https://agentclientprotocol.com/libraries/typescript.md) (`ClientSideConnection`) | One client protocol for Gemini (native) and adapters such as `claude-agent-acp` |
| Managed Codex sessions | `codex app-server` JSON-RPC, types from `generate-ts` | Documented protocol, typed per Codex version |
| Session events | Claude Code HTTP hooks, Codex hooks | Documented, push-based |
| Token telemetry | OTLP/HTTP JSON receiver in the daemon | Documented exporter; no collector process |
| GitHub | Octokit (GraphQL + REST) | Batching, conditional requests |
| File watching | `chokidar` | Transcript tailing across macOS and Linux |
| Store | SQLite (`better-sqlite3`) | Single file, local, fast enough for event volume |
| Daemon API | Fastify or Hono, Server-Sent Events to the UI | Small; SSE is enough for one-way live updates |
| Terminal control | tmux CLI; iTerm2 Python API | Stable, scriptable |
| UI | React web app on localhost | Can be wrapped later (Tauri, menu bar) without changes |

### Study, do not wrap

| Tool | What to take from it |
| --- | --- |
| claude-view, claude-code-session-tracker | Transcript parsing edge cases, session-state heuristics |
| CodexBar | Where each provider exposes limits, and how they fail |
| agentctl | Adapter model for adopting existing sessions |
| Kandev, Coral | Board and session UX, launch flows |

If the Kandev trial goes well, its board could replace this console's project view, and the console would shrink to the telemetry and control layer.

## UI

The home screen answers three questions in order: what needs me now, which projects are moving, and how much of each plan window is left.

1. **Needs you strip** (top). Sessions waiting on a permission or idle prompt, oldest first, each with a jump link to its pane, tab or Remote Control page.
2. **Limits header.** One gauge per account and window (5-hour, weekly), with burn rate and projected time to limit.
3. **Project board.** Grouped by status. Each card: session dots by state, tokens today, open PRs with check status, open issues, last activity.
4. **Project page.** Tabs for Sessions, Tasks, Issues, PRs, Artifacts and Usage. Controls sit on the session rows (Interrupt, Stop, Send) and in the header (Park, Resume).
5. **Inbox.** Workspaces not yet filed under a project.

macOS notifications fire for *waiting for input* and for a window crossing 80 %. Keyboard first: `j`/`k` through cards, `i` interrupt, `p` park, `g` jump to the session's surface.

## Security, privacy and failure modes

The console must never be the reason an agent stalls: every integration fails open, and nothing leaves the machine except calls the user already makes.

**Security**

- The daemon binds to `127.0.0.1` only. Hook requests carry a bearer token (passed through `allowedEnvVars`), so another local process cannot spoof events or trigger a stop.
- Provider tokens are read from Keychain or the provider's own store at call time and never persisted by the console. GitHub uses the `gh` token or a fine-grained token in Keychain.
- Remote access from a phone, if added, goes over Tailscale; no public listener.

**Privacy**

- Store metadata and counts, not transcript content. Prompt and response logging in OTel stays off (the default redacts them).
- Tool inputs are read only to extract file paths for the artifact list.

**Failure modes**

| Failure | Effect | Handling |
| --- | --- | --- |
| Daemon down | Hooks fail | HTTP hook errors are non-blocking by default; never set `onFailure: block`. Backfill from transcripts on restart |
| Slow hook handler | Agent waits on every tool call | Handlers acknowledge in under 50 ms and process asynchronously |
| Transcript format changes | Parser errors | Version-tagged parsers; OTel and hooks remain the primary path |
| Limits endpoint changes | Gauges blank | Adapter returns `unknown`; UI says so |
| Keystrokes hit the wrong state | Unintended input | State check before sending; never send to a permission prompt |

## Phased delivery

Ship read-only first; control comes only after the console has proven it sees sessions correctly. Each phase ends on an exit criterion, not a feature list.

1. **Spike.** Hooks to daemon, transcript tail, a CLI listing sessions with state and tokens.
   - Exit: every running session appears with the correct state within 2 s of a change.
2. **Read-only console.** Projects and workspace mapping, board, session states, token attribution, limits gauges, GitHub issues and PRs.
   - Exit: one week of daily use without switching tabs to check on a project.
3. **Control.** Cooperative stop through hooks, interrupt and stop through tmux and iTerm2, Park and Resume, Send message.
   - Exit: park and resume a project without touching a terminal, with no misdirected keystrokes.
4. **Managed sessions.** Launch from the console with the Claude Agent SDK.
   - Exit: a managed session and an adopted one are indistinguishable in the UI except for richer controls.
5. **Multi-account and multi-provider.** Second Claude config directory, then Codex and Gemini adapters.
   - Exit: two accounts' windows and sessions in one view, with correct attribution.
6. **Polish.** Menu bar, notifications, phone access over Tailscale.

## Open questions and risks

**Open questions**

- [ ] Project status semantics: confirm the five states and which transitions the console may suggest.
- [ ] Devin: which product, and does it run Claude Code underneath? This decides whether it is a surface or a provider adapter.
- [ ] Remote Control: can the session's Remote Control URL be read locally, so the console can link to it?
- [ ] Is interrupt-then-resume an acceptable meaning for "pause", or is a true hold (block the next prompt) needed?
- [ ] Gemini CLI: session discovery, telemetry and limits sources need verifying.
- [ ] Outcome of the Kandev trial: replace the project view, or build it.

**Risks**

| Risk | Likelihood | Mitigation |
| --- | --- | --- |
| Undocumented limits endpoint changes or is restricted | Medium | Isolated adapter; show `unknown`; check provider terms before relying on it |
| Transcript format changes between Claude Code versions | Medium | OTel and hooks as primary; parser tests against recorded fixtures |
| User-level hooks interact with project hooks | Low | Console hooks are observe-only except the stop response; test with each project's settings |
| Running several subscriptions conflicts with a provider's terms | Unknown | Check each provider's terms before phase 5 |
| Scope creep into orchestration | High | Non-goals section; the console observes and steers, it does not assign work |

## Changes since the draft

What was found while building, release by release. The text above is the draft as it was.

### 0.1.0

- **`WorktreeCreate` is not hooked.** A hook on that event replaces Claude Code's own git command. `CwdChanged` shows the new directory.
- **`PostToolBatch` in place of `PostToolUse`.** It carries the same calls in one event, and is the only sign that no permission prompt of the batch is still open.
- **`SessionStart` and `SessionEnd` go through a script.** `SessionStart` takes no HTTP hook; an HTTP hook that fails on `SessionEnd` prints an error.
- **The hooks have their own token**, good only for sending events. It sits in the settings' `env`, where the agent can read it.
- **Claude Code's process files are a fourth signal.** `~/.claude/sessions/<pid>.json` names the session, process and status of each running `claude`. It is undocumented, so it only adds to the others. It replaces guessing from the process table for sessions older than the hooks, and shows a prompt being answered, which no hook does.
- **No `chokidar`.** Node's recursive `fs.watch`, with a walk every few seconds for what it misses, is enough.

### 0.2.0

- **Limits come from the status line first.** Claude Code hands the plan's windows to its status line, which is documented, so no credentials are read and nobody is asked. The undocumented endpoint is a second source, off by default.
- **The browser signs in with a one-time link** and a cookie, so the token shows in no URL. With the cookie a request must also come from the daemon's own pages: browsers count every port of `127.0.0.1` as one site.
- **A session belongs to the repository it started in.** Following every `cd` would move it, and its usage, whenever it looks into another repository.
- **The cost is never estimated.** Telemetry tells it per request; a sum with gaps is marked as the least it can be. OpenTelemetry's metrics are not received: they are sums of the same counts.
- **GitHub is asked with two plain requests**, a conditional one for changes and one GraphQL query for the whole, without Octokit. GitHub does not count finishing checks as a change, so while any run the whole is asked for each time.
- **Remote Control pages can be linked to** (an open question above): the process files name them.

### 0.3.0

- **Keys need a fresh word from the process itself.** The last known state, as drafted, can be wrong exactly when it matters: no hook tells that a prompt was approved, or that Escape was pressed. So right before each key the process file is read, and the screen too.
- **An interrupt waits for the session's own hook event.** Answered to a subagent's event, `continue: false` ends that subagent alone. After such a reply Claude Code sends no `Stop` event.
- **At `PreToolUse` the reply also denies the call.** `continue: false` alone still lets it run.
- **No exit keys.** SIGTERM closes a session cleanly wherever it runs, and it can be resumed.
- **Git is looked for among the processes** below the session, instead of waiting for `PostToolUse`. That covers git run by scripts and needs no hooks.
- **iTerm2 is reached through AppleScript**, not its Python API, which has to be installed and turned on.

### 0.4.0

- **Managed sessions need answers, not only controls.** Without a terminal, permission prompts have to come to the console. They are shown whole and answered one at a time, by id, through the SDK's own callback.
- **The user's own `claude` runs them**, so all sessions are of one version and one sign-in. The copy the SDK brings is a fallback.
- **No default for the permission mode**, and `bypassPermissions` is not offered.

### 0.5.0

- **The adapter interface has the five capabilities, and each can be missing.** A test holds that nothing outside `src/providers/` names a provider.
- **Codex's rollouts have the plan's limits**, marked *to verify* above: they come with every reply. They do not have approvals or the process, so its sessions cannot be controlled through them.
- **Gemini CLI is read too**, see [what can be had of it](providers/gemini.md). Its limits are in memory alone.
- **An account's sign-in is never used for another.** Where a directory's own cannot be found, its limits are unknown.

### 0.6.0

- **The phone can only look**, unless the user lets it do more, and it has a sign-in of its own. Being in the tailnet is not enough.
- **The tailnet's address range is not proof of Tailscale**: some internet providers use it too. The interface has to fit as well.
- **No menu bar app.** `fleet menubar` prints for SwiftBar and xbar. Whether there should be an app is still open.
- **A question answered within five seconds is not notified of.** The user is right there.

## Sources

- [Claude Code hooks reference](https://code.claude.com/docs/en/hooks)
- [Claude Code monitoring (OpenTelemetry)](https://code.claude.com/docs/en/monitoring-usage)
- [Claude Agent SDK, streaming input](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode)
- [Agent Client Protocol, TypeScript library](https://agentclientprotocol.com/libraries/typescript.md)
- [Codex app-server](https://developers.openai.com/codex/app-server)
- [Codex advanced configuration (hooks)](https://developers.openai.com/codex/config-advanced)
- [agentctl](https://github.com/OrgLoop/agentctl)
- [CodexBar](https://github.com/steipete/CodexBar)
- [Kandev](https://github.com/kdlbs/kandev)
