# 0002 — ACP v2 Preview compatibility assessment

- Status: assessment (changes no behavior; it supplements [0001](0001-acp-version.md), whose decision stands)
- Date: 2026-12-13
- Issue: #23

For maintainers planning the ACP v2 work in issues #10 to #22: where lacp stands against the ACP v2 Preview
schema, what T3 Code and Zed do with it, and what each open issue has to account for.

## What was reviewed, and how

| Subject    | Version reviewed                                                                                                                                                 | How                                          |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| lacp       | 0.2.4 at `d2ec29c83`                                                                                                                                             | Source read; `npm run acp:check`; test suite |
| ACP v2     | `agentclientprotocol/agent-client-protocol` at `6cfd016aa671d049c7ae35a0354f09b68168050c` (changelog: `2.0.0-beta.7`, 2026-12-11), vendored in `schemas/acp/v2/` | Schema, changelog and protocol pages read    |
| ACP v1     | Stable schema `1.38.0`                                                                                                                                           | Schema read                                  |
| T3 Code    | `pingdotgg/t3code` at `81734545b29077307bbfdc645e0a4219ed53ba67`                                                                                                 | Source read; smoke run (see below)           |
| Zed        | `zed-industries/zed` at `3c13985892fd12d6d262cc60500da974f4240baa`, ACP SDK 5.8.0                                                                                | Source and SDK types read; not run           |
| v1 clients | Zed's default path, CodeCompanion.nvim, agent-shell, marimo                                                                                                      | Source read; not run                         |

Every statement about a client is a reading of its source unless this document says it was run. The evidence,
with file and line for each claim and a list of what each reading could not determine, is in
[`0002-evidence/`](0002-evidence/): `upstream.md`, `t3.md`, `zed.md`, `v1-clients.md`.

Two version facts to keep straight:

- Zed's types are `2.0.0-beta.6`, not beta.7. The stable `schema.json` is identical at both commits; only the
  unstable schema differs.
- T3 Code's generated types are still `2.0.0-alpha.3` (unstable file) and v1 `1.35.0`. What it supports beyond
  that is hand-written.

### Smoke results

`npm run smoke:t3` was run on 2026-12-13 against T3 Code `0.1.17-nightly.20261213.6171`, with lacp at `d2ec29c83`
and Letta Code on its local backend with the scripted model. All four steps passed:

- a prompt that starts a background subagent: the report was shown and the turn ended on its own;
- the same prompt stopped while the subagent ran: the turn ended at once;
- a model request that failed once: the retry showed as a readable row;
- T3 Code opened four sessions and only the three prompted threads created Letta conversations.

This covers the #8 regression on a real T3 Code: a turn that ends needs the prompt echo. It does not cover
resume, replay, or anything lacp does not implement yet. Zed was not run: its v2 path needs the `acp-beta` flag.

## Summary

1. lacp works with T3 Code and Zed on v2 today, with one defect: its slash commands lack the `type` field the
   schema has required since alpha.10, so Zed shows none.
2. Against the stable schema lacp handles 13 of 21 methods and emits 11 of 24 session update variants. Nothing
   it sends was removed or renamed upstream.
3. Fourteen required behaviors are missing or wrong. Two are tracked (#14, #15). Three untracked ones affect
   users: the command `type`, prompts held behind a cancelled turn, and replay without the emptying update.
4. Two deliberate lacp behaviors do not conform: the prompt echo opt-out, and keeping a turn `running` while
   only background work remains.
5. Four of the "deferred" issues (#17, #18, #19, #22) are in the stable schema now. Only #16 is unstable.
6. No v1 client is affected. All four still send `protocolVersion: 1`.

## Changes from alpha.9 to beta.7 that reach lacp

The full list, release by release, is in `0002-evidence/upstream.md` section 1. These change the wire for
something lacp already implements:

| Release  | Change                                                            | lacp today                        |
| -------- | ----------------------------------------------------------------- | --------------------------------- |
| alpha.10 | Command entries carry a required `type`                           | Not sent (R3)                     |
| alpha.10 | Null request ids disallowed                                       | Still accepted                    |
| alpha.11 | JSON-RPC batches removed from v2                                  | Still accepted and answered       |
| alpha.11 | `initialize` may be repeated before any other request             | A second one is refused (R9)      |
| alpha.12 | `background` list on `state_update`                               | Not sent (R6)                     |
| alpha.16 | `replay_complete`                                                 | Not sent (R2, #14)                |
| alpha.17 | `idempotencyKey` on `session/prompt`                              | Dropped at decode (R1, #15)       |
| beta.1   | v2 moved to Preview; markdown plans and `plan_removed` stabilized | Items plans only, which is enough |
| beta.6   | `usage_update.used` and `size` become optional patch fields       | Always sent, so no effect         |

Stabilized since alpha.9, all optional: system prompt (alpha.14), subagents (alpha.16), plan operations
(beta.1), authentication status (beta.5), session titles (beta.6).

## Required behavior lacp lacks

"Required" means a MUST in the protocol pages or a required schema field. The evidence file numbers these G1 to
G14; the order here is by effect on users.

| Id  | Gap                                                                                                         | Effect                                                                                  | Tracked    |
| --- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ---------- |
| R1  | `idempotencyKey` is not decoded. Mandatory for any agent that advertises `session`.                         | A retried prompt is inserted twice. No current client sends a key.                      | #15        |
| R2  | `replay_complete` is never sent.                                                                            | Zed and T3 Code both fall back to the `session/resume` response.                        | #14        |
| R3  | Command entries have no `type: "command"`, in the setup responses and in `available_commands_update`.       | Zed drops every entry without an error.                                                 | no         |
| R4  | `session/cancel` does not answer prompts held behind the turn with `-32800`.                                | A follow-up sent during a turn still runs after Stop.                                   | no         |
| R5  | Replay rebuilds messages from chunks without first sending the message emptied.                             | A client that already holds the messages shows doubled text.                            | no         |
| R6  | A turn stays `running` while only background work remains. The spec wants `idle` plus a `background` list.  | Deliberate (`waitForBackground`), for clients that hide agent-started turns.            | no         |
| R7  | The prompt echo can be switched off (`--no-echo-prompts`, `LACP_ECHO_PROMPTS=false`). The default conforms. | Off: T3 gets only the id (#41) and Zed shows no user message.                           | no         |
| R8  | Replay stops at 1,000 messages and says nothing.                                                            | Older history is missing with no sign. `loadSession` now reports it; nothing uses that. | #14        |
| R9  | A repeated `initialize` is always refused.                                                                  | A client that downgrades by repeating fails. None does today.                           | no         |
| R10 | Unadvertised content is accepted: an `audio` block becomes a text note.                                     | The client is not told audio is unsupported.                                            | partly #20 |
| R11 | Unsupported or duplicate MCP server entries are skipped, not rejected. Deliberate.                          | The client is not told its server list was invalid.                                     | no         |
| R12 | A relative `cwd` is not rejected.                                                                           | Low.                                                                                    | no         |
| R13 | The `unknown` state is never reported.                                                                      | Low. Whether lacp can lose sight of a session was not established.                      | no         |
| R14 | A malformed v2 `initialize` is answered as v1; an out-of-range version does not get `-32602`.               | The first is the decision in 0001. No client is affected.                               | no         |

Recommended but not required: a `session_info_update` when a title changes during a session (lacp sends one only
on resume), and `plan_removed` when a plan is abandoned.

Outside the schema but harmless to a conforming client: lacp accepts JSON-RPC batches and null request ids,
types `capabilities.auth` as a bare marker, and requires `used` and `size` on `usage_update`.

## Capability matrix

Legend: **yes** handled or sent; **no** absent; **gated** only when the named capability is advertised;
**type** a type exists and no code uses it. The "T3 Code" and "Zed" columns say what the client does. "lacp" says
whether lacp implements it.

| Feature                            | Schema   | lacp                           | T3 Code                                                               | Zed (`acp-beta`)                        | Issue |
| ---------------------------------- | -------- | ------------------------------ | --------------------------------------------------------------------- | --------------------------------------- | ----- |
| Prompt receipt `messageId`         | stable   | yes, equals the echo id        | never read                                                            | required; matched to the echo by id     |       |
| Prompt echo (`user_message`)       | stable   | yes, with an opt-out           | required before `idle`, any user message counts                       | required; the only user message shown   | #8    |
| `state_update`                     | stable   | yes, no `unknown`/`background` | drives turn end                                                       | drives busy and idle                    |       |
| `session/cancel`                   | stable   | yes, except R4                 | yes; Stop may send `session/close` instead                            | yes; waits for a reported `idle`        |       |
| Slash commands                     | stable   | sent without `type`            | yes                                                                   | entries without `type` dropped          |       |
| `notice`                           | stable   | yes; a tool call for T3 Code   | yes, as a notice row                                                  | yes                                     |       |
| Plans (`items`)                    | stable   | yes                            | yes                                                                   | yes                                     |       |
| Markdown plans, `plan_removed`     | stable   | no                             | yes                                                                   | yes                                     |       |
| Unknown session update             | stable   | n/a                            | a visible "Unsupported ACP update" row in a turn; dropped outside one | ignored, debug log                      |       |
| `session/list`, `resume`, `close`  | stable   | yes                            | yes; every resume asks for replay                                     | yes                                     |       |
| `replay_complete`                  | stable   | no                             | no; unknown update                                                    | yes; falls back to the response         | #14   |
| `idempotencyKey`                   | stable   | no                             | never sent                                                            | type                                    | #15   |
| Elicitation forms                  | stable   | no                             | yes; one unsupported field declines the form                          | yes, form and URL                       | #10   |
| Compaction updates                 | stable   | no                             | yes; outside a turn it starts a run                                   | yes                                     | #11   |
| `session/delete`                   | stable   | no                             | gated; also called automatically                                      | gated                                   | #13   |
| `session/fork`                     | unstable | no                             | gated; head only, alpha.3 shape                                       | gated; optional `cursorId`, then resume | #12   |
| Child sessions (`subagent_update`) | stable   | no                             | yes (registry agents on v2)                                           | yes, no capability to detect            | #17   |
| `tool_call/cancel`                 | stable   | no                             | no                                                                    | gated per tool call                     | #18   |
| `terminal/cancel`                  | stable   | no                             | no                                                                    | gated per terminal                      | #19   |
| Audio prompts                      | stable   | no                             | type                                                                  | gated                                   | #20   |
| `additionalDirectories`            | stable   | field ignored                  | gated                                                                 | gated; extra roots dropped until then   | #21   |
| `auth/status`                      | stable   | no                             | no                                                                    | gated                                   | #22   |
| MCP over ACP                       | unstable | no                             | gated, alpha.3 shapes                                                 | type                                    | #16   |
| `systemPrompt`                     | stable   | no                             | not found                                                             | type                                    |       |
| `session/set_title`                | stable   | no                             | not checked                                                           | gated                                   |       |

v1 clients, read from source: all four send `protocolVersion: 1` and call `session/load`. Only Zed and
agent-shell call `session/resume`. None requests v2 by default. Zed now advertises a `plan` client capability,
for which the agent should send `plan_update`; lacp sends the legacy `plan`, which stays valid. marimo reads
models from a legacy `models` field lacp does not send. JetBrains AI Assistant is closed source and was not
assessed. lacp sends nothing the 1.38.0 schema lacks. `src/acp/V1.ts` still names 1.26.0.

## Client assumptions in lacp that have changed

These came out of the T3 Code reading and are not confirmed by a run unless the smoke results above say so.

- **`noticesAsToolCalls`.** T3 Code at the reviewed commit shows `notice` as its own row. The quirk in
  `src/domain/ClientProfile.ts` and the README line about it may be removable. Which T3 Code release first
  handled `notice` is not known; check the oldest supported build before removing it.
- **`everyModelOptions`.** T3 Code's provider probe now switches its probe session through each model with
  `session/set_config_option` and records the options. Whether lacp's quirk is still needed, or conflicts, was
  not determined.
- **Stop.** T3 Code can send `session/close` instead of `session/cancel` when it restarts the runtime, and waits
  10 seconds for the reply. lacp's close cancels the turn and waits up to 5 seconds for it, so the reply fits.
- **Resume.** Every T3 Code resume of a registry agent carries `replayFrom: { type: "start" }`. The replay cap
  and the replay gate are therefore on T3 Code's normal path.

## The prompt echo and the regression check for #8

- The spec requires the agent to report the inserted user message, with the `messageId` of the prompt
  response. lacp does this by default, and the two ids are equal.
- `--no-echo-prompts` and `LACP_ECHO_PROMPTS=false` are a nonstandard opt-out. T3 Code ignores `idle` until
  a user message arrives (#8). Since #41, the `requiresPromptUpdate` quirk sends T3 Code a `user_message`
  with just the receipt's id when echoes are off. Omitting `content` leaves T3's copy intact. Zed still
  shows no user message with echoes off because it draws the user's message only from the echo.
- Regression check: `test/acp-server.test.ts`, "v2" prompt tests, asserts that the `user_message` echo precedes
  the `running` state and carries the receipt's `messageId`; `test/e2e.test.ts` asserts the same against a
  real Letta Code. Order matters as well as presence: T3 Code ignores an echo that arrives after `idle`.

## What each planned issue has to account for

**#10 elicitation forms.** Both clients are ready. Keep forms inside T3 Code's subset (string, enum or titled
`oneOf`, multi-select arrays, boolean, number, integer): one unsupported property makes T3 Code decline the
whole form unseen, so `decline` can mean "could not render". Report `requires_action` while blocked. On
`session/cancel` the agent must cancel the pending request with `$/cancel_request`; Zed relies on that. The
keyed operations from #28 are the place for it.

**#11 compaction.** No client capability is needed. One `compaction_update` with `status: "completed"` is
enough; a reported compaction must reach a final status. Compactions are replayed like other entities, which the
issue does not mention. The issue's last criterion conflicts with T3 Code as read: a `compaction_update` outside
a turn starts a T3 Code continuation run. Either send compaction updates only inside a turn or accept the run,
and decide after a smoke run.

**#12 fork.** Unstable, and changed in alpha.16, alpha.17, beta.6 and beta.7. A cut point is only ever a
`cursorId` the agent announced with `cursor_update`; a request without one must be accepted as a head fork.
T3 Code sends the alpha.3 shape, forks the head only, and treats the returned session as live with no resume.
Zed resumes the new session with a replay.

**#13 delete.** Soft delete is allowed, provided `session/list` and `session/resume` both honor it
(`-32002` afterwards) and ongoing work is cancelled first. Advertising `session.delete` makes T3 Code call it
after every provider probe and every text-generation call, on sessions it created. The text-generation session
has a Letta conversation. Decide what delete means for those before advertising.

**#14 `replay_complete`.** Emit it inside `replay` in `src/agent/Agent.ts` while the replay gate is held (see
`docs/architecture.md`). Between the request and the marker every update must be replayed history, so the
`session_info_update` lacp sends on resume moves after the marker. Fix R5 with it: send each replayed message
emptied before its chunks. The cap has a specified answer: the marker does not claim all history was kept, and
a known gap should be reported after it, for example with a notice. A replayed user message must carry the id
its prompt receipt returned. On the local backend it does: Letta stores the `client_message_id` lacp sent as
`otid` (see "Settled since" below). T3 Code has no handler: the marker is dropped during a resume and would show as an unsupported row
inside a turn.

**#15 `idempotencyKey`.** Mandatory by the spec, exercised by neither client. Rules the issue does not state: a
retry that arrives while the first prompt is still held gets the first prompt's answer; an error response
leaves the key unused; keys are never echoed. The spec suggests deriving the message id from the key (UUIDv5),
which fits lacp, since it sends its message id to Letta as `client_message_id`. Letta Code deduplicates on that
id itself, for one hour, and answers a duplicate with an acceptance that no turn follows (see "Settled since"
below), so lacp must recognise a duplicate and must keep its own record for longer retention.

## Deferred investigations

Kept separate from the work above. Each needs its own decision.

| Issue                      | Schema   | What changed in this review                                                                                                                    |
| -------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| #16 MCP over ACP           | unstable | T3 Code switches to it as soon as `session.mcp.acp` is advertised, with alpha.3 shapes. Zed has no handler. Decided: no (see "Settled since"). |
| #17 child sessions         | stable   | Both clients handle `subagent_update`. Zed offers no capability to detect, so the choice is by client name or protocol version. Related to R6. |
| #18 `tool_call/cancel`     | stable   | Advertised per tool call, through `capabilities` on `tool_call_update`. Only Zed sends it.                                                     |
| #19 `terminal/cancel`      | stable   | Same, per terminal.                                                                                                                            |
| #20 audio                  | stable   | Zed refuses to send audio without the capability. T3 Code never sends it. R10 is the required half.                                            |
| #21 additional directories | stable   | Both clients send extra roots once advertised. Zed drops them silently until then.                                                             |
| #22 authentication status  | stable   | Only Zed asks, once at connect. Zed offers logout whenever `authMethods` is non-empty; lacp's is a no-op.                                      |

## Gaps no issue tracks

In order of effect: R3 (command `type`), R4 (held prompts after cancel), R5 (replay emptying, belongs with #14),
R7 (the echo opt-out), R6 (background work), R10 to R12 (lenient input), R9 and R14 (negotiation), R13.
Also untracked and optional: `systemPrompt`, `session/set_title`, markdown plans and `plan_removed`, a live
`session_info_update`. The header comments of `src/acp/V2.ts` (alpha.9) and `src/acp/V1.ts` (1.26.0) are stale.

## Settled since

Run on 2026-12-13 against Letta Code 0.34.98 with its local backend. The first two are tests in
`test/e2e.test.ts` (run with `LACP_E2E_LETTA`). The dedup fields were read on a raw App Server connection, and
the limits in the installed package's source.

- **Stored user messages keep lacp's id.** The stored row's `otid` equals the `client_message_id` lacp sent, also
  after lacp and the App Server restart. The row's own `id` differs from the live echo's, so `otid` is the only
  stable link.
- **Assistant and reasoning ids are stable.** A replay gives the ids the live turn gave. These rows have no
  `otid`. The ids are counters within a conversation (`ui-msg-2` appears in two conversations), so they are
  unique per session only.
- **Letta Code deduplicates on `client_message_id`.** A repeated id gets `input_accepted` with `accepted: true`,
  `disposition: "started"` and `duplicate_owner_live` (`true` while the first send's turn is running). No frame
  follows, no turn runs, and history keeps one user message. lacp does not decode `duplicate_owner_live`, so
  today it would wait for a turn that never comes.
- **Read in the source, not run:** the dedup record is kept per agent, conversation and id, on disk, for one hour
  and at most 4096 entries per conversation.

Done on 2026-12-13 for #30, which closes R4: a prompt held behind a turn is answered `-32800` on a v2 `session/cancel` and on
`session/close`, and never reaches Letta. Before the fix a held prompt was sent to Letta as its session closed.
A v1 `session/cancel` still lets a held prompt run. See "Flow of a prompt" in `docs/architecture.md`.

Done on 2026-12-13 for #15, which closes R1 (the tables above describe lacp before it):

- **`idempotencyKey` is decoded and honored** on a v2 `session/prompt`. A key that is not 1 to 255 characters is
  `-32602`. A key inserts one message per session; every other attempt gets the first one's `messageId`, also
  while the first is still held. An attempt that fails leaves its key unused. The same key with a different
  prompt is answered as a retry. Keys are never echoed, stored or logged.
- **The message id is derived from the key**: a UUIDv5 of the session id and the key, sent to Letta as
  `client_message_id`, so it is the stored message's `otid`.
- **What is retained, and for how long.** In memory, every key of a session while it is open on the connection
  (this is all a slash command's key gets, as the spec allows for a live-only message). In the session's record
  on disk (`promptIds`), the ids of the latest 4,096 keyed prompts Letta accepted, for as long as the record
  exists, so across lacp and App Server restarts. Behind both, Letta Code's own record of the id for one hour.
- **Short of the spec:** the key must be recognised for as long as the message is retained. Past 4,096 keyed
  prompts in one session, or when the record file is lost or could not be written and Letta's hour has passed, a
  retry is a new submission. A history lookup by `otid` would close that and was not built: it reads the whole
  conversation for every new key.
- **A duplicate receipt from Letta no longer hangs lacp.** `duplicate_owner_live` is decoded; lacp answers with
  the id and begins no turn. When Letta reports the first send's turn as still running and lacp does not own
  that turn (its `input` call timed out, or another process sent it), lacp does not adopt it: the retry gets the
  id and the session stays idle.
- Run on Letta Code 0.34.98 (local backend): the same key during the turn, after it, from a later lacp on the
  same home, and from one without lacp's record (Letta's duplicate receipt) leaves one stored user message
  (`test/e2e.test.ts`). See "Idempotency keys" in `docs/architecture.md`.

Done on 2026-12-13 for #14 and #31, which closes R2, R5 and R8 (the tables above describe lacp before it):

- **`replay_complete` is sent**, inside `replay` while the gate is held: history, marker, what is not history,
  state snapshot, response. Not without `replayFrom`, not after a failed replay.
- **Each replayed message is emptied first**, with its own update and `content: []`. Whole-message upserts were
  not used; `docs/architecture.md` ("History replay") says why.
- **A history cut at the cap is reported** with a warning `notice` right after the marker. T3 Code gets it as a
  finished tool call, like every notice. By the source reading in `0002-evidence/t3.md`, T3 Code drops that row
  during a resume, since no turn is live, so a T3 Code user still sees no sign of the cut. That was not run: it
  needs a conversation of more than 1,000 messages. Zed shows the notice, by its source.
- **T3 Code takes the new updates.** `npm run smoke:t3` now resumes a stopped thread, on T3 Code
  `0.1.17-nightly.20261213.6171`: T3 Code sent `session/resume` with `replayFrom`, lacp answered with emptied
  messages, chunks and `replay_complete`, and the thread showed each prompt once, no "Unsupported ACP update"
  row, and the next answer.

Done on 2026-12-13 for #11 (the tables above describe lacp before it). Letta's side was researched first, on
Letta Code 0.34.98 with its local backend; the frames are in `test/fixtures/compaction-frames.json`.

- **`compaction_update` is sent** to v2 clients, inside a turn only. An automatic compaction is `in_progress` on
  Letta's `compaction` event and `completed`, with the whole summary, on its `summary_message`. A `/compact` run
  through lacp is `in_progress` when the command is sent and `completed` or `failed` on its answer. No
  `compaction_summary_chunk`: Letta sends the summary in one piece.
- **Always closed.** A compaction still in progress when its turn ends becomes `failed`, or `cancelled` for a
  cancelled turn, before the `idle`. Ids are `compaction-<UUIDv4>`, made by lacp: Letta has none.
- **Never while idle**, which settles the issue's last criterion against T3 Code: a compaction Letta reports with
  no turn running is dropped with a debug log, so no client starts a run for it. The cost is that a compaction
  by another controller, or in Letta's background work before it shows output, is not reported.
- **Differs from the issue:** the issue expected one final update and asked for a failure signal. lacp sends two
  updates for an automatic compaction (one rule for Letta's local and cloud timing). A summarizer that fails
  sends no compaction frame, so no failed compaction is reported for it. The token counts in `compaction_stats`
  are message-only estimates and never become a `usage_update`. Replaying a compaction on resume is #32.
- **v1 clients get nothing new.** ACP v1 has no compaction update in lacp's schema; `/compact` answers with its
  text as before.
- **T3 Code needs `status` on every update.** Its alpha.3 decoder makes `status` required
  (`effect-acp/src/_generated/schema.gen.ts`, `CompactionUpdate`, at the commit in `0002-evidence/t3.md`), where
  beta.7 makes it a patch field. lacp always sends it, so no client quirk was added. `failed` and `cancelled`
  both show as failed there.
- Run on Letta Code 0.34.98 (local backend, scripted model, a 40,000-token window): an automatic compaction and
  a `/compact`, in `test/e2e.test.ts`. `/compact` answers "Compaction completed. Message buffer length reduced
  from N to M." followed by the summary; that text stays the agent's message and the update has no summary.
- **T3 Code shows it and starts no run.** `npm run smoke:t3` now makes Letta compact a thread, on T3 Code
  `0.1.17-nightly.20261214.6183`: lacp sent `in_progress` and `completed` between the turn's `running` and
  `idle`, and the thread showed one "Context compacted" marker before the answer, no "Unsupported ACP update"
  row and no further run. The marker is what this nightly shows; the "Compact context" row of the source reading
  was not seen. Zed was not run.

Done on 2026-12-13 for #32 (the #11 entry above says "Replaying a compaction on resume is #32"; this is it).
Letta's side was read first, on Letta Code 0.34.98 with its local backend, a throwaway home and the scripted
model; the stored rows are in `test/fixtures/compaction-history.json`. The Cloud shape is from the read-only
check recorded on the issue and is tested from a hand-written fixture, not a capture.

- **Stored compactions are replayed.** Each `summary_message` row of the history is one `compaction_update`,
  `completed`, with the row's summary, at the row's place and before `replay_complete`. It is sent as history,
  also while the session is idle: the "only inside a turn" rule of #11 is for live compactions, and the replay
  does not go through it or touch the compaction in progress.
- **What the local backend stores.** One summary row at a time: a later compaction, `/compact` included
  (`trigger: "manual"`), replaces the row of the one before. The row is returned as the oldest row though its
  `date` is later than the kept messages'. Kept messages keep their `ui-msg-N` ids across compactions.
- **`compactionId` is `compaction-<row id>`**, the same in every replay and in a later lacp. **Live and replayed
  ids cannot be linked**: the live delta (`letta-msg-6`, with `run_id` and `seq_id`) and the stored row
  (`ui-msg-6`, with neither, no `otid`, another `date`) share only their `compaction_stats`. A compaction seen
  live and then replayed in the same session is two compactions to the client.
- **No emptying update for a compaction.** The spec's rule covers `compaction_summary_chunk`; lacp sends the
  summary whole, in the update's `summary`, which replaces.
- **A history that begins at a compaction** (the local backend) also gets an `info` notice after the marker:
  "Earlier messages are not shown". It is recognised from the rows: a history replayed from its start whose first
  row is a summary row. Nothing is claimed for a history with its summaries inline (Cloud), or for one cut at
  the 1,000-row cap, which gets the cap's warning as before.
- **v1** gets that notice once, before the kept messages, if the client advertised `session.notices`, and
  otherwise nothing. This differs from the issue's "on v1 and v2": a v1 client without notices has no update that
  could carry it. v1 output for a history without summary rows is unchanged.
- **Unrecognized history rows are logged**, once per `message_type` per session, at debug, like live frames.
- **Differs from the issue:** whether the App Server offers a read that includes evicted messages was not
  determined (no such command is known to lacp; `messages.jsonl` on disk keeps them, by the issue). Whether
  `conversation_messages_list` on Cloud returns what `letta messages list` does was not run either.
- **T3 Code takes it as history and shows nothing new.** `npm run smoke:t3` now stops and resumes the compacted
  thread, on T3 Code `0.1.17-nightly.20261214.6183`: T3 sent `session/resume` with `replayFrom`, lacp replayed
  one stored compaction (`compaction-ui-msg-4`, `completed`) as the replay's first update, with no turn running,
  then the kept messages, `replay_complete` and the notice as a finished tool call. T3 resumed, answered the next
  prompt, started no run of its own, and showed no "Unsupported ACP update" row and each prompt once. The thread
  kept the one "Context compacted" marker of the live compaction: T3 showed neither a second marker for the
  replayed one nor the notice. Zed was not run.

Done on 2026-12-14 for #13 (the tables above describe lacp before it). The owner decided on the issue that
delete means forget only. The design is in `docs/architecture.md` ("Deleting a session").

- **`session/delete` is served and `session.delete` advertised**, to v2 clients only. lacp closes the session as
  `session/close` does, then forgets it. It sends Letta nothing that deletes, archives or changes a conversation:
  the conversation, its messages and the agent's memory stay.
- **The marker is on the conversation**: `deletedAt` in `~/.letta/lacp/sessions/session-<conversationId>.json`.
  It hides the conversation from `session/list` and makes `session/resume`, v1 `session/load` and v1
  `session/resume` of its `lacp-` id and of its own id fail with `-32002`, in this lacp and a later one. It never
  expires, and continuing the conversation in another Letta client does not lift it.
- **Scope, as the user sees it:** hidden for every lacp on this home. Still there in Letta Code, Letta's apps and
  lacp on another machine. A user who wants it back removes the marker file.
- **Answers:** `{}` for a deleted, an already deleted and an unknown session, with no request to Letta. `-32603`
  when the marker cannot be written or a newer lacp wrote the record; the session is then still listed and still
  opens. `-32602` without a string `sessionId`.
- **Short of the spec:** a session that never had a prompt is forgotten for the life of the process only. It has
  no conversation and is never listed, and lacp writes no file for it, because T3 Code deletes one per provider
  check. A later lacp opens its id as an empty session, as it does any unused `lacp-` id, where the spec asks
  for `-32002`.
- **Client wording says more than lacp does.** T3 Code's session list (settings, "ACP sessions") confirms with
  "Permanently delete native ACP session …?" and Zed's thread archive has a "Delete Thread" button
  (`threads_archive_view.rs`, which also removes Zed's own thread metadata). With lacp both hide the session and
  keep the conversation. Read in the sources (`pingdotgg/t3code` at `958e24f09`, `zed-industries/zed` at
  `3c1398589`), not clicked.
- **T3 Code in the smoke** (`npm run smoke:t3`, T3 Code `0.1.17-nightly.20261214.6183`): once the capability was
  advertised T3 sent one `session/delete` on its own, for the session of its provider check, which had no
  conversation. lacp answered `{}` and wrote nothing. T3 did not run its text generation through lacp in the
  smoke, so no session with a conversation was deleted there; that path is covered by `test/session-delete.test.ts`
  and, against a real Letta Code, `test/e2e.test.ts`. The prompted threads resumed afterwards and four
  conversations existed at the end, as before. The smoke now asserts this (its step 8). Zed was not run.

Done on 2026-12-13 for #10 (the tables above describe lacp before it), against Letta Code 0.34.98 on its local
backend with a scripted model. The design is in `docs/architecture.md` ("Questions"); the captured frames are
`test/fixtures/question-frames.json`.

- **The issue's premise was wrong.** It expected Letta's question to arrive as a request lacp answers (and
  today's presentation to be a permission request). Run: Letta Code has one question tool, `AskUserQuestion`, and
  it is neither. Before this change lacp sent `exclude_interactive_tools: true` and the tool was not offered at
  all; a model that called it anyway got "Tool not found". Dropping that flag alone does not offer it either.
- **What Letta really does** (run, and read in the installed package's `ask-user-question` export): the tool is
  offered when the prompt's `input` carries `client_toolset: { include: ["AskUserQuestion"] }`. Letta runs it
  without approval (no `control_request`), and it returns at once with a receipt (`type: "ask_user_question"`,
  `version: 2`, `toolCallId`, `questions`). The answer is a user message holding a `<task-notification>` with an
  `ask_user_question_response` (`status: "answered"` and one string per question, or `status: "dismissed"`).
  Letta runs a turn for that message. Nothing else of Letta's (plan mode included) asks an App Server client a
  question.
- **One `elicitation/create` per call of the tool**, to v2 clients that advertise `elicitation.form` only, with
  session scope (`sessionId`, `toolCallId`). A question with one choice is a string with a titled `oneOf`; one
  with several is an array with `items.anyOf` and `maxItems`; each also gets an optional string `qN_other` for the
  user's own words, which Letta's own clients always allow. Header → `title`, question → `description`, option
  description → the option's `description`. Nothing is `required` and there is no `pattern`.
- **`accept` answers; everything else is "dismissed", told to Letta once**: `decline`, `cancel`, an unknown
  action, a JSON-RPC error, content that does not fit the form, and an `accept` with nothing answered.
- **No fallback after `decline`.** There is no older presentation of a question to fall back to, a permission
  request cannot carry an answer, and Letta's tool has no approval step to map one onto. The model is told
  "dismissed" and asks in text if it needs to.
- **`requires_action` only once Letta's turn has ended with the form open**, then `running` when Letta has taken
  the answer, then the `idle` of the answer's turn. While Letta's own turn is still running the session is
  `running`, form or not: the tool does not block the model. The client's turn is held open across the wait, as
  it is for background work.
- **Differs from the issue: a withdrawn form sends Letta nothing.** The issue asked for exactly one answer to
  Letta in every path. On `session/cancel`, a failed or cancelled turn, `session/close` and `session/delete`, the
  pending request is cancelled with `$/cancel_request` and Letta gets no message: the only "answer" Letta takes is
  a user message that starts a new turn, which must not happen right after the user stopped the work. Nothing in
  Letta waits for it. "Letta withdrawing the question" does not exist: a receipt is final.
- **Never a form for a secret** is a wording check on the question (`Questions.asksForSecret`), since Letta's
  questions are free text written by the model. It is a guess, not a guarantee.
- **Clients that are not asked see what they saw**: v1 clients and v2 clients without `elicitation.form` still
  send `exclude_interactive_tools: true` and nothing else, and get no request. Asserted in
  `test/questions.test.ts` and, against a real Letta Code, in `test/e2e.test.ts`.
- **Output outside a turn**: a question in work Letta started on its own opens `requires_action` when that run
  ends and closes it with the answer's turn or a cancel. The same leftover for approvals was left as it is.
- **Not done:** an unanswered question is not asked again when a session is resumed, and a replayed one opens no
  form. URL-mode elicitation and MCP elicitation passthrough were out of scope.
- **T3 Code in the smoke** (`npm run smoke:t3`, T3 Code `0.1.17-nightly.20261214.6183`, its step 5): T3 showed
  the form (header, question, both options with their descriptions, and its "Type your own answer" box, into
  which it folds `q1_other`), answered `accept {"q1":"Plain promises"}` for a chosen option and
  `accept {"q1_other":"Something else entirely"}` for a typed one, and the model got each. Each exchange was
  `running`, `requires_action`, `running`, `idle`. Zed was not run.

Researched on 2026-12-14 for #18 and #19, against Letta Code 0.34.98 on its local backend with a scripted model.
Nothing changed in lacp: no tool call and no terminal is advertised as cancellable, and `tool_call/cancel` and
`terminal/cancel` stay unserved (`-32601`). `test/projection.test.ts`, `test/acp-server.test.ts` and the first
case of `test/e2e.test.ts` hold that. "Run" below means seen on raw App Server frames; "read" means read in the
installed package (`letta.js` and `dist/types/types/*.d.ts`).

- **Letta Code has no command that stops one tool call.** Read: the whole command list is `WsProtocolCommand` in
  `protocol_v2.d.ts`, and none takes a tool call id. Run: with a shell command running, `terminal_kill` and
  `monitor_stop` addressed by its tool call id, and two made-up cancel commands, left the process alive.
- **`abort_message` is the turn.** It takes `runtime` and an optional `run_id`, nothing narrower. Run: with one
  call running and one waiting, both got the result "Interrupted by user" (`status: "error"`), the shell process
  was killed, and `turn_finished` came with `stop_reason: "cancelled"`.
- **Few tool calls overlap.** Read: only `Read`, `ViewImage`, `Grep`, `Glob`, `Memory`, `conversation_search`,
  `web_search`, `fetch_webpage`, `Task`, `Dispatch`, `Agent` and `Handoff` run side by side. `Edit` and `Write`
  queue per file, and everything else shares one lock, shell commands and bridged MCP tools included. Run: of two
  bridged calls in one model message, and of a shell command with a bridged call, the second request came only
  after the first was answered. Letta still lists both in `executing_tool_call_ids` and sends `client_tool_start`
  for both at once, so neither says a call is in flight.
- **lacp's `terminalId` is Letta's `tool_call_id`**, a display id (`letta/Translator.ts`). Its exit code is
  parsed from the tool's output, or is 0 or 1 by the result's status: Letta reports no exit status.
- **`terminal_spawn`, `terminal_input`, `terminal_resize` and `terminal_kill` are another thing**: an
  interactive shell the controller itself opens in a PTY, keyed by the controller's connection and its own
  `terminal_id` (read). The agent's shell tool never uses them.
- **A background shell command cannot be stopped by a controller.** Run: the tool call ends at once ("Command
  running in background with ID: bash_1"), and `update_device_status.background_processes` lists
  `{ process_id: "bash_1", kind: "bash", status: "running", exit_code: null }`. `monitor_stop` with that id
  answers "Monitor not found" (it takes `kind: "monitor"` only, by the source), `terminal_kill` does nothing, and
  an `abort_message` outside a turn answers `aborted: false`; the process kept running each time. Only the
  model's own `TaskStop` killed it, and then the entry left `background_processes` with no exit code and no
  other frame. The process id reaches a controller in the tool's result text and in that list, with no field
  that ties it to the tool call.
- **During an approval, cancelling is denying.** lacp's permission request already has "Reject", which answers
  that one `control_request` with `deny`. A second way to do the same was not added.
- **Bridged MCP tools are the one place lacp could act, and it was left out.** lacp runs these calls, each under
  Letta's `request_id`, and `external_tool_call_request` carries the `tool_call_id`, so the link is exact.
  `Frames.interruptMcpCall` already cancels one: it sends the server `notifications/cancelled` and answers Letta
  with an error result. Run: after such an answer the turn went on, the next call ran, and the model was given
  the answer's text as that tool's result. But MCP has no acknowledgement of a cancellation and a server may
  ignore it, so lacp can confirm only that it stopped waiting, never that the work stopped. That is an abandoned
  wait, which #18 rules out. If the owner accepts it, the design is: advertise `capabilities.cancel` from the
  bridged call's `external_tool_call_request` until its answer; on `tool_call/cancel` call `interruptMcpCall`,
  report `cancelled` at once and drop Letta's later `failed` for that id (Letta reports a batch's results only
  when the whole batch is done); answer `-32602` for any other id.
- **Leads, not run.** `monitor_stop { runtime, process_id }` stops a `Monitor` process and answers `stopped`, and
  `subagent_stop { runtime, agent_id }` stops a background subagent. lacp shows neither as a terminal or as a
  running tool call: both tool calls end when the work starts. A Monitor shown as a terminal would be a real
  cancellable terminal, and the subagent stop belongs with #17.
- **Clients.** T3 Code has no per-call or per-terminal cancel. Zed sends one only for a call or terminal whose
  own `capabilities` advertise it (`0002-evidence/t3.md`, `zed.md`). Zed was not run, and Letta Cloud was not run.

Researched on 2026-12-14 for #17, against Letta Code 0.34.98 on its local backend with a scripted model. Nothing
changed in lacp: no `subagent_update`, `session_message` or second session id is sent to any client, and the held
turn is as before. The record, with each claim marked run or read, the design sketch and what was not determined,
is [`0002-evidence/child-sessions.md`](0002-evidence/child-sessions.md). `test/subagent-frames.test.ts` holds the
facts over seven captured fixtures (`test/fixtures/subagent-frames/`).

- **Recommendation: no-go as written; go only for a display-only subset** (announce a worker, stream it, report
  its state; no cancel, no replay), and only once a client that renders it can be run against lacp. The owner
  decides whether #17 closes.
- **A worker is a hidden conversation, usually on the parent's own agent.** The `Agent` tool forks by default, so
  two workers and their parent share one `agent_id`. `update_subagent_state` gives `subagent_id`, `agent_id`,
  `conversation_id`, `tool_call_id` and the parent's ids. The conversation is left out of `conversation_list`,
  can be read, opened and prompted, and does not name its parent.
- **`subagent_stop` is not a per-worker cancel** (the lead from #18). It takes an agent id and stops the worker
  started last. After it no report is delivered for any worker of that conversation, so the parent model and a
  held turn wait for nothing. With `conversation` set it answered `stopped` and stopped no worker.
- **Nothing else stops a worker**: not `abort_message`, not closing the socket. A worker outlives a killed App
  Server and its result is then lost.
- **Silent work is told apart by `silent: true`**, which lacp already tests; it also has no `tool_call_id`.
- **A nested worker never reaches the root's frames**, so only one level could be shown.
- **Letta Code 0.34.98 does send a worker's final state after the parent's turn ended.** The note in
  `docs/architecture.md` that it may not was true of 0.34.15. lacp still accepts either.
- **Clients.** v2 has no capability to test, so the choice is by client name. Zed cancels a child with
  `session/cancel` under the child's id, only when its `capabilities.cancel` was advertised, and never loads a
  child's history itself. By `0002-evidence/t3.md`, T3 Code reads `subagent_update` for registry agents on v2 at
  alpha.3 shapes. Neither was run.

Done on 2026-12-14 for #12 (the tables above describe lacp before it), against Letta Code 0.34.98 on its local
backend. The design is in `docs/architecture.md` ("Forking a session"); the tests are
`test/session-fork.test.ts` and the `session/fork` cases of `test/e2e.test.ts`.

- **`session/fork` is served on v2 and `session.fork` advertised; head forks only.** Letta has a native fork and
  the App Server exposes it: `{ type: "conversation_fork", request_id, conversation_id, body? }`, answered with
  `conversation: { id }`. lacp sends it with no body and gives the copy a new `lacp-` session id and a record
  with `conversationId` and `parentSessionId`. Nothing is copied or replayed on lacp's side.
- **Both request shapes decode.** T3 Code's alpha.3 request (`sessionId`, `cwd`, `mcpServers`, optional
  `additionalDirectories`) and beta.7's differ only in optional fields: beta.7 adds `cursorId`, `systemPrompt`
  and `configOptions`, and requires nothing alpha.3 lacks. `npm run acp:check` lists `session/fork` against the
  unstable schema with these differences, all intended: `systemPrompt` and `configOptions` are not read (lacp
  advertises neither `session.systemPrompt` nor `session.options`), `cursorId` is decoded as anything so that it
  can be refused, and `cursor`, `messageId` and `position` are extra fields decoded for the same reason.
- **A cut point is `-32602`, never a head fork.** lacp announces no `cursor_update`, so every non-null
  `cursorId` is invalid by the spec's own rule. A request without one forks the head, as the spec requires.
  Cut points would need lacp to announce cursors mapped onto Letta's row ids, which stop being valid past a
  compaction; not built.
- **The child is live on the response and also resumable.** Its runtime starts before the answer. T3 Code
  prompts it with no resume; Zed's flow (a resume of the open child with `replayFrom`) replays the copied rows.
- **A busy source is forked without waiting, and the child inherits no work in progress.** The spec lets an
  agent reject a fork while foreground work runs; lacp accepts it, because a turn can wait on the user without
  limit and Letta copies stored rows consistently. Run: during a running turn the child held the turn's prompt
  and none of its answer, answered its own prompt while the source's turn went on, and each kept its own end.
  During a pending approval the child started idle with no request, the source's request stayed open and
  unanswered, and the child's prompt ran.
- **The extra row Letta adds to a child forked during an approval is its environment reminder.** On the child's
  first prompt Letta stored a `tool_return_message` for the dangling call (`status: "error"`, "The agent harness
  automatically closed this stale pending tool call to recover from a client/server state desync …") and one
  `user_message` with an `otid` of its own whose text is the `<system-reminder>` about the execution
  environment. A replay shows the call as failed with that text and does not show the reminder. Before that
  first prompt a replay shows the call as finished, as any call a history leaves open: a known limit.
- **The source's stored rows do not change.** Read from Letta before the fork and after three prompts to the
  child, a fork of the fork, and a delete of the child, in a later lacp: equal each time. The child's rows had
  new ids and the source's prompt under the same `otid`.
- **A source that never had a prompt** forks into another empty session with the source's chosen model, effort
  and mode; nothing is sent to Letta. A `lacp-` id that is not open and has no conversation is `-32002`, where
  `session/resume` opens it as a new session: there is nothing to copy.
- **A fork that fails after Letta copied leaves no session.** The copy stays in Letta (lacp deletes no
  conversation, as for #13) and is marked forgotten in lacp, so it is not listed and does not open. If the
  marker cannot be written it lists under its own conversation id and opens.
- **Limits.** Memory is shared with the parent (same agent). After a compaction the child starts at the last
  summary. The child of a closed source does not get the source's permission mode. `parentSessionId` is not
  sent to clients. Letta's subagent fork also copies the toolset preference and client skills in a separate
  step, which the bare command does not do; lacp does not either.
- **T3 Code in the smoke** (`npm run smoke:t3`, T3 Code `0.1.17-nightly.20261214.6214`, its step 10): T3 offered "Fork from
  this response" on the thread's last response as soon as the capability was advertised and opened a new thread
  ("Forked from conversation"). It sent `session/fork` with the fork's first prompt, not at the click, in the
  alpha.3 shape with its own stdio MCP server in `mcpServers` and no cut point, then `session/prompt` for the
  returned session with no `session/resume`. The fork answered (`running`, `idle`) and showed the source's turn
  and its own, each prompt once, with no "Unsupported ACP update" row.
- **Not run:** Zed (its flow is exercised by the tests, from its source), and Letta Cloud (ids, what a child's
  history read returns, and the summary-first history are from Letta's docs).

Settled on 2026-12-14 for #33, with no change to what lacp sends: after a manual `/compact` no honest context
size exists, so the client's meter keeps the value from before until the next turn. Run on Letta Code 0.34.98
(local backend, throwaway home, scripted model, a 40,000-token window, a raw App Server connection), and read in
the installed package's source (`letta.js`).

- **No frame carries one.** A `/compact` through `execute_command` produced `slash_command_start`,
  `slash_command_end` and `execute_command_response`, and nothing else: no `usage_statistics`, no
  `summary_message`, no status frame. The answer holds the two message counts and the summary. `turn_finished`
  carried no `usage` in any turn, and `update_device_status` and `update_loop_status` have no token field.
- **`compaction_stats` is another quantity.** After `/compact` it is only on the stored `summary_message` row
  (`trigger`, `context_tokens_before`, `context_tokens_after`, `context_window`, `messages_count_before`,
  `messages_count_after`, `summary_source`). By the source both token fields are characters / 4 over the
  messages alone (text, thinking, tool-call names and arguments, a fixed figure per image); `after` is the
  summary's length / 4 plus the kept messages. Neither counts the system prompt, memory or tools. Run with
  `/compact all`: `usage_statistics.context_tokens` was 30,454 before, the row said 9,778 before and 1 after, and
  the next model call reported 21,105.
- **Not derived either.** `before - (stats before - stats after)` would mix a provider's token count with a
  character estimate, and Letta can recompile the system prompt after a compaction. lacp would be inventing it.
- **No request returns it.** `conversation_retrieve` and `agent_retrieve`, read right after a model call and
  again after the compaction, hold no token count (`llm_config.context_window` is the window, not the usage).
  The App Server has no context command: `execute_command` with `context` answers "Unknown command: context".
  The TUI's `/context` breakdown is `GET /v1/agents/{id}/context` on Letta's REST API, which the local backend
  does not serve and the App Server does not expose.
- **Letta Code's own meter is stale the same way.** The TUI shows `lastContextTokens`, set only from a
  `usage_statistics` chunk. Its `/compact` handler does not touch it, and `/context` uses the same number as its
  total.
- **An automatic compaction is not stale.** Letta compacts before the model request that would overflow, and
  that request's `usage_statistics` follows the summary in the same turn (`test/e2e.test.ts` asserts the order,
  and that a `/compact` turn has no `usage_update`).
- **"Unknown" was not sent.** ACP v2 beta.7 lets `usage_update` clear `used` with `null`. T3 Code's alpha.3
  decoder requires a number there and has no fallback for a known update type, so it would drop the update with
  a warning and show the old value anyway (`effect-acp/src/_generated/schema.gen.ts`, `UsageUpdate`, at the
  commit in `0002-evidence/t3.md`; read, not run). ACP v1 requires `used`. Zed was not checked. Worth another
  look when T3 Code takes patch fields.
- **Not run:** Letta Cloud. By the source the compaction runs on the server there, and the command's answer is
  built from the same three fields.

Done on 2026-12-14 for #21 (the tables above describe lacp before it), against Letta Code 0.34.98 on its local
backend with the scripted model, on throwaway homes. See "Additional directories" in `docs/architecture.md`.

- **Letta Code has no extra root for one session.** `runtime_start` carries `cwd`, `mode` and
  `workspace_sandbox`, which confines and adds nothing. `input` has no field for client context. The one list of
  extra directories is `permissions.additionalDirectories` in a settings file, which every session of that
  directory or that user shares (read in `letta.js`).
- **Letta's tools are not confined to the cwd in any mode (run).** In `unrestricted` a read, a write and a
  shell command in an unrelated directory ran unasked. In `acceptEdits` `Read` and `Write` there ran unasked and
  the shell was asked. In `standard` `Read` ran unasked anywhere, `Write` was asked in the cwd and outside it
  alike, `cat` was unasked in the cwd and asked outside it. The permission request has the same shape in both
  places. Only the title differs (a relative path or an absolute one).
- **Letta's own setting changes one thing (run).** With the directory in `permissions.additionalDirectories` of
  `<cwd>/.letta/settings.local.json`, `cat` there was no longer asked. The agent is told nothing more: its
  environment reminder names the current working directory only.
- **Decision: the roots are context, not a grant.** lacp advertises `session.additionalDirectories` on v2 and
  tells the agent the roots in a `<system-reminder>` text part ahead of the next prompt, once per change. That
  is the channel Letta's own listener uses for its reminders (`prependReminderPartsToContent`), and the text
  says the application sent it and the user did not type it. The roots also answer an MCP server's `roots/list`
  and `session/list`, and are kept in the session record. lacp does not write Letta's settings and answers no
  permission request itself, so no access changes. v1 does not advertise the field and ignores it.
- **Run:** `test/additional-directories.test.ts` (fake Letta), one test in `test/e2e.test.ts` (real Letta: the
  model quotes the root once, a `Write` there asks exactly as without the root, a resume without roots
  withdraws it), and step 11 of `npm run smoke:t3` with T3 Code 0.1.17-nightly.20261214.6214, which sends a
  project's tracked folder (`t3 project add --track`) on `session/new`, `session/resume` and `session/fork`
  once the capability is advertised.
- **Not run:** Zed (read in source: it sends its other worktrees once the capability is advertised and reads
  them back from `session/list`) and Letta Cloud.

Done on 2026-12-14 for #20, which closes R10 (the tables above describe lacp before it), against Letta Code
0.34.98 on its local backend with the scripted model. The finding: audio has no path to a model through Letta
Code today, so the `audio` prompt capability stays off.

- **Letta Code takes an audio part and drops it without a word.** Run: lacp, patched for the run to pass the
  part on, sent `create_message` with text and a 52-byte WAV as each of `{type:"audio",source:{type:"base64",…}}`,
  `{type:"input_audio",input_audio:{…}}` and `{type:"audio",mimeType,data}`. Each time the input was accepted,
  the turn ran, the model endpoint's request held the text only, and the stored message held the text only. No
  error and no notice. Audio labelled as an image fails the turn: "Failed to prepare image for model".
- **Read in the installed source:** the local backend keeps `text` and base64 `image` parts and skips every
  other (`localContentFromInputContent`). No model in its catalog lists an input other than `text` and
  `image`. The cloud client's user content is `TextContent | ImageContent` (`@letta-ai/letta-client` 1.12.1).
  There is no audio MIME list and no audio byte limit to document, because there is no audio input.
- **No per-model signal reaches lacp.** The catalog's `input` list is inside Letta Code and not in the App
  Server's model list. Seen on the same run: an image sent to the scripted model, which Letta registers as
  text-only, was also left out of the request without an error. Images stay advertised (not changed here).
  The #35 entry below looks at this closely: the model is sent a note in the image's place.
- **A prompt with an `audio` block is now answered `-32602`, on v1 and v2, before anything is held or sent.**
  It was replaced by a text note to the model, and the client was not told. Nothing of the prompt reaches
  Letta, no turn begins, its idempotency key stays unused, and the error names the content type and never
  carries the data. lacp does not read the audio, so malformed, mislabelled and large audio are answered
  alike. No transcription was added.
- **Clients:** Zed sends audio only when `session.prompt.audio` is advertised, and T3 Code builds no audio
  block (both by source, `0002-evidence/`), so neither reaches the error today.
- **Run:** `test/prompt-content.test.ts` (fake Letta) and one test in `test/e2e.test.ts` (real Letta: the
  rejection, the model's next request, and a replay by a later lacp have nothing of the audio). The scripted
  model's `DESCRIBE_INPUT` reports the content parts it received.
- **Not run:** Letta Cloud, a real provider, Zed. Revisit when Letta Code forwards audio: the patched run
  above is the check to repeat.

Done on 2026-12-14 for #22 (the tables above describe lacp before it), against Letta Code 0.34.98 on throwaway
homes, with no Letta account. The research, marked run or read, is in
[`0002-evidence/auth-status.md`](0002-evidence/auth-status.md).

- **`auth.status` is advertised and `auth/status` is served** on v2. The state comes from the backend the App
  Server reports, from whether Letta refused or started the last session request, and from which credential
  Letta Code would use (`LETTA_API_KEY`, or a stored login's presence). lacp reads and never tests a credential:
  `authenticated` means configured, as the schema defines it.
- **`auth/status_update` is sent only to a client that has asked**, and only on what lacp learns: a session
  request Letta refuses with `-32000`, one that starts after that, a sign-in found at the next session request
  or reported by `auth/login`, and a slow App Server's answer. A network or server failure changes nothing.
- **`auth/login` after a refusal starts the App Server again.** Run on Letta Code under Node: a running App
  Server keeps the login it started with, so a sign-in changed nothing until then.
- **`auth/logout` is refused** (`-32603`, `data.signedOut: false`) in place of `{}`. lacp signs nobody out: the
  login is Letta Code's and every Letta Code session on the machine shares it.
- **Not verified:** everything that needs a real Letta Cloud login (a stored login on a real host, an expired or
  revoked token, the keychain under Bun), a turn that fails for a credential, and Zed and T3 Code against this.
- v1 is as it was.

Settled on 2026-12-14 for #35, with no change to what lacp sends: an image goes to Letta Code whatever model
the session has, and lacp neither refuses nor warns, because nothing it can read says whether a model takes
images. Run on Letta Code 0.34.98 (local backend, throwaway home, the scripted model as two LM Studio models,
one of them `type: "vlm"`), and read in the installed package's source (`letta.js`). This corrects the #20
entry above on one point: the image is not left out without a word. The model is told.

- **The image is replaced per model request, not dropped at the door (run and read).** With the text-only
  model, the request held the text "(image omitted: model does not support images)" where the image was. With
  the model that takes images, it held the image (`image_url`, a data URL). The gate is in the model library
  the local backend uses (`downgradeUnsupportedImages` in `@earendil-works/pi-ai`, on the model's `input` list),
  applied each time a request is built.
- **The stored message keeps the image (run).** `conversation_messages_list` returned the user message with
  its base64 image part after a turn on the text-only model. After a change to the model that takes images,
  that earlier image reached the model with the next request, and the note was gone. Back on the text-only
  model, the note returned. A prompt lacp refused would never become visible this way.
- **Nobody but the model is told (run and read).** The turn ran and ended `end_turn`. No frame, no warning and
  no error followed, and the source has no user-facing text for this case. The TUI's paste path
  (`cli/helpers/clipboard.ts`) attaches an image without looking at the model. Whether the user hears of it is
  up to the model, which may or may not mention the note.
- **Loud versus quiet (run).** An image Letta Code cannot decode fails the turn on either model: "Failed to
  prepare image for model: Input buffer contains unsupported image format" (`stopReason: "error"`), and the
  message is not stored. A decodable image with a wrong or unknown MIME type is re-encoded and stored as
  `image/png`. So preparation fails loudly for every model, and the model's lack of image input is quiet. One
  more quiet path, read only: on a retry after an oversized local request the backend replaces the largest
  images with "[Image omitted from this provider retry…]".
- **How Letta Code decides a model's input (read).** Built-in providers carry `input` in the library's
  catalog. LM Studio: `type: "vlm"` or a `vision` capability at `/api/v0/models`. llama.cpp:
  `architecture.input_modalities` or `/props`. Ollama: a `vision` capability from `/api/show`. A provider mod
  declares `input` itself. A generic OpenAI-compatible endpoint, and any endpoint whose metadata request
  fails, is taken as text only: "unknown" and "takes none" are the same value inside Letta Code.
- **None of it reaches a client (run).** `list_models` entries for the two models differed in `id`, `handle`
  and `label` only (`updateArgs`: `provider_type`, `context_window`, `max_output_tokens`,
  `parallel_tool_calls`). `letta model list` rows hold `id`, `handle`, `label`, `context_window_limit`,
  `reasoning_levels` and `supports_structured_outputs`. `conversation_retrieve` and the `update_model` answer
  name the model and its settings. No field names an input type, so there is nothing to keep current across a
  model change or to resolve for an `auto` handle.
- **Decision: nothing.** Refusing or warning would need a guess (a table of model names in lacp, or lacp
  asking the endpoint itself), and a wrong guess refuses an image a model could have read. The `image` prompt
  capability stays advertised: it is per connection, most models take images, and the model is told when one
  was withheld.
- **Letta Cloud (read, not run).** The gate is in the local backend only. The cloud path sends the user
  content to Letta's server as it is (`TextContent | ImageContent`), and what the server does for a model
  without image input is not in this package.
- **Seen on the way, not changed:** a replay by lacp sends the text of a stored prompt and not its images, so
  a prompt that was an image alone is not replayed.
- **Run:** two tests in `test/prompt-content.test.ts` (fake Letta, v1 and v2: the image is sent on, also after
  a model change, and no notice follows) and one in `test/e2e.test.ts` (real Letta: both directions, the model
  change both ways, and `list_models` naming no input type, which fails when Letta Code starts to report one).
  The scripted model now serves `mock-vision-model` next to `mock-model`.
- **Not run:** Letta Cloud, a real provider, Zed, the TUI. Revisit when `list_models` carries a model's input
  types: refusing as for audio would then be a small change in `Prompt.supported`.

Decided on 2026-12-14 for #16, MCP over ACP: **no**. lacp does not advertise `session.mcp.acp`, sends no `mcp/*`
method, and skips a server offered only this way with a warning that names it. Nothing a user gets changed.
"Run" below is `npm run smoke:t3`, twice, on T3 Code `0.1.17-nightly.20261214.6214` (lacp's trace log); "read"
is the pinned sources of the evidence files, the schema in `schemas/acp/v2/`, and the RFD page
(<https://agentclientprotocol.com/rfds/mcp-over-acp>, as served on 2026-12-14).

- **No tool is gained (run and read).** T3 Code has one server of its own, `t3-code`, and offers it one way at
  a time: over ACP if the agent advertises it, else over HTTP for the flavors that opt in, else over stdio
  (`AcpSessionRuntime.ts:2411-2429`). All three reach the same endpoint: the stdio entry is T3's own
  `acp-mcp-bridge` command, and the ACP handlers post each message to that endpoint over HTTP
  (`mcpOverAcpBridge.ts`). Run: T3 sent the stdio entry on 10 of 11 `session/new` (its provider check sends
  none), on both `session/resume` and on the `session/fork`, lacp connected it every time and bridged its five
  tools (`delegate_task`, `orchestrator_capabilities`, `task_status`, `tool_call`, `tool_search`), no entry
  was skipped and no `mcp/*` frame went either way. The user's own servers ride along as stdio or HTTP entries
  in every list (`adapter.ts:1326-1384`). Zed passes stdio and HTTP servers only and has no `mcp/*` handler
  (`v2.rs:655-699`, read again for this). So no client offers a server that lacp cannot already reach.
- **T3 Code's draft is not the current one (read).** T3 speaks alpha.3: the agent sends `mcp/connect
  { serverId }` and gets a `connectionId`, sends `mcp/message { connectionId, method, params }` and gets the
  bare MCP result, and ends with `mcp/disconnect`. An MCP error comes back as an ACP `-32603`. beta.7 has
  `mcp/message` only, `{ serverId, requestId, method, params, sessionId?, toolCallId? }`, answered `{ result }`
  or `{ error }`, with ACP errors kept for the binding (`-32602`, `-32002`, `-32004`, `-32603`, `-32800`) and
  cancellation by `$/cancel_request`. The RFD says of the earlier drafts that they "are not compatibility
  commitments". The server entry (`{ type: "acp", name, serverId }`) and the capability (`session.mcp.acp`)
  are the same in both, and a client's `initialize` request says nothing about the transport.
- **So advertising it would take T3 Code's tools away.** T3 would send the ACP entry in place of the stdio
  one. A beta.7 `mcp/message` has no `connectionId`, which T3's decoder requires, and an alpha.3 `mcp/connect`
  is an unknown method to a beta.7 client. Either way the five tools that work today would be gone, and the
  only way to tell the two drafts apart is the client's name and version.
- **The current draft is also another MCP (read, the RFD).** It targets MCP `2026-07-28` and is stateless: no
  `initialize`, each request carries its protocol version and capabilities, tool list changes come through a
  long-lived `subscriptions/listen` request, and a provider sends no requests of its own, so no `roots/list`.
  lacp's MCP client (`src/mcp/McpClient.ts`) is the stateful one: `initialize`, `notifications/tools/list_changed`,
  `roots/list`. A third entry in `src/mcp/Transports.ts` would not be enough; it would need a second client.
- **What it would cost besides.** Requests bound to the owning session (`sessionId`, and the `toolCallId` lacp
  shows); a registration that lives as long as the ACP connection while lacp's servers live as long as a
  session, across close, resume, fork and an App Server restart; outer cancellation mapped onto
  `Frames.interruptMcpCall`; Letta's 5 minute limit per external tool; and one registration per server name when
  a client offers the same server twice (lacp has no duplicate-name check, R11).
- **What lacp does with such an entry (run on the fake, `test/mcp-over-acp.test.ts`).** It is skipped, on v1 and
  v2, on new, resume and fork; the session opens with its other servers; the client is sent no `mcp/*` method.
  The warning was reworded: `Skipping MCP server "t3-code": MCP over ACP (transport "acp") is not supported;
  lacp connects stdio and http servers`. **The old warning printed the whole skipped entry**, so an SSE or
  malformed entry put its `headers` and `env` in the log at the default level. Now a skipped entry is named by
  server and transport only. Still short of the spec: beta.7 wants `-32602` for an unsupported transport (R11).
- **The fixture** is `test/fixtures/t3-mcp-negotiation.json`: the `initialize` exchange and the server entry as
  run, and both drafts' ACP shapes as read. Sanitized by hand (bearer token, install path, port); every bearer
  token in both trace logs was then searched for in the working tree, with no match.
- **Not run:** Zed, T3 Code's ACP path (nothing advertises the capability to it here), and any beta.7 provider.
- **What would change this:** a client that offers a server over ACP only, with no stdio or HTTP entry for the
  same tools (an in-process server), on a draft lacp can tell from its `initialize`; or the transport leaving
  unstable. Until then the capability stays unadvertised, which `test/acp-server.test.ts` and
  `test/mcp-over-acp.test.ts` hold.

Done on 2026-12-14 for #37 (the "Seen on the way" line of the #35 entry above describes lacp before it),
against Letta Code 0.34.98 on its local backend, on throwaway homes with the scripted model.

- **A replay sends a stored prompt's images, in their places, under the prompt's id.** One chunk for each run
  of text and each image. A prompt that was an image alone is replayed. The blocks are those of the prompt's
  live echo, so the two agree. Reminder parts next to an image are dropped as before.
- **Stored shape (run).** `{ type: "image", source: { type: "base64", media_type, data } }`, the data in the
  row. Unchanged for an image within 2000 by 2000 pixels and 5 MiB of base64, otherwise a smaller JPEG or PNG.
- **Letta Cloud (read, not run).** `@letta-ai/letta-client` 1.12.1 types a source as `base64`, `url`, or
  `letta` (a `file_id`, with `data` and `media_type` optional), and Letta Code passes a history page through
  unchanged. Data in the row is sent as the image, a web URL as a `resource_link`, and anything else as a line
  of text in the image's place. Which of these Letta Cloud really returns was not seen.
- **Size: no limit added.** Letta Code sends no frame over 4 MiB, so a replay is under 40 MiB already.
- **Found on the way, not fixed: a history page over 4 MiB cannot be read at all (run and read).** Letta Code
  drops the answer without an error frame, lacp waits 60 seconds, and the replay fails. One stored image over
  4 MiB of base64 is enough, and so are a few large screenshots within 100 rows. This predates #37 and has no
  issue yet. A smaller page would not save a row that is itself too large, and every failed try costs the
  wait, so a fix wants an error from Letta Code or a way to read a row without its media.
- **Clients (read at the pinned commits).** T3 Code turns a replayed image into the text
  `[ACP image (image/png)]` and drops the data. Zed shows an "Image" mention that holds it.
- **Run:** `test/replay-images.test.ts` (fake Letta: v2 resume, v1 load, each source shape, reminders next to
  an image, echo against replay), two tests in `test/e2e.test.ts` (real Letta: the stored shape and a replay
  by a later lacp on v2 and v1, and the 4 MiB cap, which fails when Letta Code starts to answer a large page),
  and step 12 of `npm run smoke:t3` (T3 Code sends an attached image, resumes, and takes the replayed image).
- **Not run:** Letta Cloud, a real provider, Zed.

Done on 2026-12-14 for #38 (the "Found on the way, not fixed" line of the #37 entry above describes lacp before
it), against Letta Code 0.34.98 on its local backend, on throwaway homes with its deterministic backend.

- **A history with a page over 4 MiB replays.** A page that is not answered is read again 10 rows at a time,
  then 1. A row that is not returned alone is left out and read past, and the replay says so: the gap after
  `replay_complete` on v2 (#31), a notice at the message's place on v1. `session/load` and `session/resume`
  succeed and the session runs. `docs/architecture.md` ("A history Letta cannot return whole") has the detail.
- **Where the limit is (read).** `safeSocketSend` encodes every answer with `encodeWireJson`, which throws over
  `WIRE_LIMITS.SCOPE_BYTES` (4 MiB of the encoded frame; a base64 `read_file` answer has a larger one). The
  error goes to telemetry only, the send returns false, and no handler looks at that. So there is no error
  frame to react to, and nothing on stderr (run: none in the App Server's output).
- **One row can be over it (run).** An image of 5.1 MB of base64 is stored as it was sent, and its row is not
  returned at `limit: 1` from either direction.
- **No option makes a row smaller (read).** The query takes `limit`, `before`, `after`, `order`,
  `include_return_message_types` and `agent_id`. `before` and `after` are row ids: the rows before the first
  row with that id, or after it. An id that is no row's is ignored (run). `limit: 1` returns one row,
  `next_before` is its id, and `has_more` is found with a probe of Letta's own.
- **The way past (run).** `conversation_retrieve` returns `in_context_message_ids`, the ids of the
  conversation's messages in order, the unreturnable one's too, and `before: <its id>` returns the row before
  it. Reading from the other end (`order: "asc"`, `after`) was considered and not used: it cannot reach rows
  between two such messages.
- **Not waiting 60 seconds (run and read).** `app_server_info` is sent after each page request. On the local
  backend its answer never came before a 3.9 MB page (36 of 36), which took 13 to 28 ms, so a page still
  missing 2 seconds after it is taken as dropped. Other backends get 10 seconds, unmeasured.
- **Other answers.** `session/list` reads fewer conversations at a time when a page is dropped. `list_models`,
  `agent_retrieve`, `conversation_retrieve` and `runtime_start` are under the same limit and still time out
  when over it; none is likely to be.
- **Seen on the way, not lacp's:** after a restart of the App Server and one more turn, Letta Code's local
  backend returns a history that begins after a stored image of 3.9 MB or more, and lists only those ids. A
  small image does not do this. No issue yet.
- **Run:** `test/replay-unreadable.test.ts` (fake Letta that drops answers over a set size: a page that splits,
  a row in the middle, at the start, at the end, several, all, next to a summary row, no way past, with the
  cap, v1 and v2, `session/list`, and the drop signal itself), and two tests in `test/e2e.test.ts` (real Letta:
  two images over 4 MiB together replay whole; a conversation with a 5.1 MB image replays around it on v1 and
  v2, with the assertions that fail when Letta Code starts to answer such a page).
- **Not run:** Letta Cloud (whether its rows can be over 4 MiB, how long its pages take, and whether its
  conversation record lists the ids of rows older than the context), a real provider, Zed.

## Not determined

- Whether Letta's cloud backend returns `otid` on stored rows, and what its assistant ids look like.
- Whether Letta Code's dedup still holds after its one-hour expiry, and which ids replayed tool calls carry.
  (`ui-msg-N` ids do survive a compaction: see the #32 entry under "Settled since".)
- Whether a prompt Letta queued itself (`disposition: "queued"`) still runs after a cancel. lacp sends
  `abort_message` and nothing removes the input from Letta's queue. Needs a run against real Letta Code.
- Who has Zed's `acp-beta` flag by server assignment, and how Zed's panel shows an accepted prompt that was
  never echoed.
- Which T3 Code release first handled `notice`, and which user action makes Stop send `session/close`.
- Whether every beta.7 reply decodes against T3 Code's alpha.3 schemas. What lacp sends today does.
- `session/fork` on Letta Cloud: whether row ids are shared or copied, what a child's history read returns, and
  whether a child of a compacted conversation starts at the last summary as Letta's docs say.
- Zed was not run. Its behavior here is read from its source and SDK types.

## Repeating this review

The procedure is in [`docs/development/acp-schema-review.md`](../development/acp-schema-review.md): update the
vendored schema, run `npm run acp:check`, read the upstream changelog, then check by hand what the script
cannot see. Record the result as the next numbered document here, with the commits reviewed and what was run.
