# Zed's beta-flagged ACP v2 client, read from source (for lacp #23)

Date of reading: 2026-12-13.

## Sources and method

- `zed-industries/zed` at `3c13985892fd12d6d262cc60500da974f4240baa` (committed 2026-12-13T19:42:29Z).
  `gh api repos/zed-industries/zed/compare/3c13985...main` reports **identical, 0 ahead**: the pinned commit is
  the tip of the default branch today, so there is no drift to report. Last commits touching the files:
  `v2.rs` and `acp_thread.rs` 2026-12-10 (`a663519dcc`, "Update to ACP SDK 5.8.0"), `session_updates.rs`
  2026-12-10 (`f556ceff86`, session/fork), `acp.rs` 2026-11-23, `submission.rs` 2026-11-02.
- Files read (fetched one by one into a scratch directory, nothing executed):
  `crates/agent_servers/src/acp.rs`, `acp/v2.rs` (non-test part, lines 1-2191, plus two tests),
  `acp/session_updates.rs`, `acp/terminal_updates.rs` (grep only), `crates/acp_thread/src/acp_thread.rs`
  (selected functions), `acp_thread/src/submission.rs`, `connection.rs` (grep), `cursors.rs`,
  `crates/feature_flags/src/{flags,feature_flags,store}.rs`, root `Cargo.toml`.
- ACP types: crates.io tarballs of `agent-client-protocol 5.8.0` and `agent-client-protocol-schema 1.24.0`,
  unpacked and read (not built).
- Everything below about what Zed "would do against lacp" is **derived from reading types and handlers**.
  Nothing was run: no Zed build, no smoke test. Treat those statements as predictions to confirm.
- Line numbers are for the pinned commit. `v2.rs`, `acp.rs`, `session_updates.rs` are under
  `crates/agent_servers/src/acp/` (`acp.rs` one level up); `acp_thread.rs`, `submission.rs`, `connection.rs`,
  `cursors.rs` are under `crates/acp_thread/src/`.

Legend used below: **TYPE** = the Rust type exists in the SDK but no Zed code uses it. **HANDLED** = Zed code
acts on it. **GATED(flag)** = behind the `acp-beta` feature flag. **GATED(cap)** = behind an agent capability
check.

## 1. Which schema version Zed's types are

- Root `Cargo.toml:518`: `agent-client-protocol = { version = "=5.8.0", features = ["schemars", "unstable", "unstable_protocol_v2"] }`.
- `agent-client-protocol 5.8.0` (published 2026-12-10) depends on `agent-client-protocol-schema =1.24.0`
  (published 2026-12-09), built from `agentclientprotocol/agent-client-protocol` commit `e77d2c9`.
- At that commit `schema/v2/CHANGELOG.md` has an empty `[Unreleased]` and its newest release is
  **`2.0.0-beta.6` (2026-12-09)**. So Zed's v2 types are **beta.6, not beta.7**.
- The issue's reference commit `6cfd016` is 18 commits ahead of `e77d2c9`. In `schema/v2/` the diff touches only
  `schema.unstable.json` (+191 -3), `meta.unstable.json` (+1), `CHANGELOG.md` (+11) and `Cargo.toml`.
  **`schema/v2/schema.json` (stable) is unchanged between them.** I did not read the 11 changelog lines, so
  "that commit is beta.7" is the issue's claim, not something I verified.
- The SDK's `unstable` feature turns on: agent skills, end-turn token usage, LLM providers, **MCP-over-ACP**,
  prompt suggestions, quota, session archive, **session cursors**, **session fork**, **session options**,
  session status. So all of those are at least TYPE in Zed. Which ones have handlers is in section 4.
- A newer SDK exists (5.9.0, 2026-12-11). Zed has not taken it.

## 2. How v2 is enabled, and fallback to v1

- **GATED(flag)**. `acp.rs:146`: v2 is tried only when `cx.has_flag::<AcpBetaFeatureFlag>()`. Otherwise Zed goes
  straight to `v1::connect` (`acp.rs:167`).
- The flag: `feature_flags/src/flags.rs:19-28`, name `"acp-beta"`, a presence flag with no overrides, so the
  trait defaults apply (`feature_flags.rs:122-132`: on for staff, not on for all). Resolution
  (`store.rs:165-188`): on when (debug build **or** staff) and `ZED_DISABLE_STAFF` is unset; else on if the
  server sent the flag for this user; a `feature_flags` settings override is honoured only for staff or debug
  builds. **Who has it server-side cannot be determined from source.** A release build used by a non-staff user
  without the server flag sends `protocolVersion: 1`.
- `initialize` Zed sends (`v2.rs:254-260`, `413-424`): `protocolVersion: 2`,
  `info: { name: "zed", version: <app version>, title: <release channel display name> }`,
  `capabilities: { elicitation: { form: {}, url: {} } }`, plus `auth: { terminal: {} }` **only** when the agent
  is a registered external agent in Zed's agent server store (`v2.rs:410-422`). No other client capability is
  set. It is a pure v2-shaped request (no v1 `clientInfo`/`clientCapabilities`), unlike T3's hybrid.
- Outcome handling (`v2.rs:425-443`): `Initialized` -> v2. `LowerVersion` -> `UnsupportedVersion`. A JSON-RPC
  error that is `-32022` with `data.requested == 2` and `data.supported` containing 1 and not 2
  (`acp.rs:183-199`) -> `UnsupportedVersion`. Anything else is a hard error.
- Fallback (`acp.rs:155-180`): on `UnsupportedVersion` or `InvalidInitializeResponse` (the recorded initialize
  result failed to decode as v2 with a parse or invalid-params error, `acp.rs:201-240`), Zed calls
  `v1::connect`, which **spawns the agent process again** (test at `acp.rs:1578`: "fallback must launch a fresh
  process"). If v1 then fails, the error carries both failures (`acp.rs:121-135`).
- Zed's own test table (`acp.rs:1354-1367`) covers: v1-shaped response to a v2 request -> v1; a response labelled
  `protocolVersion: 2` but with v1 fields (`agentInfo`, `agentCapabilities`) -> falls back to v1; malformed v2
  -> falls back.

## 3. `session/prompt`, the receipt, and the echo (issue #8)

- Zed sends `PromptRequest::new(sessionId, content)` (`v2.rs:2155`). It sets **no `idempotencyKey`** (TYPE only;
  the field exists on the SDK's `PromptRequest`). No `_meta`.
- Prompt content is validated client-side against `capabilities.session.prompt` before sending
  (`v2.rs:95-111`): text and resource links always; image, **audio**, embedded resource only when the matching
  marker is advertised. Otherwise the submission fails locally with "Prompt content is not supported by this
  agent".
- The response must be `{ messageId }` (required field). Zed stores it as the submission's receipt.
- **Zed does not draw the user's message itself on the v2 path.** `AcpThread::submit` (`acp_thread.rs:7662-7677`)
  registers a submission and, for the receipt transport, only sends the request. The optimistic local bubble
  exists only on the v1 ("Completion") path (`acp_thread.rs:7769-7785`). In v2 the transcript's user message
  is created by the agent's `user_message` or `user_message_chunk` update (`acp_thread.rs:5735-5786`).
- Matching: a submission is `Accepted { receipt, echoed }`.
  - If the echo came first, `echoed` is computed when the receipt settles by looking for a user entry whose
    `messageId` equals `receipt.messageId` (`acp_thread.rs:4963-4970`).
  - If the receipt came first, any later update to a keyed user message runs
    `observe_submission_echo(messageId)` (`acp_thread.rs:5841-5853`), which flips `echoed` on the submission
    whose receipt has the same id (`submission.rs:309-322`).
  - Match is by **exact `messageId` equality only**. Content is not compared. Both orders are tested
    (`v2.rs:4003-4090`).
- An accepted but un-echoed submission is "unsettled" (`submission.rs:144-150`). Consequences visible in
  `acp_thread`: `has_unsettled_submissions()` stays true, so `cancel` sends `session/cancel` even when the
  session is idle (`acp_thread.rs:8082-8085`); `is_idle_for_retention()` stays false
  (`acp_thread.rs:4795-4798`); the record is kept as "recoverable" and never pruned
  (`submission.rs:152-160`, `341-348`). **I did not read `agent_ui`, so I cannot say how the panel presents an
  unsettled submission** (for example whether it keeps the draft). That is the main open question for #8 on Zed.
- **The receipt does not end anything.** Activity is driven only by `state_update` (section 5). So Zed does not
  have T3's "stays running" failure from #8: with the echo off, Zed would go idle correctly but show **no user
  message** and keep the submission unsettled.
- The prompt response is applied in wire order relative to notifications (`ordered_response`,
  `v2.rs:1214-1304`), so "echo, running, then receipt" and "receipt, then echo" both work.
- No retry for receipt submissions: `V2SessionSubmissions` does not override `supports_retry`
  (`connection.rs:436-438` default `false`).

## 4. Session updates: what is handled

The dispatch is `session_updates.rs:207-298` (wire -> internal enum) and `300-397` (apply). All of these are
**HANDLED** with **no agent capability check** unless noted.

| Update                                           | What Zed does                                                                                   | Where                                                     |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `user_message` / `user_message_chunk`            | upsert / append to the user entry keyed by `messageId`; settles the echo                        | `session_updates.rs:314, 325`; `acp_thread.rs:5423, 5658` |
| `agent_message` / `agent_message_chunk`          | upsert / append keyed by `messageId`                                                            | `:315, 328`                                               |
| `agent_thought` / `agent_thought_chunk`          | same, as thought                                                                                | `:318, 331`                                               |
| `session_message` / `session_message_chunk`      | cross-session message views (subagents)                                                         | `:319-324`                                                |
| `tool_call_update`                               | upsert by `toolCallId`, patch semantics (omitted = keep, `null` = reset)                        | `:334`; `acp_thread.rs:6734`                              |
| `tool_call_content_chunk`                        | append                                                                                          | `:337`                                                    |
| `plan_update` (`items`, `markdown`)              | replace the plan with that `planId`; an unknown plan `type` replaces it with an empty item list | `:243-263`                                                |
| `plan_removed`                                   | remove by `planId`                                                                              | `:348`                                                    |
| `terminal_update` / `terminal_output_chunk`      | separate pre-handler; invalid base64 in a snapshot is ignored, in a chunk it is rejected        | `acp.rs:583-627`; `terminal_updates.rs`                   |
| `session_info_update`                            | title / updatedAt; also forwarded to the session list                                           | `:358`; `acp.rs:1066-1070`                                |
| `available_commands_update`                      | replace the command list                                                                        | `:362`                                                    |
| `config_option_update`                           | replace config options                                                                          | `:366`; `acp.rs:1032-1046`                                |
| `usage_update`                                   | token usage                                                                                     | `:372`                                                    |
| `state_update`                                   | section 5                                                                                       | `:376`                                                    |
| `notice`                                         | pushed as a notice                                                                              | `:377`                                                    |
| `compaction_update` / `compaction_summary_chunk` | upsert by `compactionId` / append summary                                                       | `:381-388`; `acp_thread.rs:6290-6340`                     |
| `replay_complete`                                | marks that session's replay finished (section 6)                                                | `:313`; `acp.rs:984-992`                                  |
| `cursor_update`                                  | remembered only to pick a fork cursor (unstable)                                                | `:389`; `cursors.rs`                                      |
| `subagent_update`                                | creates or patches a child session (section 8)                                                  | `acp.rs:998-1023`                                         |

- **Not handled (TYPE only):** `prompt_suggestions_update` is compiled in (the `unstable` feature) but has no
  arm, so it goes down the unknown path.
- **Unknown update:** the SDK decodes an unrecognized `sessionUpdate` value into `SessionUpdate::Other`. Zed's
  conversion returns `Err` for it (`session_updates.rs:287-290`), the handler returns
  `Handled::No { retry: false }` (`acp.rs:642-649`), and the SDK **ignores an unclaimed notification with a
  debug log** (`agent-client-protocol 5.8.0`, `src/jsonrpc/incoming_actor.rs:623-629`). Nothing is shown to
  the user and the connection is unaffected. Unknown enum values inside known updates (tool kind, status,
  stop reason, state, diff operation, notice severity, plan entry status) decode into `Other`/`Unknown`
  variants rather than failing.
- An update for a session Zed does not know is dropped with a warning (`acp.rs:1055-1060`), except while a
  `session/new` is in flight: then updates are staged (up to 1024 updates / 16 MiB) and applied after the
  response (`session_updates.rs:10-151`, `v2.rs:1444-1483`).
- A handler error on one update is logged and the update skipped (`acp.rs:1071-1072`).

## 5. `state_update`, cancellation, agent-started turns

- **HANDLED**, and it is the only source of busy/idle in v2 (`acp_thread.rs:5052-5145`,
  `submission.rs:439-455`). States: `running`, `idle`, `requires_action`, `unknown`; any other value shows as
  running (`submission.rs:405-413`).
- A new "activity" starts on the first `running`/`requires_action` while not in progress, and ends on `idle`.
  On that idle Zed flushes streaming text and emits `Stopped { stopReason }`; `max_tokens`, `refusal` and
  `error` mark the thread as errored (`acp_thread.rs:5099-5120`). Repeated idle snapshots are harmless.
- Idle may carry `usage` (unstable) and `background` work; both optional.
- `requires_action` is what makes Zed show "waiting for confirmation" (`acp_thread.rs:4725-4728`). A pending
  permission request alone does not.
- **Agent-started turns are native.** Activity is not tied to a prompt: Zed's own test sends an unprompted
  `running` ("autonomous running", `v2.rs:4012-4024`) and later an idle "with no prompt RPC". Child sessions
  are "agent-owned" and cannot be prompted (`acp_thread.rs:7679-7689`).
- **Cancel** (`acp_thread.rs:8068-8113`, `v2.rs:1825-1830`): Zed sends the `session/cancel` notification when
  the session is not idle or has an unsettled submission, then **waits for a reported `idle`**. It does not
  invent idle locally and does not withdraw the pending prompt request. If the connection drops first the wait
  fails.
- On cancel Zed does **not** answer open permission requests itself in v2
  (`answers_permission_requests_on_cancel` is `false`, `v2.rs:1760-1764`). It expects the agent to send
  `$/cancel_request` for the ones that belonged to the cancelled work, and answers those `cancelled`
  (`acp.rs:1134-1155`). It only marks in-progress foreground tool calls as cancelled as a display hint.
- After a resume, if the agent sent no `state_update` before the response, Zed logs "Agent resumed the session
  without reporting its current foreground state; activity remains unconfirmed" and leaves the thread
  unconfirmed (`v2.rs:1137-1141`).

## 6. Session list, resume, replay, close, delete, fork

- **Gate for all of these:** `capabilities.session` must be present. List, resume and close have **no
  finer capability** in v2 (`v2.rs:1537-1543`, `1606-1608`, `1924-1925`).
- **List: HANDLED.** `session/list` with `cwd`, `cursor`, `_meta` (`v2.rs:1952-1959`). Reads `sessionId`,
  `cwd`, `additionalDirectories`, `title`, `updatedAt`, `_meta`, `nextCursor` (`v2.rs:1962-1988`). An entry
  that fails to decode (for example no `cwd`) is silently skipped by the SDK (`VecSkipError`).
- **Resume: HANDLED.** One method for both of Zed's operations (`v2.rs:1010-1212`): "load" sends
  `replayFrom: { type: "start" }` (`v2.rs:1090-1092`); "resume" omits `replayFrom`. Always sends `cwd`,
  `additionalDirectories` (empty unless gated in), `mcpServers`. Zed only ever sends `start`; no cursor-based
  `replayFrom`.
- **`replay_complete`: HANDLED, with a fallback.** Each session, including each child, has its own marker
  (`acp.rs:531-546`). For agents that send none, **the `session/resume` response certifies the replay**
  (`v2.rs:1129-1136`, comment: "For older agents that omit a marker, the response still certifies their
  replay"). The marker only changes behaviour for subagents: during a parent's replay, a child's
  `subagent_update` state and capabilities are treated as history and a child's own `state_update` is dropped
  (`acp.rs:1007-1031`). For a root session without children the marker has no visible effect in this code.
- **Close: HANDLED.** `session/close` (`v2.rs:1615-1732`). `-32002` (resource not found) counts as success
  (`v2.rs:1694-1700`, `acp.rs:792-798`). Dropping a view does **not** close the session in v2
  (`v2.rs:1766-1769`); close is explicit and Zed treats it as cancelling the agent's work. Zed also closes a
  session it created but could not deliver (`acp.rs:839-857`).
- **Delete: GATED(cap) `session.delete`** (`v2.rs:1930`, `1996-2020`). `session/delete { sessionId }`; `-32002`
  is success; not allowed for child sessions; does not close an open session first.
- **Fork: GATED(cap) `session.fork`** (unstable; `v2.rs:1567-1604`). Sends `sessionId`, `cwd`, optional
  `cursorId`, `additionalDirectories`, `mcpServers`; expects `sessionId` back, then opens the new session with
  a replaying resume. The cursor is the last `cursor_update` anchored after the final entry that advertises
  fork; without one Zed forks with no cursor (`cursors.rs:44-56`).
- **Set title: GATED(cap) `session.title`** (`v2.rs:1901-1922`): `session/set_title`, expects `title` back.
- **Initial config options on `session/new`: GATED(flag) and GATED(cap) `session.options`**
  (`v2.rs:846-855`, `1405-1409`). Independently, Zed applies saved defaults after creation with ordinary
  `session/set_config_option` calls (`v2.rs:885-961`).
- `session/set_config_option`: sends `{ sessionId, configId, type: "id" | "boolean", value }`; Zed first checks
  the value is one the session offered (`v2.rs:2039-2061`).
- **System prompt:** TYPE only. `session.systemPrompt` and the request field exist in the SDK; no Zed code
  reads or sets them.

## 7. Other features asked about

| Feature                                                    | Status in Zed                                                                                                                                     | Evidence                                                                                                                                                                                                    |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Elicitation (`elicitation/create`, `elicitation/complete`) | **HANDLED**; client capability `elicitation.form` and `.url` always advertised on v2                                                              | `v2.rs:413-417`; `acp.rs:703-731`, `1160-1312`. Session and request scopes; a request-scoped one must name a request Zed has in flight (`acp.rs:1234-1242`); `$/cancel_request` -> answers `action: cancel` |
| `compaction_update`                                        | **HANDLED**, no capability check                                                                                                                  | section 4                                                                                                                                                                                                   |
| `subagent_update`, per-child replay                        | **HANDLED**, no capability check ("v2 includes subagents in every session", `acp.rs:275-277`, `v2.rs:1610-1613`)                                  | section 8                                                                                                                                                                                                   |
| `idempotencyKey`                                           | **TYPE only**; never sent                                                                                                                         | `v2.rs:2155`                                                                                                                                                                                                |
| `additionalDirectories`                                    | **GATED(cap) `session.additionalDirectories`**; otherwise Zed sends only the first work dir                                                       | `v2.rs:646-650`, `1771-1777`                                                                                                                                                                                |
| Audio prompt blocks                                        | **GATED(cap) `session.prompt.audio`**, checked before sending                                                                                     | `v2.rs:104`. Whether Zed's UI can produce an audio block: not determined                                                                                                                                    |
| `auth/status`, `auth/status_update`                        | **GATED(cap) `capabilities.auth.status`**; one `auth/status` request at connect, then notifications                                               | `v2.rs:448-453`, `1783-1795`; `acp.rs:679-687`                                                                                                                                                              |
| `auth/login`                                               | only for `type: "agent"` methods; terminal methods run the agent command in a Zed terminal, and need the client `auth.terminal` capability        | `v2.rs:494-542`                                                                                                                                                                                             |
| `auth/logout`                                              | offered whenever `authMethods` is non-empty                                                                                                       | `v2.rs:544-546`                                                                                                                                                                                             |
| `tool_call/cancel`                                         | **HANDLED, gated per tool call**: only sent when that tool call's own `capabilities` advertise cancel                                             | `acp_thread.rs:8034-8048`; `v2.rs:1832-1850`                                                                                                                                                                |
| `terminal/cancel`                                          | same, per terminal                                                                                                                                | `acp_thread.rs:8051-8066`; `v2.rs:1852-1870`                                                                                                                                                                |
| MCP-over-ACP                                               | **TYPE only**. Zed passes only `stdio` and `http` servers, each **GATED(cap)** on `session.mcp.stdio` / `.http`, and registers no `mcp/*` handler | `v2.rs:655-699`; `acp.rs:658-732`                                                                                                                                                                           |
| Permission requests                                        | **HANDLED**; needs at least one option and unique option ids; a `tool_call` subject is applied as a `tool_call_update` first                      | `acp_thread.rs:6997-7047`                                                                                                                                                                                   |

## 8. Subagents in a little more detail

- The first `subagent_update` naming a session creates a child thread on the same connection; later ones patch
  it (`acp.rs:864-970`). The child's updates are ordinary `session/update` notifications with the child's
  `sessionId`.
- A child cannot be prompted, loaded, closed or deleted by Zed (`v2.rs:578-580`, `1022-1026`, `1623-1628`,
  `2000-2007`); its config options are read-only (`acp.rs:490-517`).
- A child's `state_update`, or the `state` field on the parent's `subagent_update`, sets the child's activity
  (`acp.rs:1017-1031`).

## 9. Zed against lacp as it is today

lacp's v2 surface: `src/acp/V2.ts`, `src/acp/ProjectV2.ts`, `src/agent/AcpServer.ts` (main at `d2ec29c83`).

### Would negotiate

Zed's `initialize` decodes with lacp's `V2.InitializeRequest` (`info` with `name`, `title`, `version`;
`capabilities.elicitation` and optional `auth.terminal`), so lacp answers v2 (`AcpServer.ts:287-310`). lacp's
response (`protocolVersion: 2`, `info`, `capabilities.session`, `authMethods`) matches the SDK's
`InitializeResponse`. With `LACP_ACP_VERSION=1`, lacp answers v1-shaped and Zed should relaunch it and connect
as v1 (section 2). **Only users with the `acp-beta` flag ever reach v2.**

### Things Zed would mishandle

1. **Slash commands are dropped. (highest confidence, not smoke-tested)**
   In beta.6 `AvailableCommand` is a union tagged by `type`, with `"command"` the standard variant
   (`agent-client-protocol-schema 1.24.0`, `src/v2/client.rs`, `enum AvailableCommand`; the fallback variant
   also requires `type`, `client.rs:3555-3585`). lacp sends `{ name, description, input }` **without `type`**
   in three places: the `session/new` and `session/resume` responses (`AcpServer.ts:79-84`, `229`, `249`) and
   `available_commands_update` (`ProjectV2.ts:123-130`; schema `V2.ts:174-179`). The SDK decodes these lists
   with `VecSkipError`, so each entry fails and is **silently skipped**: Zed ends up with an empty command
   list and no error. Fix is `type: "command"` on each entry. Check what T3 does with the extra key before
   changing it.

2. **With `LACP_ECHO_PROMPTS=false`, the user's message never appears and the submission never settles.**
   Zed has no local bubble in v2 (section 3). The default is now on (`Config.ts:85`, `Cli.ts:103-108`), and
   the echo id equals the receipt id (`Agent.ts:686`, `782`), so the default configuration is right for Zed.
   The opt-out is therefore not just nonstandard: for Zed it removes the user's turn from the transcript.
   History replay is unaffected because it uses `user_message_chunk` (`Translator.ts:439`), which the echo
   switch does not filter (`ProjectV2.ts:187`).

3. **Extra project roots are silently left out.** lacp does not advertise `session.additionalDirectories`, so
   Zed sends only the first work dir (`v2.rs:646-650`). This is Zed doing the right thing with the capability,
   but the user of a multi-root project gets no signal. See #21.

4. **Logout looks like it worked.** When lacp offers the terminal method, Zed shows logout; lacp's
   `auth/logout` returns `{}` and does nothing (`AcpServer.ts:256-262`). See #22.

### Things that work as lacp sends them (by type reading)

- `state_update`: `{ state: "idle", stopReason, error }` matches the SDK's flattened stop reason; `running` and
  `requires_action` are sent, and lacp does send `requires_action` around approvals (`Frames.ts:284`).
- `user_message`, `*_chunk` with `messageId`, `tool_call_update`, diffs (`changes` + `git_patch`),
  `terminal_update` (base64 `output.data`, `exitStatus`), `plan_update` (`items`), `config_option_update`,
  `session_info_update`, `usage_update`, `notice` (Zed is not `t3-code`, so it gets real notices).
- `session/request_permission` with a `tool_call` subject, and Zed's `{ outcome: { outcome: "selected", optionId } }`
  / `cancelled` answers.
- `session/resume`: lacp emits the state snapshot before the response (`AcpServer.ts:199-202`, `246`), which is
  what Zed wants; no `replay_complete`, so Zed uses its response fallback.
- `session/set_config_option` with `type: "id"`; `session/list`; `session/close`.
- Cancel: lacp reports `idle` with `cancelled`, which is what Zed waits for. If Letta never acknowledges, Zed
  waits up to lacp's 15 s local timeout.
- MCP: lacp advertises `mcp.stdio` and `mcp.http`, so Zed passes the project's context servers in the v2 shape
  lacp decodes.

### Not sent by Zed because lacp does not advertise it

`session/delete`, `session/fork`, `session/set_title`, initial `configOptions`, `additionalDirectories`,
audio, `auth/status`. Not sent at all by Zed today: `idempotencyKey`, `systemPrompt`, any MCP-over-ACP method.

## 10. Mapping to lacp issues #10 to #22

| Issue                           | What Zed sends or expects                                                                                                                                                                                | Against lacp today                                                                                                                                                                     |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **#10** elicitation forms       | Always advertises `elicitation.form` and `.url` on v2. Handles `elicitation/create` (session or request scope) and `elicitation/complete`; answers `cancel` on `$/cancel_request`.                       | lacp sees the capability and sends nothing. No effect. Zed is a ready consumer.                                                                                                        |
| **#11** compaction              | Handles `compaction_update` (upsert by `compactionId`, status, error) and `compaction_summary_chunk`. No capability needed. On a v1-style local cancel it marks an in-progress compaction cancelled.     | lacp sends none; `/compact` looks like an ordinary turn.                                                                                                                               |
| **#12** fork                    | Needs `session.fork`. Sends `session/fork` with optional `cursorId` (from `cursor_update`), expects `sessionId`, then resumes it with `replayFrom: start`. Without cursors it asks for a head fork.      | Not advertised, so Zed offers no fork. A head-only fork needs no `cursor_update` from lacp.                                                                                            |
| **#13** delete                  | Needs `session.delete`. Sends `session/delete { sessionId }`; treats `-32002` as success; does not close an open session first.                                                                          | Not advertised, so no delete action. lacp must decide what happens for a session that is still open.                                                                                   |
| **#14** `replay_complete`       | Tracks the marker per session; falls back to the resume response when absent. Only matters to Zed once child sessions exist. Warns if no `state_update` precedes the resume response.                    | Works through the fallback. Adding the marker is safe for Zed. Order Zed tolerates: history, marker, state, response.                                                                  |
| **#15** `idempotencyKey`        | Never sent. No receipt retry.                                                                                                                                                                            | No Zed consumer. Nothing to observe.                                                                                                                                                   |
| **#16** MCP-over-ACP            | Types compiled in, no handlers, only `stdio`/`http` passed, gated on `session.mcp.*`.                                                                                                                    | Zed uses lacp's existing bridge. Zed gives no reason to move.                                                                                                                          |
| **#17** child sessions          | Handles `subagent_update`, child streams, per-child `replay_complete` and state. No capability to detect; in v2 Zed takes them from any agent.                                                           | lacp sends none; Zed sees the held parent turn. There is **no capability by which lacp can tell Zed supports this**; it would have to go by client name (a quirk) or protocol version. |
| **#18** `tool_call/cancel`      | Sent only for a tool call whose `capabilities` advertise cancel.                                                                                                                                         | lacp never sets tool call capabilities, so never sent.                                                                                                                                 |
| **#19** `terminal/cancel`       | Same, per terminal `capabilities`.                                                                                                                                                                       | Never sent.                                                                                                                                                                            |
| **#20** audio                   | Refuses to send audio unless `session.prompt.audio`.                                                                                                                                                     | Not advertised; an audio block would fail in Zed before reaching lacp.                                                                                                                 |
| **#21** `additionalDirectories` | Sent on new, resume and fork only when `session.additionalDirectories`; otherwise dropped client-side. Reads them back from `session/list`. Refuses to reopen an open session with a different root set. | Dropped silently (item 3 above).                                                                                                                                                       |
| **#22** auth status             | Needs `capabilities.auth.status`. Sends `auth/status` once at connect and takes `auth/status_update`.                                                                                                    | lacp advertises no `auth` capability, so Zed never asks. Logout is offered and is a no-op (item 4).                                                                                    |

**Untracked gaps this reading surfaced**

- `availableCommands` entries need `type: "command"` (item 1). Not covered by #10 to #22.
- lacp's `V2.ts` header still says `2.0.0-alpha.9`; Zed is on beta.6.
- lacp advertises neither `session.title` (stabilized in beta.6) nor `session.systemPrompt`; Zed uses the
  first and ignores the second.
- `requires_action` matters to Zed's "waiting for confirmation" state; lacp already sends it, worth a
  regression check.
- Zed leaves permission requests open on cancel and relies on the agent's `$/cancel_request`. lacp's docs say
  it sends that when a turn ends; worth a test with a Zed-shaped client.

## 11. What I could not determine

- Who actually has `acp-beta` (server-side flag assignment).
- How Zed's panel (`crates/agent_ui`) presents an accepted but un-echoed submission. I read `acp_thread` only.
- Whether Zed's UI can produce audio prompt blocks.
- Real behaviour: nothing was run. In particular item 1 (commands skipped) is from the Rust types and the
  `VecSkipError` attribute, not from a session.
- What the SDK does with a `session/update` whose known variant fails to decode (as opposed to an unknown
  variant). I did not trace that path.
- Whether upstream commit `6cfd016` is tagged beta.7, and what its 11 changelog lines say.
- Whether lacp ever emits explicit `null` for patch fields (`title`, `status`, `content`…). Zed gives `null`
  reset semantics there; lacp's projector passes values through, so it depends on the domain events.
