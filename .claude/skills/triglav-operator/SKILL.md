---
name: triglav-operator
description: How the Operator (the read-only Claude Code chat in the dashboard) works - its process on the host runner, per-chat token, read-only tool allow-list, the triglav and host MCP servers, propose_* actions with Client Confirm, chat commands and events. Load before changing src/chat.ts, src/operator.ts, src/operator-actions.ts, scripts/operator.ts, scripts/operator-host-tools.ts, scripts/operator-host-mcp.ts, the Operator page, or adding an Operator action or host tool.
---

# The Operator

Verified against the code on 2026-12-15 (the Architect's idle compaction, the `compacted` event); before that on 2026-12-07 (turn bookkeeping, folded messages); before that on 2026-12-03 (suggest_replies for the Operator, replies kept across a wake); before that on 2026-11-20 (the chat queue module `src/chat-queue.ts`, chat images, the strict Operator schema); before that on 2026-11-17 (chat kinds); before that on 2026-11-12 (facts moved from AGENTS.md); before that on 2026-10-15. If you find this out of date, fix it in the same PR. The invariants are in AGENTS.md ("The Operator asks, the Client decides"); this is the map.

## Pieces

| Piece | File | Role |
| --- | --- | --- |
| Chat store + commands | `src/chat.ts` | `chats`, `chat_messages`, `chat_commands`, `chat_actions`; `createChat`, `sendChatMessage`, `stopChat`; `issueChatToken`, `revokeChatToken`, `chatByToken`; `nextCommand` (long poll); `resetChatStates`; `ingestChatEvents` |
| Chat queue + stream | `src/chat-queue.ts` | `ChatEvent`; the live hub `publish`/`subscribe` (SSE); `publishReplies`; `queueSend`, the one way a 'send' command is queued (in the caller's transaction; it clears the replies only for a Client message). A leaf module: it imports only types from `chat.ts` |
| Operator tools (server) | `src/operator.ts` | `buildOperatorServer(ctx, chatId)`: read tools `overview`, `list_agents`, `get_agent`, `list_jobs`, `get_job`, `client_decisions`, `launches`, `usage`, plus one `propose_<kind>` per entry of `ACTIONS` |
| Actions | `src/operator-actions.ts` | `ACTIONS` map, `proposeAction`, `decideAction`, `finishHostAction`, `expireHostActions` |
| Host process | `scripts/operator.ts` | `OperatorChats`: one `claude -p` per chat, `operatorArgs`, `operatorMcpConfig`, `translate` of stream-json |
| Host tools | `scripts/operator-host-tools.ts`, `scripts/operator-host-mcp.ts` | stdio MCP server `host` with fixed commands: `agents`, `logs`, `compose_ps`, `compose_logs`, `git_status`, `git_log` |
| Routes | `src/server.ts` | `/api/chats*` (Client, Operator chats only), `/api/architect-chats/:id*` (Client, Architect chats only), `/api/runner/chat/*` (runner key), `/operator/mcp` (chat token) |

## Chat kinds

`chats.kind` is `operator` or `architect` (migration 052). The same tables, commands, token and process manager serve both. `listChats` lists Operator chats only; `getChat`, `sendChatMessage` and `stopChat` take the kind of the route prefix and refuse a chat of the other kind (`assertChatKind` also guards the action route); `chatByToken(ctx, token, kind)` matches the kind, so one kind's token never opens the other's MCP route. Every 'send' is queued through `queueSend`, which clears the suggested replies of either chat kind only for a Client message (one with a message id); a wake or a `notifyOperator` notice leaves them (D10, see `triglav-initiatives`). The Operator has a `suggest_replies` tool (`buildOperatorServer`, own chat from the token closure, refused unless kind `operator`; checks in `src/chat-replies.ts`), and `OperatorChats` keeps a FIFO `turns` of `from_client` flags to send `replies_clear` at a turn end only while a Client message waits. `nextCommand` adds `chat_kind: 'architect'` and the start payload for an Architect chat (read before the command is marked taken, so a failed read leaves it queued), and `OperatorChats.start` builds that process with `architectArgs`, not `operatorArgs`. Actions come from `actionsFor(kind)`: `ACTIONS` for the Operator, `ARCHITECT_ACTIONS` for an Architect. The Architect is described in `triglav-initiatives`. Images are Architect-only: `sendChatMessage` refuses them for an Operator chat, `chatText` is `.strict()` on the Operator route, and `checkedImages` in `scripts/operator.ts` checks them again on the runner, which writes them as base64 image blocks before the text in one stream-json user message (`deliver`). Chat images are described in `triglav-initiatives`. Turn bookkeeping (PRM-B500B0, D12): Claude Code starts every turn with a `system init` and answers messages that arrived together with one `result` (probes on 2.1.335 and 2.1.337: 3 messages written 0.3 s apart gave 2 results; the first turn answered the first message and the second turn the other two, even when all three were written before the first init was read; a message written mid-turn gets its own turn; the next init comes about 0.1 s after a result; `result` has no count). So `chat.consumed = chat.turns.length` at each `init` is an upper bound (null when no init was seen: a result then answers one). A `turn_end` removes `consumed ?? 1` entries (kept in `chat.dropped`) and always starts `armSettle`: after `SETTLE_MS` (3 s; `settleMs` option) with no `init` it drops whatever is still pending (a message Claude Code absorbed into the turn that ran, which would otherwise leave the chat `working` for good), says `idle` and starts the idle timer, or with a `restartAfter` mark stops the process (after up to 9 more pauses while messages are pending, so a late turn is not cut). An `init` in that pause or while `running` cancels it. An `init` with nothing pending (`consumed` 0: the earlier turn end removed a message that was not answered) says `working` again, removes nothing at its result, and sends `replies_clear` when `dropped` after its first entry holds a Client message (the turn that ended answered at least the first). `busy()` (turns, `running` or the pause) decides whether a `restart` message stops the process at once. Residual: the `dropped` clear runs only at an `init` with nothing pending, so a message written between that turn end and the next init hides it (a true fold cannot be told apart, and a wake must not clear); a Client message lost in a late init race with nothing dropped gets no `replies_clear`; an `init` later than the pause gets an early idle that the init undoes.

## Flow

1. Client posts to `/api/chats/:id/messages` -> a `send` row in `chat_commands`.
2. The runner's long poll (`/api/runner/chat/next`, 20 s) takes it. `OperatorChats.handle` starts a process if none runs: asks `/api/runner/chat/:id/token` for a fresh token, writes the MCP config to a private file, spawns `claude` with `staffStartEnv`, and writes the message to its stdin as stream-json.
3. The process's stream is translated (`translate`) into events and posted to `/api/runner/chat/:id/events`, batched (text deltas 80 ms).
4. After 20 idle minutes (`IDLE_MS`) the process ends; an Architect's after 55 (`ARCHITECT_IDLE_MS`). The next message resumes the same conversation (`session_id`). An idle Architect whose last model call read at least `COMPACT_MIN_TOKENS` (100k, from the `usage` of its `assistant` lines, `translate` gives a `context` event the runner keeps) gets `/compact` written as a user message `COMPACT_AFTER_MS` (50 min) after its last turn, inside the one-hour prompt cache, so the next wake writes about 40k tokens to the cache instead of the whole conversation (`compactIdle`; probe on Claude Code 2.1.347: `/compact` over stream-json prints `system status compacting`, a `compact_boundary` with `compact_metadata.post_tokens`, then an `init` and a `result` like a turn). Its `turns` entry is not the Client's, so it clears no replies, and the room stays idle. Any message first cancels it. A `compact_boundary` (idle or automatic) makes the runner rewrite the process's epoch file (`ARCHITECT_HOST_EPOCH` in the host server's environment, a private file) and post a `compacted` event, which `ingestChatEvents` turns into `forgetArchitectReads` (see `triglav-initiatives`, Token cost). Deploy the server before the runner: an older server rejects the whole batch that carries `compacted`.
5. Process end: config file removed, token revoked (`revokeChatToken` clears the hash only if it is still that token). Runner shutdown stops the processes first (`OperatorChats.shutdown`, up to 3 s). A killed runner leaves tokens; `resetChatStates` clears them on the next `hello`.

## Read-only guarantee

- `--permission-mode dontAsk`, `--tools Read,Grep,Glob`, `--allowedTools` = `OPERATOR_TOOLS` (`Read, Grep, Glob, mcp__triglav, mcp__host`), `--strict-mcp-config`.
- **No Bash.** A read-only-looking prefix is not read-only (`git log --output=FILE`). A host command it needs becomes a `HOST_TOOLS` entry with a fixed argv, a `.strict()` zod schema, and values limited to a short id, an enum or a bounded number. Never add a tool that takes options or a command string.
- `claude -p --bare` fails with "Not logged in" (it skips the OAuth login), so the Operator does not use it. `--permission-mode dontAsk` with `--allowedTools` runs an allowed command and denies every other tool (verified 2026-10-11). In `--output-format stream-json` a `rate_limit_event` carries `unifiedWindows.five_hour.utilization` and `seven_day`; the scale (a fraction) is an assumption, see `translate()` in `scripts/operator.ts`.
- A long poll must stop when its client hangs up (`nextCommand` in `src/chat.ts`): a restarted runner would otherwise lose the message the dead poll took.
- The token never appears in argv. The config is a 0600 file in a 0700 directory.
- `/operator/mcp` is reachable only with a chat token. Never expose it through `/mcp`, which agents can reach.

## Adding an action

1. Add an entry to `ACTIONS` in `src/operator-actions.ts`: `description`, zod `schema`, `describe(ctx, args)` and `run(ctx, args)`.
2. `describe` writes the card text **from the database** (use `jobRow`/`agentRow`), never from the model's words. The schema is parsed when proposed and again when run.
3. `run` does exactly what the matching dashboard button does. A tool `propose_<kind>` appears automatically in `src/operator.ts`.
4. If it must run on the machine, give `host: (args) => ({...})` instead of `run`; `decideAction` then inserts a `host` chat command, and `OperatorChats.host` in `scripts/operator.ts` runs it from a fixed list (today only `stop_session`, checking `ACTION_ID` and `SHORT_SESSION`). Extend that list and its validation too.
5. Update `OPERATOR_PROMPT` if the Operator needs guidance, and the Operator section of `web/src/user-guide.md`.

Behaviours already in place: max 10 pending cards per chat, a card expires after 30 min, a host action unanswered for 2 min fails (`expireHostActions`), a second click does nothing (state moves in one locked step), a denied request is reported to the Operator with "do not ask again".

## Settings

`ORCH_OPERATOR_MODEL` (default `claude-sonnet-5-5`) and `ORCH_OPERATOR_EFFORT` (default `medium`) in the runner's environment. `ORCH_CLAUDE_BIN` replaces the binary and `ORCH_RUNNER_CHAT_ONLY=1` makes the runner serve only the Operator; both are for tests.

## Tests

`test/chat.test.ts`, `test/operator-actions.test.ts`, `test/operator-host.test.ts`, `test/operator-runner.test.ts`, `test/chat-token-migration.test.ts`.
