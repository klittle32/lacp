# Letta background workers as ACP child sessions (for lacp #17)

Date: 2026-12-14. Research and a recommendation. Nothing in lacp changed: it sends no `subagent_update`, no
`session_message` and no update under a second session id, to any client.

## Sources and method

- **Run** means seen on raw App Server frames of Letta Code 0.34.98 (`letta --backend local server --listen`), in a
  throwaway home, with a scripted OpenAI-compatible model that makes the agent call the tools named below. One
  conversation per run, 23 runs. `/reflect` was also run on the deterministic backend.
- **Read** means read in the installed package: `letta.js` (the bundle, not minified) and
  `dist/types/types/{protocol_v2,subagent-protocol,background-process-protocol}.d.ts`. Module names below are the
  bundle's `// src/...` markers.
- ACP: `schemas/acp/v2/schema.json` and `docs/protocol/v2/subagents.mdx` at `6cfd016` (the page `upstream.md` says
  it did not read).
- Zed: `crates/agent_servers/src/acp.rs`, `acp/v2.rs` and `crates/acp_thread/src/acp_thread.rs` at `3c13985`,
  fetched and read, not built. T3 Code: only what `t3.md` records. No client was run.
- Fixtures: `test/fixtures/subagent-frames/*.json`, made with `npm run capture:frames` from the runs. The sanitizer
  redacts every text, so `subagent_type`, `launch_tool`, a worker's `error` and the report's wording are quoted
  here from the raw runs. `test/subagent-frames.test.ts` holds the facts the fixtures can show and what lacp
  sends for them today.

## 1. Kinds of background work

| Kind                                  | Started by                            | In `update_subagent_state`                                                                                | Own conversation                                                  | How known |
| ------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | --------- |
| Forked worker (the default)           | the model's `Agent` tool              | `subagent_type: "Fork"`, `launch_tool: "dispatch"`, `is_background: true`, `tool_call_id`, no `silent`    | yes, on the **parent's own agent**, `hidden: true`                | run       |
| Fresh worker                          | `Agent` with `fork_context: false`    | `subagent_type: "General-purpose"`, the rest as above, plus `model`                                       | conversation `default` of a **new agent** that `agent_list` omits | run       |
| Preset worker (`recall`, …)           | `Agent` with `subagent_type`          | `subagent_type: "Recall"`, the rest as a forked worker                                                    | yes, hidden, on the parent's agent (it failed at once in the run) | run       |
| Reflection, `/dream`                  | Letta itself, or `/reflect`, `/dream` | `subagent_type: "Reflection"`, `silent: true`, `is_background: true`, no `tool_call_id`, no `launch_tool` | conversation `default` of its own agent                           | run       |
| Memory repair, reflection merge       | Letta itself                          | `silentCompletion: true` in the source, so `silent: true`                                                 | not determined                                                    | read      |
| Background shell command              | `Bash` with `run_in_background`       | none. `update_device_status.background_processes`, `kind: "bash"`, `process_id: "bash_1"`                 | no                                                                | run       |
| Monitor, workflow                     | `Monitor`, `Workflow`                 | none. `background_processes`, `kind: "monitor"` / `"workflow"`                                            | no (a workflow's agents were not run)                             | read      |
| Handoff to another harness or machine | `Handoff`                             | not determined (the source handles external coding agent ids here)                                        | not determined                                                    | read      |

What identifies a worker (run): `subagent_id` (`subagent-<epoch ms>-<n>`, per App Server process, gone 30 seconds
after the worker ends), `agent_id` and `conversation_id` (both `null` while `pending`), `tool_call_id` (the parent's
`Agent` call), `parent_agent_id`, `parent_conversation_id`. `update_device_status.background_processes` lists the
same worker as `{ kind: "agent_task", process_id: "task_1", subagent_id }`; `task_1` is the id in the report and the
one the model's `TaskStop` takes. Task ids count per process: a worker that starts a worker also gets `task_1`.

- **`is_background` is always true** (read: every launch goes through `spawnBackgroundSubagentTask`, which registers
  with `true`). The `Agent` tool has no foreground mode: its call returns "Task running in background with task
  ID: …" at once. Letta Code 0.34.98 offers the model `Agent`, `Handoff`, `Workflow`, `SendAgentMessage`,
  `ListAgents` and `TaskStop`; there is no `Task` and no `Dispatch` tool in the default toolset (run).
- **A forked worker is not another agent.** Two forked workers and their parent share one `agent_id` (run,
  `two-workers`). Only the conversation tells them apart.
- **Listing.** `conversation_list` leaves a worker's conversation out. With `query.include_hidden: true` it is
  listed, `hidden: true`, with the `Agent` call's `description` as `summary` (run). `query.hidden: true` does not
  list it. The conversation has no field that names its parent.
- **Reading.** `conversation_messages_list` reads a worker's conversation by id. A forked one **begins with a copy
  of the parent's history** (new message ids), then a user message that opens with a `<system-reminder>` ("This
  message is from agent …, conversation …" and "You have been forked …") before the prompt, then the worker's own
  rows (run). A fresh worker's is read as `conversation_id: "default"` with `query.agent_id` (run).
- **Opening and prompting.** `runtime_start` on a worker's conversation succeeds, and an `input` there runs an
  ordinary turn with its own `turn_finished` (run, after the worker had ended). Not run: prompting a worker that is
  still working.
- **A worker is a separate OS process** (run: its tool returns name another `/tmp/letta-background-<pid>-…`
  directory than the parent's; and see restart below).

## 2. Lifecycle

All on the **parent's** runtime; no frame is ever addressed to a worker's conversation (run, every case).

1. Start: `update_subagent_state` with the worker `pending` (no ids), then `running` with `agent_id` and
   `conversation_id`, between the `Agent` call's `client_tool_start` and `client_tool_end`. Then the call's
   `tool_return_message` (the launch receipt) and `update_device_status` with the `agent_task`.
2. Progress: `stream_delta` with `subagent_id` for the worker's assistant messages, `tool_call_message` and
   `tool_return_message`, and `update_subagent_state` with its `tool_calls` growing. The delta's `conversation_id`
   is the worker's; its `run_id` counts per conversation, so `local-run-1` is a run of the parent and of every
   worker. A worker's turn has a `stop_reason` delta and **no `turn_finished`**.
3. End: `update_subagent_state` with `completed`, or `error` and an `error` text. 0.34.98 sends this after the
   parent's turn has ended too (every run). `docs/architecture.md` and `Frames.ts` say Letta may never send it; that
   was 0.34.15.
4. Report: `update_queue` with a `task_notification` item, a `user_message` delta holding
   `<task-notification>…<status>completed|failed|stopped</status>…<result>subagent_type=fork subagent_id=…
   subagent_status=success|error agent_id=… conversation_id=…` and the worker's last message, then a turn of the
   parent with its own `run_id` and `turn_finished`. One turn per report. A report that arrives while a user's turn
   runs waits in the queue and runs after it (`late-completion`).
5. Relation to the parent's runs: the parent's turn ends as soon as the launch receipt is answered. Nothing ties
   the report turn to the turn that started the worker except the ids in the report text.

What ends a worker, and what does not (run unless marked):

- **`abort_message` on the parent** cancels the parent's turn (`turn_finished`, `cancelled`) and nothing else. The
  worker runs on, ends `completed`, and its report runs a turn nobody asked for (`parent-cancelled`).
- **Closing the socket.** The worker finished and the parent's report turn ran with no controller attached; both
  are in the stored history. A later `runtime_start` showed the worker `completed` (within the 30 seconds).
- **Killing the App Server** (SIGTERM) while a worker ran: the worker's conversation still got its answer, so the
  process outlived the server. The new server reports no subagents, queues no report and runs no turn. The parent
  never learns the result.
- **The model's `TaskStop`**: `error`, "Interrupted by user", then a report with `<status>stopped</status>` and a
  turn.
- **`subagent_stop { runtime, agent_id }` from the controller** (`subagent-stop`, run four times):
  - It takes an **agent id**, not a subagent id. Read: `findOwnedTask` takes the subagents with that `agent_id`
    under this parent and stops the last one still running. With two forked workers it stopped the second; the
    command cannot name the first.
  - Answer: `subagent_stop_response { success: true, stopped: true, cleanup_confirmed: true }` after one
    `update_subagent_state` with the worker `error`, "Interrupted by user". A second stop answers the same. An
    unknown id answers `success: false`, "Subagent … was not found on this computer".
  - **No report follows, for any worker.** The stopped worker queues no `task_notification`, and the parent model
    is never told. The surviving worker of the same conversation ended `completed` and its report was **not
    delivered either**, not after 30 seconds and not with the next prompt. Same with a fresh worker stopped by its
    own agent id while a forked one ran. The cause was not determined (`task_stop` calls
    `stopConversationBackground` and `cancelConversationWakes` for the stopped worker's scope).
  - With `conversation` set (it must equal `runtime`) the answer was `stopped: true` and **both workers ran on**;
    one reported as usual.
  - `worker_session_id` was not run (read: for workers registered by another listener).
- `subagent_message` (steer a worker) and `read_subagent_events` (a worker's event log by `subagent_id`) exist
  (read) and were not run.

## 3. What must stay invisible

Reflection and memory work carry `silent: true` in `update_subagent_state` (run for reflection; read for memory
repair and the reflection merge, which set `silentCompletion`). It is reliable from frames alone, and it is what
lacp tests today (`Frames.onSubagentState`). Three more signs agree in every run: no `tool_call_id`, no
`launch_tool`, and Letta sends none of a silent subagent's stream (read: `if (subagent?.silent === true) return`).
Its end is a `user_message` delta with a `<task-notification>` that has a `<summary>` and a
`<reflection-agent-id>`, with no queue item and no turn; lacp strips it.

A rule for anything new: expose a worker only when it is not silent **and** its `tool_call_id` is a tool call lacp
showed in the parent. That excludes whatever the user did not start, including kinds Letta adds later.

## 4. Nesting and concurrency

- Several workers run at once (run: two, with their `pending` and `running` states interleaved in one snapshot).
- A worker can start a worker: it has the parent's toolset, `Agent` included (run). The inner worker ran to its
  answer in a third hidden conversation.
- **The frames do not carry the tree.** The root's runtime saw the outer worker's `Agent` call
  (`tool_call_message` under its `subagent_id`) and its receipt text, and never a state or a stream of the inner
  worker: snapshots are grouped by owner, and the inner one's owner is the outer worker's conversation, which has
  no runtime. The outer worker ended without waiting, and the inner worker's report reached nobody (the outer
  conversation has no report row).
- One level is exact: `parent_agent_id` and `parent_conversation_id` on each snapshot.

## 5. What lacp does today

- `Frames.onDelta` drops every `stream_delta` that has a `subagent_id`. A worker's messages and tool calls are
  not shown, on v1 or v2. The `Agent` call is the parent's tool call, and it completes with the launch receipt.
- `Frames.onSubagentState` keeps the ids of workers that are `pending` or `running`, background and not silent.
  When Letta ends a turn that started one, the turn is held (`Turn.Phase.Held`): v2 stays `running`, a v1
  `session/prompt` stays unanswered. The report's turn streams into it. The `<task-notification>` is stripped
  (`Translator.stripInjected`), so the user sees the parent's reply about the report, not the report.
- The held turn ends with the report turn's end; on `backgroundGrace` when the work is done and no report turn
  starts; at once on `session/cancel` (Letta is told nothing and the worker runs on). A turn Letta ends as
  `cancelled` is never held, so a report after a cancelled turn arrives with no turn open.
- Nothing is sent that names a child: no `subagent_update`, no `session_message`, no `background` list (R6), no
  `session` tool content. `test/subagent-frames.test.ts` replays five fixtures and holds this.

**What would duplicate.** Nothing is literally repeated today, because the worker's stream is dropped. With native
updates, the worker's last message would be shown three times over: in the child's transcript, in a
`session_message` from child to parent if one were sent, and paraphrased in the parent's report turn. The held turn
and a `background` list are two answers to one question ("is the session busy"); a client given both sees a parent
that is `running` with nothing running in it.

## 6. Clients

- **ACP v2 has no capability for this.** "Subagents need no capability. Every Client MUST understand
  `subagent_update`" (`subagents.mdx`). Exposing is optional for the agent: "An Agent can use subagents without
  exposing them and report their results through the parent session", which is what lacp does. v1 has a client
  capability, `subagents` (`v1-clients.md`).
- **Zed** (read): the first `subagent_update` creates a child thread; the child's updates are ordinary
  `session/update` notifications under its id. It refuses to prompt, open, close or delete a child
  (`v2.rs:578`, `1022`, `1623`, `2004`) and shows its config options read-only. **It never loads a child's
  history itself**: "ACP subagent sessions are loaded with their parent", so history comes only from what the agent
  replays during the parent's `session/resume`, each child with its own `replay_complete`. **Stop**:
  `AcpThread::request_cancellation` refuses unless the child's `capabilities.cancel` was advertised ("This
  subagent's parent does not allow cancelling it"), and then sends `session/cancel` with the **child's** session
  id (`acp_thread.rs:8066-8085`, `v2.rs:1825`). Which UI control calls it was not read.
- **T3 Code** (from `t3.md`, not re-read): it reads `subagent_update` and `session_message` from the raw update for
  registry agents on v2, which is how lacp runs there, and projects the child's updates into a subagent card.
  Outside that gate it falls to the catch-all in `t3.md`'s table, an "Unsupported ACP update: <type>" row. Its types are alpha.3, older
  than the stabilized shape. The issue says T3's schema lacks the update; the schema does, the code reads it.
- **Selecting a client.** In v2 `initialize` offers nothing to test, so the choice is by `info.name` (a quirk in
  `domain/ClientProfile.ts`, like `noticesAsToolCalls`) or a configuration switch. In v1 it is the `subagents`
  capability.

## 7. Fixtures

`test/fixtures/subagent-frames/`: `worker-reports-back`, `two-workers`, `worker-fails`, `parent-cancelled`,
`late-completion`, `subagent-stop`, `reflection`. Each is one conversation from `runtime_start` on, cut before the
probe's own lookups. `late-completion` is a worker that finishes while a later prompt's turn runs. A report after
the parent's turn had simply ended is every other fixture.

## Design sketch

What a projection would be, were it built. Each step names the fact it rests on.

1. **Ids.** A child's session id is lacp's session id for the worker's conversation (`SessionIds`), made when the
   worker turns `running`. A fresh worker needs the pair of agent and `default`. `session/list` already leaves
   children out, as the spec requires, because `conversation_list` hides them.
2. **Which workers.** Not silent, and `tool_call_id` is a call shown in the parent. One level only: a nested
   worker stays unexposed, which the spec allows ("MAY leave that operation unexposed"); announcing it under the
   root is forbidden.
3. **Sequence.** On `running`: `subagent_update { sessionId, title: description, state: running }` on the parent,
   then `state_update running` on the child, before any child update. Each `stream_delta` with that `subagent_id`
   goes through a translator of its own (run ids and `ui-msg-N` ids repeat across conversations) and out under the
   child's id. On `completed`: child `state_update idle, end_turn`, mirrored on the parent. On `error`:
   `idle` with `stopReason: "error"`. The parent's `Agent` tool call gets `session` content naming the child.
4. **The existing report path stays.** The held turn and the report turn are untouched, for every client. The
   parent's report turn is the parent's own text, so it is not a duplicate. No `session_message` is sent: the
   report's wrapper is Letta's, and stripping it stays.
5. **Busy or background.** The spec wants the parent `idle` with `background: [{ type: "subagent", sessionId }]`
   (R6). That would replace the held turn only for a client known to show a turn the agent starts on its own, so
   it is a second, separate switch.
6. **End the wait versus cancel the child.** `session/cancel` on the parent keeps today's meaning: stop waiting,
   Letta is told nothing. Cancelling a child would be `session/cancel` with the child's id, allowed only by
   `capabilities.cancel`, mapped to `subagent_stop`.
7. **History.** A child is replayed only inside the parent's `session/resume`, after #14's rules: the
   `subagent_update`, the child's rows, its own `replay_complete`, all before the response, and no state from
   history.

What cannot be done on Letta Code 0.34.98:

- **A truthful `capabilities.cancel`.** `subagent_stop` cannot name one of two forked workers, and after it the
  other workers' reports are lost, which breaks the held-turn path for clients that depend on it and leaves the
  parent model waiting for a result. It could only be offered while exactly one worker is running, and even then
  the parent is never told.
- **`session/close` stopping the tree**, which the spec requires once children are exposed. Closing does not stop
  workers, and `subagent_stop` with `conversation` did not stop them.
- **Replay of the association.** A conversation does not name its parent. The link exists only as text: the launch
  receipt in the parent ("Conversation ID: …") and the report's `conversation_id=`. A forked child's history
  opens with a copy of the parent's, to be cut at a `<system-reminder>` whose wording is Letta's to change.
- **State after a restart.** The new App Server knows no workers. The only honest report is `unknown`.
- **Nested workers and a worker's permission requests.** Neither reaches the controller. A worker's shell write
  in `standard` mode ran without a `control_request`; only the `Agent` call itself asked.

## Recommendation

**No-go as the issue is written. Go only for a display-only subset, and only once a client that renders it can be
run against lacp.**

- The subset is steps 1 to 4: announce, stream the child live, report its state. No cancel, no replay, no
  `background` list, off unless switched on by client name or a setting.
- Reasons for no further: cancel is not addressable and destroys reports; close cannot stop children; replay rests
  on parsing Letta's prose; and the held turn already delivers the result to every client.
- Cost of the subset: a translator per child and child-scoped events in `Frames.ts`, a second session id through
  `ProjectV2` and the transport, the `session` tool content, the quirk, and tests. Roughly 600 to 900 lines with
  tests. The risk is in the main client: T3 Code reads `subagent_update` at alpha.3 shapes, so an unguarded
  update changes what T3 shows today.
- Not verifiable here: anything a client does with these updates. Zed was read, not run. T3's handling is known
  only from `t3.md`.

The owner's decision: close #17 as not planned for now, or approve the display-only subset behind a switch with a
named client to verify it on (`npm run smoke:t3` could carry that check if T3's gated path is what `t3.md` says).
Two things worth raising with Letta whichever way: a stop that takes a `subagent_id` and keeps the other workers'
reports, and a parent link on a worker's conversation.

## Not determined

- Why reports stop after `subagent_stop`, and whether a later App Server restart brings them back.
- Letta Cloud. Every run was the local backend.
- `Handoff`, `Workflow`, `Monitor`, `SendAgentMessage`, `subagent_message`, `read_subagent_events`,
  `worker_session_id`: read, not run.
- Prompting a worker's conversation while the worker runs.
- Whether a worker in `strict` mode sends a `control_request`, and on which runtime.
- How T3 Code renders a child, and which Zed control cancels one.
