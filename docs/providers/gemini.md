# Gemini CLI: what the console can have of it

Read off Gemini CLI 0.73.0 (2026-12-08, commit `749d4f22`), its source and its documentation, on 2026-12-10. The CLI was not installed on the machine this was written on, so **nothing here was seen at work**: no real session file, no real telemetry. Paths below are in [its repository](https://github.com/google-gemini/gemini-cli), where `core/` stands for `packages/core/src/` and `cli/` for `packages/cli/src/`.

| Capability | Where it is | What the adapter does |
| --- | --- | --- |
| Sessions | Chat files on disk, written as the session goes | Reads them |
| Token use | In the same files, per reply | Reads it |
| Limits | In the CLI's memory only | Unknown |
| Control of sessions started elsewhere | Hooks, commands only | Nothing yet |
| Sessions of the console's own | ACP, `gemini --acp` | Nothing yet |

## Sessions and tokens

- A session is `~/.gemini/tmp/<project>/chats/session-<time>-<first 8 of id>.jsonl`, and a subagent's is `chats/<session id>/<agent id>.jsonl` (`core/services/chatRecordingService.ts:796-840`). Each record is appended at once (`:959-989`). Versions before 0.39.0 wrote one JSON object instead; the adapter does not read those.
- `<project>` is a short name of the project's directory. The file `.project_root` beside `chats` has the whole path (`core/config/storage.ts:289-296`). The chat itself does not say where it ran.
- The first line has `sessionId` and `startTime`. The others are messages, or changes to what was written (`$set`, `$patch`, `$rewindTo`). A message that changes is written again under the same id, and the last one counts (`core/services/chatRecordingTypes.ts:19-165`).
- A reply's `tokens` are `input`, `output`, `cached`, `thoughts`, `tool` and `total`. `input` includes `cached` (`core/telemetry/uiTelemetry.ts:237-246`). The adapter keeps cached tokens apart, counts thoughts as output, and counts tool tokens as input.
- A reply that calls no tool is taken for the end of the turn. The files do not say when the CLI waits for an approval, so such a session shows as working.
- Chats are deleted after 30 days unless told otherwise. Under macOS Seatbelt the CLI writes to `~/.cache/.gemini` (`core/config/storage.ts:92-108`); add that as an account of its own.

## Accounts

`GEMINI_CLI_HOME` takes the place of the home directory, and `.gemini` is made inside it (`core/utils/paths.ts:22-28`). Settings, sign-in and chats move along. An account's directory is the `.gemini` in it.

## Limits

`/stats model` shows the share used and the time of the reset. The CLI asks for them while it runs (`retrieveUserQuota`) and keeps them in memory (`core/config/config.ts:2330-2421`). A search found no place where they are written to disk or sent with telemetry. The adapter therefore says *unknown*.

## Control

- **Hooks** are on by default and set in `settings.json` (`docs/hooks`). Events are `BeforeTool`, `AfterTool`, `BeforeAgent`, `AfterAgent`, `Notification`, `SessionStart`, `SessionEnd` and others, each with `session_id`, `transcript_path` and `cwd`. A reply can end the turn (`continue: false`) and, at some events, add context.
- Only commands can be hooks, not HTTP. Any exit code but 0 and 1 denies the call when the output is plain text (`core/hooks/hookRunner.ts:537-559`), so a script that forwards events has to end with 0 whatever happens, as the one for Claude Code does.
- This is the way to state changes at once, to seeing approvals, and to interrupting. It should be built and tried with the CLI at hand.

## Telemetry

`telemetry.otlpProtocol: "http"` sends log events as JSON to `<endpoint>/v1/logs`, and `gemini_cli.api_response` has the token counts. It has no request id (`core/telemetry/types.ts:700-734`), so a request could not be matched with the one in the chat file and would count twice. The adapter does not use it.

## Taking up a session

`gemini --resume <whole session id>`, in the project's directory (`docs/cli/session-management.md`).
