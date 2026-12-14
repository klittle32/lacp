# ACP v2 Preview (beta.7) versus lacp: upstream findings for issue #23

Date of review: 2026-12-13. lacp at `d2ec29c83` (package version 0.2.4).

Upstream: `agentclientprotocol/agent-client-protocol` at commit `6cfd016aa671d049c7ae35a0354f09b68168050c`,
fetched to a scratch directory (data only, nothing run from it).

## How to read the evidence

- `schema:$defs/X` is `schema/v2/schema.json` at the pinned commit. `unstable:$defs/X` is `schema/v2/schema.unstable.json`.
- `meta.json` and `meta.unstable.json` are the method lists in `schema/v2/`.
- `doc:<page>:<line>` is `docs/protocol/v2/<page>.mdx` at the pinned commit. `draft:<page>:<line>` is `docs/protocol/v2/draft/<page>.mdx`.
- `CL:<line>` is `schema/v2/CHANGELOG.md`.
- lacp evidence is `path:line` in this repository.

## Method and limits

Everything below comes from reading files. Nothing was run against a client or against Letta.
What I could not determine is listed in section 7.

I read these upstream pages in full or by every MUST/SHOULD line: prompt-lifecycle, session-setup, cancellation,
session-titles, agent-plan, session-delete, extensibility, initialization, error, transports, tool-calls, content,
session-config-options, slash-commands, session-list, overview, elicitation, and `draft/session-fork`.
I read only the status rules of authentication. I did not read subagents, security or migration.

---

## 1. What changed from alpha.9 to beta.7 (changelog order, oldest first)

Entries marked **wire** change what goes on the wire for something lacp implements. The rest are new features or text.

### alpha.10, 2026-10-27 (CL:253-302)

- **wire** `type` discriminator added to available commands (#2494, CL:261). lacp still sends commands without it. See G4.
- **wire** Null request IDs disallowed (#2499, CL:260).
- **wire** `ToolCallLocation.line` is 1-based (#2546, CL:272). Terminal `exitCode` is a signed integer (#2545).
- Optional terminal `size` on `terminal_update` (#2550).
- `ResourceLink.size` unsigned, unknown tool kinds defined (#2521).
- `_meta` added to `DiffPatch`, `ToolCallPermissionSubject`, `Icon`, the cancelled outcome (#2517).
- Version mismatch errors defined (#2412).
- Session message views linked, identity kept off chunks (#2465, unstable then).
- Text: null handling stated for every optional field (#2570). Receiver behavior for unknown variants (#2500). Client handling of
  unknown session states and tool statuses (#2510). Timeline placement of entities (#2509). `session/cancel` defined as cancelling
  foreground work (#2508). Stop reason for cancellations (#2523). Error pages written (#2504). When
  `session/set_config_option` is available (#2497). Diff baseline and path uniqueness (#2547). Tool call field defaults and null
  resets (#2544). Config option defaults via `currentValue` (#2557). Elicitation form subset (#2556).

### alpha.11, 2026-10-30 (CL:194-251)

- **wire** JSON-RPC batching removed from v2 (#2625, CL:198). lacp still accepts batches. See G11.
- **wire** `usage_update.cost` becomes a patch field (#2617).
- Schema types for defined error data (#2605): `SessionNotFoundErrorData`, `UnsupportedProtocolVersionErrorData`.
- Elicitation: other JSON values accepted in content (#2595), `type` and `properties` required on `requestedSchema` (#2645).
- At-least-one-value rule for select options encoded (#2662).
- Text with agent obligations: Clients must not send an empty prompt (#2647). `initialize` can be repeated before other
  requests (#2711). `session/resume` cwd must match (#2612, #2640). Relative `cwd` rejected (#2629). Duplicate stdio env names
  rejected (#2693). An unknown plan type still replaces the plan (#2703). `$/cancel_request` ignored for unknown or answered
  requests (#2672). Resume `mcpServers` is the complete set (#2614). Slash command names and invocation specified (#2598).
  Declining a permission request and unknown option IDs defined (#2582). Empty-string list cursor is valid (#2673).

### alpha.12, 2026-10-31 (CL:178-192)

- Background work added to v2 (#2738): the `background` list on `state_update`.
- Unstable additions: `session/archive`, `session/unarchive` (#2736), `proxy/initialize`, `proxy/successor` (#2737),
  `session/status` (#2735), `auth/status` and `auth/status_update` (#2732), `session/set_title` (#2734).

### alpha.13, 2026-11-02 (CL:172-176)

- Text reconciliation only (#2743).

### alpha.14, 2026-11-09 (CL:166-170)

- Client system prompt stabilized (#2765): `systemPrompt` on `session/new` and `session/resume`, capability `session.systemPrompt`.

### alpha.15, 2026-11-10 (CL:154-164)

- Unstable: `session/options` and initial config option values (#2792), `session` tool call content (#2787), `description` on
  `AuthAccount` (#2793).
- Text: `session/cancel` only cancels foreground work (#2776).

### alpha.16, 2026-11-14 (CL:136-152)

- **wire** `replay_complete` session update added (#2813, CL:144).
- Subagents included in v2 without the unstable flag (#2817).
- Skill command entries and skill content blocks (#2822, still unstable at beta.7).
- Unstable: prompt suggestions (#2821), `speed` config category (#2809), markdown plan `path` replaces the file plan type (#2815),
  config options on `session/fork` (#2794).
- Text: Clients ignore command types they do not understand (#2816).

### alpha.17, 2026-11-18 (CL:118-134)

- **wire** `idempotencyKey` added to `session/prompt` (#2847, CL:123).
- **wire** A diff requires at least one change (#2858).
- `pattern` removed from elicitation string properties (#2864).
- Unstable: session cursors and `cursorId` on `session/fork` (#2843).
- Text: Agents must cancel abandoned requests (#2852). Tool call status rules worded as Agent rules (#2859).

### beta.1, 2026-11-20 (CL:67-116)

- ACP v2 moved to Preview (#2961, CL:84).
- **wire** Plan operations stabilized (#2898, CL:72): `markdown` plans and `plan_removed`.
- Wire envelopes validated by method and direction (#2932).
- `status` becomes a patch field on `compaction_update` (#2922). `usage_update._meta` becomes a metadata patch (#2933).
- `systemPrompt.content` requires at least one block (#2912).
- Text with agent obligations: explicit permission rejection is binding (#2930). Cancellation scoped to the foreground work it
  stops (#2929). What `replay_complete` guarantees (#2927). Prompt retries after reconnect (#2926). When a replay without
  `replay_complete` is truncated (#2892). The `unknown` state required for any session (#2945). A new session's non-idle state
  is sent after the response (#2871). Absolute command required for stdio MCP servers (#2878). Unique `configId` and `groupId`
  (#2889). Order of `session/list` and constant cwd (#2882). A failed permission request is not approval (#2883).

### beta.2 and beta.3, 2026-11-21 (CL:55-65)

- Pages reordered, Cancellation renamed (#2964). Which description fields may contain Markdown (#2974). No wire change.

### beta.4, 2026-11-23 (CL:45-53)

- Unstable: `mcp/message` requests attributed to a session and tool call (#2988).
- Text: plain text versus Markdown rendering (#2978).

### beta.5, 2026-12-07 (CL:37-43)

- Authentication status stabilized (#3071): `auth/status`, `auth/status_update`, capability `auth.status`.
- `speed` config option category stabilized (#2997).
- Unstable: `quota/status` and `quota/status_update` (#3069).

### beta.6, 2026-12-09 (CL:21-35)

- Session titles stabilized (#3090): `session/set_title`, capability `session.title`.
- **wire** `usage_update.used` and `size` become patch fields (#3091), so both are now optional and nullable.
- Unstable: ACP error codes for MCP-over-ACP binding failures (#3093). A cursor recommended on `session/fork` (#3084).

### beta.7, 2026-12-11 (CL:10-19)

- Unstable only: `session/rewind` and the `session_rewound` update (#3112), `url` on quota pools (#3108), `session/fork` on its
  own draft page (#3100).

I read changelog entry titles, not the linked pull requests.

---

## 2. Coverage tables

Columns: **Schema** = lacp has a schema for it in `src/acp/V2.ts` or `src/acp/Content.ts`. **Handler/emitter** = lacp handles the
method or emits the update. **Advertised** = lacp tells the client. "n/a" means the protocol has no capability for it.

### 2.1 Stable methods (`meta.json`)

| Method                       | Direction       | Schema                   | Handler/emitter              | Advertised                | Evidence                                                 |
| ---------------------------- | --------------- | ------------------------ | ---------------------------- | ------------------------- | -------------------------------------------------------- |
| `initialize`                 | client to agent | yes                      | yes                          | n/a                       | `src/acp/V2.ts:46-114`, `src/agent/AcpServer.ts:280-343` |
| `auth/login`                 | client to agent | yes                      | yes, no-op for `letta-setup` | via `authMethods`         | `V2.ts:116`, `AcpServer.ts:105-106,255,300-308`          |
| `auth/logout`                | client to agent | yes                      | yes, logs only               | via `authMethods`         | `V2.ts:117`, `AcpServer.ts:256-262`                      |
| `auth/status`                | client to agent | no                       | no                           | no                        | not in `V2.ts`; `V2.ts:82` types `auth` as a bare marker |
| `session/new`                | client to agent | yes, no `systemPrompt`   | yes                          | `session`                 | `V2.ts:181-195`, `AcpServer.ts:223-231`                  |
| `session/list`               | client to agent | yes                      | yes                          | `session`                 | `V2.ts:215`, `AcpServer.ts:108-115,263`                  |
| `session/resume`             | client to agent | yes, no `systemPrompt`   | yes                          | `session`                 | `V2.ts:197-214`, `AcpServer.ts:232-252`                  |
| `session/close`              | client to agent | yes                      | yes                          | `session`                 | `V2.ts:216`, `AcpServer.ts:117-118,264`                  |
| `session/prompt`             | client to agent | yes, no `idempotencyKey` | yes                          | `session`                 | `V2.ts:230-234`, `AcpServer.ts:211-218`                  |
| `session/cancel`             | notification    | yes                      | yes                          | `session`                 | `V2.ts:236`, `AcpServer.ts:219`                          |
| `session/set_config_option`  | client to agent | yes                      | yes, `type: "id"` only       | n/a                       | `V2.ts:218-228`, `AcpServer.ts:265-273`                  |
| `session/delete`             | client to agent | no method schema         | no                           | no                        | only the capability marker exists, `V2.ts:78`            |
| `session/set_title`          | client to agent | no                       | no                           | no                        | not in `V2.ts`                                           |
| `tool_call/cancel`           | client to agent | no                       | no                           | no (per tool call)        | not in `V2.ts`                                           |
| `terminal/cancel`            | client to agent | no                       | no                           | no (per terminal)         | not in `V2.ts`                                           |
| `session/request_permission` | agent to client | yes                      | yes                          | n/a                       | `V2.ts:409-430`, `src/agent/Client.ts:75-92`             |
| `session/update`             | notification    | yes                      | yes                          | n/a                       | `V2.ts:404-407`, `Client.ts:62-74`                       |
| `elicitation/create`         | agent to client | no                       | no                           | client capability is read | `V2.ts:41,66-69`                                         |
| `elicitation/complete`       | notification    | no                       | no                           | n/a                       | not in `V2.ts`                                           |
| `auth/status_update`         | notification    | no                       | no                           | no                        | not in `V2.ts`                                           |
| `$/cancel_request`           | either          | yes                      | yes, both directions         | n/a                       | `src/jsonrpc/Peer.ts:52-53,138,145`                      |

### 2.2 Stable session update variants (`schema:$defs/SessionUpdate`, 24 named variants plus the open fallback)

| `sessionUpdate`             | Schema                                        | Emitter                             | Evidence and notes                                                                                                                      |
| --------------------------- | --------------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `user_message_chunk`        | yes                                           | yes                                 | `V2.ts:327`, `src/acp/ProjectV2.ts:98-100`. Used for replay and for user messages lacp did not send (`src/letta/Translator.ts:429-442`) |
| `user_message`              | yes                                           | yes, unless `echoPrompts` is false  | `V2.ts:330`, `ProjectV2.ts:97,187`                                                                                                      |
| `agent_message_chunk`       | yes                                           | yes                                 | `V2.ts:328`, `ProjectV2.ts:101-103`                                                                                                     |
| `agent_message`             | yes                                           | no                                  | `V2.ts:331`; no producer in `ProjectV2.ts`                                                                                              |
| `agent_thought_chunk`       | yes                                           | yes                                 | `V2.ts:329`, `ProjectV2.ts:104-106`                                                                                                     |
| `agent_thought`             | yes                                           | no                                  | `V2.ts:332`                                                                                                                             |
| `state_update`              | `running`, `requires_action`, `idle` only     | yes                                 | `V2.ts:333-344`, `ProjectV2.ts:108-111`. No `unknown` state, no `background` list                                                       |
| `tool_call_content_chunk`   | yes                                           | no                                  | `V2.ts:346-351`                                                                                                                         |
| `tool_call_update`          | yes, no `capabilities`, status lacks `paused` | yes                                 | `V2.ts:242,276-289,345`, `ProjectV2.ts:84-94,107`                                                                                       |
| `terminal_update`           | yes, no `size` or `capabilities`              | yes                                 | `V2.ts:352-360`, `ProjectV2.ts:112-119`                                                                                                 |
| `terminal_output_chunk`     | no                                            | no                                  |                                                                                                                                         |
| `plan_update`               | `items` only                                  | `items` only                        | `V2.ts:361-370`, `ProjectV2.ts:120-122`                                                                                                 |
| `plan_removed`              | no                                            | no                                  |                                                                                                                                         |
| `available_commands_update` | yes, **without `type`**                       | yes, **without `type`**             | `V2.ts:174-179,371-375`, `ProjectV2.ts:123-130`                                                                                         |
| `config_option_update`      | `select` and `boolean`, flat options only     | `select` only                       | `V2.ts:151-171,376-380`, `ProjectV2.ts:25-33,131-133`                                                                                   |
| `session_info_update`       | yes                                           | on resume only                      | `V2.ts:381-386`, `ProjectV2.ts:134`, `src/agent/Agent.ts:589-600`                                                                       |
| `usage_update`              | yes, `used` and `size` required               | `used` and `size` only              | `V2.ts:387-393`, `ProjectV2.ts:135`, `src/agent/Frames.ts:210`                                                                          |
| `notice`                    | yes                                           | yes, or a finished tool call for T3 | `V2.ts:394-400`, `ProjectV2.ts:136-138,170-180,194-197`                                                                                 |
| `compaction_update`         | no                                            | no                                  |                                                                                                                                         |
| `compaction_summary_chunk`  | no                                            | no                                  |                                                                                                                                         |
| `replay_complete`           | no                                            | no                                  |                                                                                                                                         |
| `subagent_update`           | no                                            | no                                  |                                                                                                                                         |
| `session_message`           | no                                            | no                                  |                                                                                                                                         |
| `session_message_chunk`     | no                                            | no                                  |                                                                                                                                         |

### 2.3 Stable capabilities

| Capability                                    | Side   | Schema                       | Behavior                             | Advertised                               | Evidence                                                       |
| --------------------------------------------- | ------ | ---------------------------- | ------------------------------------ | ---------------------------------------- | -------------------------------------------------------------- |
| `session` (seven baseline methods)            | agent  | yes                          | yes                                  | yes, as the parent of `prompt` and `mcp` | `AcpServer.ts:208-222`                                         |
| `session.prompt.image`                        | agent  | yes                          | yes                                  | yes                                      | `AcpServer.ts:209`, `src/agent/Prompt.ts:18`                   |
| `session.prompt.audio`                        | agent  | yes                          | block replaced by a text note        | no                                       | `V2.ts:76`, `Prompt.ts:22-24`                                  |
| `session.prompt.embeddedContext`              | agent  | yes                          | yes                                  | yes                                      | `AcpServer.ts:209`, `Prompt.ts:27-30`                          |
| `session.mcp.stdio`, `session.mcp.http`       | agent  | yes                          | yes                                  | yes                                      | `AcpServer.ts:222`, `src/acp/Mcp.ts:23-35`                     |
| `session.delete`                              | agent  | marker only                  | no                                   | no                                       | `V2.ts:78`                                                     |
| `session.additionalDirectories`               | agent  | marker and request field     | field ignored                        | no                                       | `V2.ts:79,183,202`; `AcpServer.ts:225,239-244` pass only `cwd` |
| `session.systemPrompt` (and `.mode.override`) | agent  | no                           | field ignored                        | no                                       | not in `V2.ts`                                                 |
| `session.title`                               | agent  | no                           | no                                   | no                                       | not in `V2.ts`                                                 |
| `auth.status`                                 | agent  | no (`auth` is a bare marker) | no                                   | no                                       | `V2.ts:82`                                                     |
| `auth.terminal`                               | client | yes                          | read, gates the terminal auth method | n/a                                      | `V2.ts:40,64`, `AcpServer.ts:100-101,300`                      |
| `elicitation.form`, `elicitation.url`         | client | yes                          | read into the profile, never used    | n/a                                      | `V2.ts:41,66-69`                                               |

### 2.4 Stable content blocks and related open enums

| Item                                                                                        | lacp                                                  | Evidence                                       |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------- |
| `text`, `image`, `audio`, `resource_link`, `resource` content blocks                        | schema for all five, closed union                     | `src/acp/Content.ts:22-84`                     |
| Unknown content block type (open fallback in `schema:$defs/ContentBlock`)                   | rejected at decode, so the prompt fails with `-32602` | `Content.ts:83`, `src/jsonrpc/Method.ts:43-57` |
| `ResourceLink.icons`                                                                        | no field, ignored                                     | `Content.ts:48-58`                             |
| Tool call content `content`, `diff`, `terminal`                                             | schema and emitter                                    | `V2.ts:264-273`, `ProjectV2.ts:74-82`          |
| Tool call content `session`                                                                 | no                                                    |                                                |
| Diff `changes` (five operations), `patch` (`git_patch`)                                     | schema; emits `add` or `modify` with a patch          | `V2.ts:245-271`, `ProjectV2.ts:55-80`          |
| Stop reasons `end_turn`, `max_tokens`, `max_turn_requests`, `refusal`, `cancelled`, `error` | all six                                               | `V2.ts:298-305`                                |
| Tool call status `pending`, `in_progress`, `paused`, `completed`, `failed`, `cancelled`     | all but `paused`                                      | `V2.ts:242`                                    |
| Tool kinds, permission option kinds, plan entry priority and status                         | all standard values                                   | `Content.ts:98-109,119,139`, `V2.ts:311`       |
| Permission subject `tool_call`, `command`                                                   | both in schema, emits `tool_call`                     | `V2.ts:415-425`, `ProjectV2.ts:204-209`        |
| Permission outcome `cancelled`, `selected`, unknown                                         | all three, unknown never approves                     | `Content.ts:130-135`, `Client.ts:42-45`        |
| Config option categories `mode`, `model`, `model_config`, `thought_level`, `speed`          | all but `speed`                                       | `src/domain/Events.ts:89`                      |
| Error codes `-32700 -32600 -32601 -32602 -32603 -32800 -32000 -32002 -32022`                | all nine                                              | `src/jsonrpc/JsonRpc.ts:73-83`                 |

### 2.5 Unstable schema (`schema.unstable.json`, `meta.unstable.json`)

lacp has no schema, handler, emitter or advertisement for any row here.

| Kind                   | Items                                                                                                                                                                                                |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent methods          | `session/fork`, `session/rewind`, `session/archive`, `session/unarchive`, `session/status`, `session/options`, `providers/list`, `providers/set`, `providers/disable`, `quota/status`, `mcp/message` |
| Client methods         | `mcp/message`, `quota/status_update`                                                                                                                                                                 |
| Proxy methods          | `proxy/initialize`, `proxy/successor`                                                                                                                                                                |
| Session updates        | `prompt_suggestions_update`, `cursor_update`, `session_rewound`                                                                                                                                      |
| Agent capabilities     | `session.fork`, `session.archive`, `session.status`, `session.options`, `session.mcp.acp`, `session.prompt.skill`, `providers`, `quota`                                                              |
| Client capabilities    | `session.promptSuggestions`, `session.commands.skill`, `session.rewind`                                                                                                                              |
| Content and entries    | `skill` content block (`SkillReference`), `skill` command entry (`Skill`), `acp` MCP transport (`McpServerAcp`)                                                                                      |
| Fields on stable types | `configOptions` (initial values) on `session/new` and `session/resume`, `archived` on `SessionInfo` and the list request, `usage` on the idle state (`Usage`)                                        |
| Error codes            | `-32003`, `-32004`, `QuotaExceededErrorData`                                                                                                                                                         |

---

## 3. Differences, classified

### 3.1 Required behavior lacp gets wrong or lacks

**G1. `idempotencyKey` on `session/prompt` is not supported.** Tracked by #15.

- Spec: `schema:$defs/PromptRequest.idempotencyKey`, `schema:$defs/IdempotencyKey` (`minLength: 1`). "Agents that advertise
  `capabilities.session` MUST support the key. There is no separate capability" (doc:prompt-lifecycle:454). An invalid value
  MUST get `-32602` and MUST NOT be treated as omitted (doc:prompt-lifecycle:456). No second insertion for a recorded key
  (doc:prompt-lifecycle:472).
- lacp: the prompt schema has no such field (`V2.ts:230-234`), so any key, valid or not, is dropped at decode. Every attempt gets
  a new random message id (`Agent.ts:664`). A retried prompt is inserted again.

**G2. `replay_complete` is never sent.** Tracked by #14.

- Spec: sent exactly once after the last replayed update and before the response, also for an empty replay; never without
  `replayFrom`; never when the replay cannot finish (doc:session-setup:368-371).
- lacp: no schema (`V2.ts:326-401`) and no emitter. Resume goes replay, session info, state snapshot, response
  (`AcpServer.ts:232-252`, `Agent.ts:585-601`).

**G3. Replay rebuilds messages from chunks without first emptying them.** Not tracked.

- Spec: "When replay reconstructs an entity from its beginning using chunks, the Agent MUST first send that entity's update with
  the same ID and the chunked field emptied", for example `user_message` with `content: []` (doc:session-setup:303-311).
- lacp: replay sends the translator's history events straight out (`Agent.ts:368-373`), and those are `user_message_chunk`,
  `agent_message_chunk` and `agent_thought_chunk` (`Translator.ts:422-439`, `ProjectV2.ts:98-106`). No emptying upsert precedes them.
- Impact: a client that already holds the messages appends the replay to them and shows doubled text. lacp replays into a
  session that is already open on the connection (`Agent.ts:569-576`), which is exactly that case.

**G4. Available commands are sent without the required `type`.** Not tracked.

- Spec: `schema:$defs/AvailableCommand` requires `type` in both branches (`"command"` or another string). "Entries without a
  `type`, or with a known `type` that doesn't match its schema, are invalid" (doc:slash-commands:110). The list carries
  `x-deserialize-skip-invalid-items`, so a strict client drops invalid entries.
- lacp: `{ name, description, input }` with no `type`, in the setup responses (`AcpServer.ts:79-84`) and in
  `available_commands_update` (`ProjectV2.ts:123-130`). The schema matches (`V2.ts:174-179`).
- Impact: a client that validates against beta.7 shows no slash commands. Added in alpha.10 (CL:261).

**G5. The prompt echo can be turned off.** Recorded by #23 itself as the nonstandard opt-out.

- Spec: "The Agent MUST also report the inserted user message through a `user_message` update ... or streamed
  `user_message_chunk` updates" (doc:prompt-lifecycle:367).
- lacp: on by default (`src/Config.ts:63-67,85`), off with `--no-echo-prompts` or `LACP_ECHO_PROMPTS=false`
  (`src/Cli.ts:103-105`, `README.md:71,145`). When off the projector drops the update (`ProjectV2.ts:187`).
- The default is conformant. The option is not.

**G6. `session/cancel` does not answer held prompts with `-32800`.** Not tracked.

- Spec: "`session/cancel` covers foreground work and prompts received before it that the Agent has not yet inserted. The Agent
  MUST answer the covered prompts with `-32800`" (doc:prompt-lifecycle:1265, also :419). `session/close` has the same rule
  (doc:session-setup:468).
- lacp: a prompt sent during a turn waits on the session's turn lock (`Agent.ts:736`). `cancel` aborts the current turn only
  (`Agent.ts:790-834`) and never touches the waiters. When the cancelled turn ends the lock is released (`Agent.ts:682-687`)
  and the held prompt runs.
- Impact: the user presses Stop with a follow-up queued, and the follow-up starts anyway.
- I did not trace what a held prompt does after `session/close`. See section 7.

**G7. A prompt with content lacp did not advertise is accepted.** Partly behind #20.

- Spec: "Agents MUST reject a prompt containing a content type that is neither baseline (`text`, `resource_link`) nor
  advertised ... with `-32602`, without inserting it" (doc:prompt-lifecycle:328, doc:content:36).
- lacp: `audio` is not advertised (`AcpServer.ts:209`) but decodes (`Content.ts:40-46,83`) and is replaced by a text note sent to
  the model (`Prompt.ts:22-24`).

**G8. Unsupported or malformed MCP server entries are skipped, not rejected.** Not tracked.

- Spec: "Agents MUST reject a request with a transport they don't support with `-32602`, including a transport they did not
  advertise and `sse`" (doc:session-setup:620). Duplicate server names are rejected with `-32602` (doc:session-setup:622).
- lacp: entries that do not decode are skipped with a warning (`Mcp.ts:37-45`, `V2.ts:123-142`). No duplicate-name check.
- This is deliberate ("one bad entry cannot reject the session", `V2.ts:123`).

**G9. Relative `cwd` is not rejected.** Not tracked.

- Spec: "`cwd` MUST be an absolute path. Agents reject a request with a relative `cwd` with `-32602`" (doc:session-setup:599).
- lacp: `cwd` is a plain string (`V2.ts:182,201`) and is passed through (`AcpServer.ts:225,241`). The only `isAbsolute` use in
  `src` is for tool paths (`src/letta/Tools.ts:131`).

**G10. A repeated `initialize` is always rejected.** Not tracked.

- Spec: the Client MAY repeat `initialize` before its first other request, and "the Agent handles each one like the first"
  (doc:initialization:139). Only a repeat after another request gets `-32600` (doc:error:66).
- lacp: any second `initialize` gets `-32600` (`AcpServer.ts:281-283`).
- Impact: a client that downgrades by repeating `initialize` fails. Low.

**G11. The turn stays `running` while only background work remains.** Not tracked as a conformance point; #17 is the related work.

- Spec: "When foreground work ends, the Agent MUST report `idle`, even if background activity continues"
  (doc:prompt-lifecycle:164). Background work belongs in the `background` list (doc:prompt-lifecycle:186-218).
- lacp: with `waitForBackground` (default on) a turn is kept open until background subagents report back
  (`Config.ts:55-62,83`, `Frames.ts:154`).
- Deliberate, for clients that do not show agent-started turns.

**G12. Replay stops at 1,000 messages and says nothing.** #14 asks for an audit.

- Spec: with `replayFrom: start` the Agent MUST replay all retained history (doc:session-setup:212). Known gaps SHOULD be
  reported after `replay_complete`, for example with a notice (doc:session-setup:383).
- lacp: `REPLAY_PAGE_CAP = 10` pages (`Agent.ts:75,359-367`). The `complete` flag is computed and returned (`Agent.ts:78-95,374`),
  and the v2 handler ignores it (`AcpServer.ts:246-250`).

**G13. The `unknown` state is never reported.** Not tracked. Low.

- Spec: "When the Agent can no longer observe a session's foreground work, it MUST report `unknown`"
  (doc:prompt-lifecycle:1109-1110).
- lacp: the state union has three values (`V2.ts:335,340`, `Events.ts:122`).
- I did not establish whether lacp has a situation that the spec would call lost observability. See section 7.

**G14. Version negotiation falls back to v1 for a malformed v2 request.** Deliberate, recorded in the decision document.

- Spec: select the highest supported version at or below the requested one, then validate the rest against it
  (doc:initialization:110,131). A v2 request without `info` is malformed v2, so `-32602`.
- lacp: answers as v1 (`AcpServer.ts:287,319-322`, `docs/decisions/0001-acp-version.md:40-42`).
- Also: a negative `protocolVersion` gets `-32022` or a v1 answer, where the spec wants `-32602` for an out-of-range value
  (doc:initialization:108, `AcpServer.ts:284-287,312-317`).

**SHOULD-level gaps** (recommended, not required):

- No `session_info_update` when the title changes during a session, only once on resume (doc:session-list:164,
  `Agent.ts:589-600`). A resume of a session already open on the connection sends none (`Agent.ts:569-576`).
- No `plan_removed` when a plan is abandoned (doc:agent-plan:118). lacp uses one fixed plan id (`Translator.ts:129,253`).

### 3.2 Optional capabilities lacp does not offer

All of these are in the stable schema. An agent may leave them out.

| Capability                                                                                                                | Issue |
| ------------------------------------------------------------------------------------------------------------------------- | ----- |
| Elicitation (`elicitation/create`, `elicitation/complete`)                                                                | #10   |
| Compaction updates (`compaction_update`, `compaction_summary_chunk`)                                                      | #11   |
| `session/delete` with `session.delete`                                                                                    | #13   |
| Child sessions (`subagent_update`, `session_message`, `session_message_chunk`, `background` list, `session` tool content) | #17   |
| `tool_call/cancel` with per-call `capabilities.cancel`                                                                    | #18   |
| `terminal/cancel` with per-terminal `capabilities.cancel`                                                                 | #19   |
| Audio prompts (`session.prompt.audio`)                                                                                    | #20   |
| `additionalDirectories` (`session.additionalDirectories`)                                                                 | #21   |
| `auth/status`, `auth/status_update` (`auth.status`)                                                                       | #22   |
| `systemPrompt` (`session.systemPrompt`)                                                                                   | none  |
| `session/set_title` (`session.title`)                                                                                     | none  |
| Markdown plans and `plan_removed`                                                                                         | none  |
| `agent_message`, `agent_thought` upserts, `tool_call_content_chunk`, `terminal_output_chunk`, terminal `size`             | none  |
| `usage_update.cost`, boolean and grouped config options, the `speed` category, the `paused` tool status                   | none  |

### 3.3 Unstable extensions

Everything in table 2.5. Only two have issues: `session/fork` (#12) and MCP-over-ACP (#16).

### 3.4 lacp sends or accepts something the schema does not have

| What                                               | Evidence                                                    | Note                                                                                                |
| -------------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Sends command entries without `type`               | G4                                                          | invalid under `schema:$defs/AvailableCommand`                                                       |
| Accepts JSON-RPC batches and answers with an array | `JsonRpc.ts:59-60`, `Peer.ts:202-217`                       | v2 has no batches; a receiver rejects an array with one `-32600`, `id: null` (doc:transports:65-67) |
| Accepts `null` request ids                         | `JsonRpc.ts:10-11`                                          | v2 ids are a string or an integer (`schema:$defs/RequestId`, doc:overview:17)                       |
| Accepts `audio` in prompts without advertising it  | G7                                                          |                                                                                                     |
| Accepts and skips unknown MCP transports           | G8                                                          |                                                                                                     |
| Has a switch that removes a required update        | G5                                                          |                                                                                                     |
| Sends each notice as a finished tool call to T3    | `src/domain/ClientProfile.ts:43-49`, `ProjectV2.ts:170-180` | valid on the wire; a client quirk, not a schema problem                                             |
| Types `capabilities.auth` as a bare marker         | `V2.ts:82`                                                  | never sent; the real shape is `{ status }` (`schema:$defs/AgentAuthCapabilities`)                   |
| Requires `used` and `size` on `usage_update`       | `V2.ts:389-390`                                             | lacp only sends this type, so no effect today; both are optional patches upstream                   |

Shapes I compared field by field and found matching: `initialize` request and response, `AuthMethod` (terminal and agent),
`session/new` and `session/resume` responses apart from G4, `session/set_config_option` (`type: "id"`, `value`), select config
options, `PromptResponse`, `state_update` idle with `stopReason` and `error { code, message }`, `tool_call_update`, diff content,
`terminal_update` with base64 `output.data` as a full snapshot (doc:tool-calls:542-546, `ProjectV2.ts:117`), items plans,
`session_info_update`, `notice`, `session/request_permission` and its response, and the `-32002` and `-32022` error data
(`AcpServer.ts:50,313-316`).

---

## 4. Specific answers

### 4.1 The `session/prompt` receipt `messageId` and the echoed `user_message` id

- Spec: `messageId` is required and non-null (`schema:$defs/PromptResponse`, doc:prompt-lifecycle:362-365). "All updates for
  that message MUST use the returned `messageId` and MUST NOT precede insertion. Clients MUST tolerate the updates arriving
  before or after the response" (doc:prompt-lifecycle:367). The receipt is not an idle signal and has no fixed order relative
  to other updates (doc:prompt-lifecycle:403). A replayed user message MUST keep the receipt id, also after a restart
  (doc:session-setup:286-290).
- lacp: one id per turn (`Agent.ts:664`). The echo uses it (`Agent.ts:782`), the receipt uses it (`Agent.ts:686`,
  `AcpServer.ts:216`). They are equal. Local slash commands do the same (`Agent.ts:697-700`). The echo is emitted before the
  handler returns, so it normally reaches the client first, which the spec allows. End-to-end tests assert the equality
  (`test/e2e.test.ts:143,191`).
- Insertion boundary: lacp answers once Letta accepts the input (`Agent.ts:751-775`), makes the receipt uninterruptible
  (`AcpServer.ts:215-218`), and answers a rejected prompt with an error and no echo (`Agent.ts:764-775`). That matches
  doc:prompt-lifecycle:346,428. One nuance: Letta's `disposition: "queued"` is treated as accepted (`Agent.ts:777-781`), while the
  spec says "Receipt, queueing, and assigning an ID are not insertion" (doc:prompt-lifecycle:344).
- Replay id: lacp replays a user message under `otid ?? id` (`Translator.ts:439`). Whether Letta's stored `otid` equals the
  `client_message_id` lacp sent is not something I verified. See section 7.

### 4.2 The prompt echo and its opt-out

Covered by G5. The echo is required. lacp's default is conformant, the opt-out is not, and nothing in the schema or the pages
describes a way for a client to decline it. The echoed `content` may differ from the prompt (doc:prompt-lifecycle:397); lacp
echoes the blocks as submitted (`Agent.ts:782`).

### 4.3 `session/cancel`

- Spec: cancels foreground work and prompts received but not yet inserted (doc:prompt-lifecycle:1265). The Agent MUST cancel
  the work's pending permission requests with `$/cancel_request` (doc:prompt-lifecycle:1271, doc:cancellation:52), MUST send
  pending updates and then idle with `stopReason: "cancelled"` (doc:prompt-lifecycle:1279), MUST send that idle before starting
  new foreground work and MUST NOT reject a later prompt because cancellation is in progress (doc:prompt-lifecycle:1281), and
  MUST report `cancelled`, not `error` (doc:prompt-lifecycle:1290). Listed background work is not covered. Cancelling while
  idle needs no update (doc:prompt-lifecycle:1283).
- lacp: sends `abort_message` to Letta and ends the turn with `cancelled` on Letta's acknowledgement, or after `cancelGrace`
  (15 s) if Letta stays silent (`Agent.ts:790-834`, `Config.ts:82`). Late output of the abandoned runs is dropped
  (`Agent.ts:804`, `Frames.ts:355`). Unfinished tool calls get `cancelled` (`Translator.ts:518-530`). Nothing happens when no
  turn is active (`Agent.ts:792`). The next prompt waits for the turn lock, so the idle update comes first (`Agent.ts:682-687,736`).
  Pending permission requests are cancelled with `$/cancel_request` according to the comment at `Frames.ts:246-261`; I read
  that comment and the call site, not `Operations.ts`.
- Gap: G6, held prompts are not answered with `-32800`.

### 4.4 `systemPrompt`

- Spec: stable since alpha.14. `schema:$defs/SystemPrompt` is `{ mode, content (min 1) }`, modes `append` and `override`, on
  `session/new` and `session/resume`. Gated by `session.systemPrompt`; `override` also needs `session.systemPrompt.mode.override`
  (doc:session-setup:558). Only `text` blocks. "If the Agent cannot apply a supplied `systemPrompt`, it MUST return an error
  and MUST NOT create or resume the session" (doc:session-setup:556).
- lacp: does not advertise it, has no field for it (`V2.ts:181-186,199-206`), and so ignores one if sent.
- Open point: Clients MUST only send it when advertised, so a conformant client never does. The page does not say that an
  agent without the capability may ignore the field, as it does say for `additionalDirectories` (doc:session-setup:519). Read
  strictly, line 556 asks for an error.

### 4.5 Session titles (`session_info_update`)

- Spec: `schema:$defs/SessionInfoUpdate` is `{ title?, updatedAt?, _meta? }`, all patches, `null` clears
  (doc:session-list:187-195). Agents SHOULD send it whenever metadata changes (doc:session-list:164) and SHOULD send current
  session info on resume after any replay and before the response (doc:session-setup:434). `session/set_title` and
  `session.title` were stabilized in beta.6; titles are reported "whether or not" the capability is advertised
  (doc:session-titles:56).
- lacp: sends title and `updatedAt` once, on resume of a stored conversation that has a title (`Agent.ts:589-600`), and puts
  titles in `session/list` (`AcpServer.ts:60-65`). It sends nothing when Letta titles a conversation during a session. No
  `session/set_title`; an unadvertised call gets `-32601` (`AcpServer.ts:355`), which is the specified answer (doc:error:44).
- For #14: this update is not replayed history, so it has to come after `replay_complete` (doc:session-setup:373).

### 4.6 Plan operations (`plan_update` shapes)

- Spec: `schema:$defs/PlanUpdateContent` is `items` (`planId`, `entries`), `markdown` (`planId`, `content`, optional absolute
  `path`), or an unknown type that still carries `planId`. `plan_removed` carries `planId`. Each `plan_update` replaces the whole
  plan (doc:agent-plan:165). Items plans send the complete list every time (doc:agent-plan:167). Agents SHOULD send
  `plan_removed` when a plan is abandoned, and can first send `entries: []` for older clients (doc:agent-plan:118-120). No
  client capability; the obligation to accept both types is on clients (doc:agent-plan:12).
- lacp: emits `items` plans under one fixed id, `"plan"` (`Translator.ts:129,253`, `ProjectV2.ts:120-122`). No markdown plans,
  no `plan_removed`. Its entries match `schema:$defs/PlanEntry` (`V2.ts:308-313`). Nothing required is missing.

### 4.7 Unknown session updates

- Spec for clients: "Clients that do not understand an update SHOULD preserve its raw payload ... and otherwise ignore it or
  display it generically" (doc:prompt-lifecycle:45). Receivers MUST accept unknown fields and unknown discriminator values
  where the schema has a fallback (doc:extensibility:48-52), and MUST NOT let a malformed known variant fall through to the
  fallback (doc:extensibility:54-56). An unknown state MUST NOT be treated as idle (doc:prompt-lifecycle:1121). An update for an
  unseen id creates the entity and MUST NOT be dropped; `plan_removed` for an unknown plan is ignored (doc:prompt-lifecycle:70).
- Spec for agents: unknown notifications SHOULD be ignored, unknown methods get `-32601` (doc:extensibility:199,228). A request
  that cannot be fulfilled without understanding an unknown variant MUST get `-32602` (doc:extensibility:59-60). Informational
  updates such as `notice` and compaction may be sent without a capability (doc:extensibility:26, doc:prompt-lifecycle:663,722).
- lacp as receiver: unknown notifications are ignored (`AcpServer.ts:368`), unknown methods get `-32601` (`AcpServer.ts:355`),
  an unknown permission outcome is never approval (`Content.ts:130-135`, `Client.ts:42-45`), an unknown `replayFrom.type` gets
  `-32602` (`AcpServer.ts:233-236`), an unknown config value type gets `-32602` (`AcpServer.ts:268-269`), an unknown content block
  fails the prompt with `-32602`. The exception is G8.
- lacp as sender: the spec lets it send `replay_complete`, compaction and notice updates to any v2 client. lacp already knows
  one client that shows unknown updates as visible rows (`ClientProfile.ts:44-49`), so each new update needs a client check.

### 4.8 `idempotencyKey`

Covered by G1. Further rules #15 needs are in section 5.

### 4.9 `replay_complete` and `replayFrom`

- Spec: `schema:$defs/ReplayFrom` is `{ type: "start" }` or an unknown type; `schema:$defs/ReplayComplete` has only `_meta`.
  Omitted or `null` `replayFrom` means no replay and no marker (doc:session-setup:179,370). An unsupported cursor type gets
  `-32602`, with no silent substitution (doc:session-setup:216-220). From the request until the marker, every update for the
  session MUST be replayed history, and everything else is held until after it (doc:session-setup:373). Order: replay, marker,
  current-state sync, response (doc:session-setup:333-335). A state snapshot is required on every resume
  (doc:session-setup:415-418). Historical `state_update`, usage, session info, config and command updates and notices are not
  replayed (doc:session-setup:230-235).
- lacp: `replayFrom` omitted or null resumes without replay; `start` replays; anything else gets `-32602`
  (`AcpServer.ts:233-244`). Live events are held during the replay (`Agent.ts:356-375`). The state snapshot is sent before the
  response (`AcpServer.ts:199-202,246`). No historical state updates are replayed: the replay ends with tool call statuses only
  (`Agent.ts:373`, `Translator.ts:518-530`).
- Gaps: G2 (no marker), G3 (no emptying upsert), G12 (cap).

---

## 5. What issues #10 to #15 need from the beta.7 schema

### #10 Elicitation forms

- Stable. `schema:$defs/CreateElicitationRequest`: required `message`, `mode` (`form`, `url`, or unknown), and exactly one
  scope: `sessionId` (optional `toolCallId`) or `requestId`. The unused scope is omitted, not null (doc:elicitation:78).
- Form: `requestedSchema` is `schema:$defs/ElicitationSchema` with required `type: "object"` and `properties`. Property types:
  string (`minLength`, `maxLength`, `format` of `email`, `uri`, `date`, `date-time`, `enum`, titled `oneOf`, `default`), number,
  integer, boolean, and array for multi-select (`items` with `enum`, or `anyOf` of `{ const, title }`, plus `minItems`,
  `maxItems`). `pattern` was removed in alpha.17.
- Response: `schema:$defs/CreateElicitationResponse`, `action` of `accept` (optional `content`), `decline`, `cancel`. An unknown
  action MUST be handled as `cancel` (doc:elicitation:247). A client that cannot render a form answers `-32602`
  (doc:elicitation:174).
- Agent rules: MUST NOT request a mode the client did not advertise (doc:elicitation:56). MUST NOT use form mode for secrets,
  and MUST NOT fall back to form when URL mode is missing (doc:elicitation:183-189). SHOULD report `requires_action` while
  blocked and MUST report `running` on resume (doc:elicitation:107-108). On `session/cancel` it MUST cancel the pending request
  with `$/cancel_request` (doc:elicitation:288); `session/close` MUST cancel every one (doc:elicitation:298).
- Issue check: its assumptions hold. Single choice is a string property with `enum` or `oneOf`, multi-select and free text are
  representable. Nothing in the issue contradicts the schema.

### #11 Compaction

- Stable since alpha.8, no client capability (doc:prompt-lifecycle:722). `schema:$defs/CompactionUpdate`: required
  `compactionId`, patch fields `status` (`in_progress`, `completed`, `failed`, `cancelled`, open), `summary`, `error`.
  `schema:$defs/CompactionSummaryChunk`: `compactionId`, `content`.
- "A single `compaction_update` with `status: "completed"` is sufficient" (doc:prompt-lifecycle:727-728). A reported compaction
  MUST get a final status (doc:prompt-lifecycle:770). The id MUST NOT be reused (doc:prompt-lifecycle:750). `status: null`
  resets to `in_progress` (doc:prompt-lifecycle:753). The summary SHOULD be omitted when it would reveal context the user could
  not otherwise see (doc:prompt-lifecycle:851-853).
- Compactions are replayed like other entities (doc:prompt-lifecycle:855), and the emptying rule of G3 covers
  `compaction_summary_chunk` (doc:session-setup:312).
- A locally handled `/compact` still needs its live `user_message` and `running` then `idle` (doc:slash-commands:154-161).
  lacp's command path already does this (`Agent.ts:689-730`).
- Issue check: its assumptions hold. Add the replay point: the issue does not mention replaying compactions.

### #12 Fork

- Unstable only. `unstable:$defs/ForkSessionRequest`: required `sessionId` and `cwd`; optional `cursorId`,
  `additionalDirectories`, `mcpServers`, `systemPrompt`, `configOptions`. Response: `sessionId`, optional `configOptions`,
  `availableCommands`. Capability `session.fork`.
- The new session is active on the response and carries no history; the client replays it with `session/resume`
  (draft:session-fork:103-105). The source need not be active; unknown source gets `-32002`; an invalid `cursorId` gets
  `-32602` (draft:session-fork:134-135).
- Without `cursorId` the Agent chooses the position, "MUST NOT reject the request only because it has no `cursorId`", and
  SHOULD fork at the latest position (draft:session-fork:129). It MAY reject such a request while foreground work runs
  (draft:session-fork:130).
- Agents that advertise fork SHOULD announce a `cursor_update` with `capabilities.fork` each time foreground work ends, before
  the idle update, and at the end of a replay (draft:session-fork:122). Cursors are `unstable:$defs/CursorUpdate`.
- Issue check: "reject unsupported cut points rather than silently forking HEAD" matches, with one precision. A cut point is
  only ever a `cursorId` the agent announced. If lacp announces no cursors, the only valid request is the one without a cursor,
  and that one must be accepted as a head fork. The issue's "compare T3's wire shape with the unstable schema" is the right
  caution: this method changed in alpha.16, alpha.17, beta.6 and beta.7.

### #13 Delete

- Stable. `schema:$defs/DeleteSessionRequest` is `{ sessionId }`, empty response, capability `session.delete`.
- Deleted sessions no longer appear in `session/list` (doc:session-delete:90). Deleting a missing session SHOULD succeed
  silently (doc:session-delete:91). "Agents MAY implement soft delete or hard delete" (doc:session-delete:93). Later requests,
  including `session/resume`, fail with `-32002` (doc:session-delete:94). The Agent MUST cancel ongoing work and free resources
  first, as if `session/close` had been called (doc:session-delete:95).
- Issue check: its assumptions hold. The spec permits soft delete, so hiding a conversation locally is conformant as long as
  list and resume both honor it. A delete that only drops a local mapping and leaves the conversation listed is not.
- lacp already has the capability marker in its schema (`V2.ts:78`) and nothing else.

### #14 `replay_complete`

- The marker rules in the issue match doc:session-setup:368-371 and the order in doc:session-setup:333-335.
- Points the issue does not state:
  1. Between the request and the marker every update MUST be replayed history (doc:session-setup:373). lacp's
     `session_info_update` (`Agent.ts:594`) and anything else live must move after the marker.
  2. Chunk replay needs the emptying upsert first (G3).
  3. Permission requests SHOULD also wait until after the marker (doc:session-setup:379). lacp already holds them
     (`Agent.ts:195-200`).
  4. On the cap: the marker "does not mean that the Agent retained all history", and known gaps SHOULD be reported after it,
     for example with a notice (doc:session-setup:383). That gives lacp a specified way to keep the cap honest.
  5. A replayed user message MUST use the id its prompt receipt returned (doc:session-setup:286-290).
  6. The marker does not make the session active; only the response does (doc:session-setup:381).
- No assumption in the issue looks wrong.

### #15 `idempotencyKey`

- The issue's validation rules match doc:prompt-lifecycle:454-456.
- Points the issue does not state:
  1. A retry that arrives while the first prompt is still held gets the first prompt's answer; no second prompt is held
     (doc:prompt-lifecycle:468).
  2. An error response leaves the key unused (doc:prompt-lifecycle:471).
  3. The same key with a different prompt: answer as a retry, or `-32602` if the agent notices (doc:prompt-lifecycle:472).
  4. Keys are never echoed in updates, lists or replay (doc:prompt-lifecycle:474).
  5. Retention is tied to the message: as long as the message is retained, across restarts; for a locally handled command,
     only while the session is active on the connection (doc:prompt-lifecycle:480-481).
  6. "Agents SHOULD store the key in the same step as the message, for example by deriving the message's ID from the key with
     a one-way function such as UUIDv5" (doc:prompt-lifecycle:484). lacp sends its message id to Letta as `client_message_id`
     (`Agent.ts:758`), so a derived id fits the issue's plan to investigate that field.
- No assumption in the issue looks wrong.

### #16 to #22: schema locations only

| Issue                      | Where                                                                                                                                                                                                            |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #16 MCP over ACP           | `unstable:$defs/McpServerAcp`, `MessageMcpRequest`, `MessageMcpNotification`, `MessageMcpResponse`, `McpAcpCapabilities` (`session.mcp.acp`); method `mcp/message` in `meta.unstable.json`                       |
| #17 Child sessions         | `schema:$defs/SubagentUpdate`, `SessionMessage`, `SessionMessageChunk`, `BackgroundSubagent`, `SubagentSessionCapabilities`, `SessionReference`; doc:subagents                                                   |
| #18 `tool_call/cancel`     | `schema:$defs/CancelToolCallRequest`, `ToolCallCapabilities` on `ToolCallUpdate.capabilities`; doc:tool-calls:431-466                                                                                            |
| #19 `terminal/cancel`      | `schema:$defs/CancelTerminalRequest`, `TerminalCapabilities` on `TerminalUpdate.capabilities`; doc:tool-calls:589-624                                                                                            |
| #20 Audio                  | `schema:$defs/AudioContent`, `PromptAudioCapabilities` (`session.prompt.audio`); doc:content:98                                                                                                                  |
| #21 Additional directories | `schema:$defs/SessionAdditionalDirectoriesCapabilities`, `NewSessionRequest.additionalDirectories`, `ResumeSessionRequest.additionalDirectories`, `SessionInfo.additionalDirectories`; doc:session-setup:487-519 |
| #22 Auth status            | `schema:$defs/AuthStatusRequest`, `AuthStatusResponse`, `AuthStatusUpdateNotification`, `AuthState`, `AuthAccount`, `AgentAuthCapabilities.status`; doc:authentication:344-494                                   |

#17, #18, #19 and #22 are all in the stable schema at beta.7. Only #16 is unstable.

---

## 6. Gaps no open issue tracks

Ordered by impact.

| Gap                                                                 | Impact                                                                                                        |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| G4: commands sent without `type`                                    | A beta.7-strict client shows no slash commands. One-line fix per call site.                                   |
| G6: held prompts survive `session/cancel`                           | Stop does not stop a queued follow-up. Touches the turn lock.                                                 |
| G3: chunk replay without the emptying upsert                        | Doubled history when a client re-resumes a session it already holds. Belongs with #14.                        |
| G5: the echo opt-out                                                | A required update can be switched off. #23 asks to record it; no issue removes or renames it.                 |
| G11: `running` held for background work                             | Conflicts with the foreground and background model. #17 is related but does not name it as a conformance gap. |
| G7: unadvertised content accepted                                   | Audio is silently turned into a text note. #20 covers audio support, not the required rejection.              |
| G8, G9: lenient MCP entries and `cwd`                               | A client is not told its server list or directory was invalid.                                                |
| G10: repeated `initialize` rejected                                 | Breaks a client that downgrades by repeating.                                                                 |
| Batches and null ids accepted (3.4)                                 | Harmless to conformant clients.                                                                               |
| G13: no `unknown` state                                             | Only matters if lacp can lose sight of a session.                                                             |
| Live `session_info_update` missing                                  | Titles appear only after a resume.                                                                            |
| `systemPrompt`, `session/set_title`, markdown plans, `plan_removed` | Stable optional features with no issue.                                                                       |
| Stale pin                                                           | `V2.ts:2` and `docs/decisions/0001-acp-version.md:52` still say alpha.9.                                      |

---

## 7. What I could not determine

1. **Replay ids across a restart.** lacp replays a user message under Letta's `otid` (`Translator.ts:439`). I did not check
   that Letta's stored history returns the `client_message_id` lacp sent as `otid`. If it does not, the required id match in
   doc:session-setup:286-290 fails.
2. **Held prompts after `session/close`.** I did not trace what a prompt waiting on the turn lock does once the session's scope
   is closed (`Agent.ts:851-867`). The spec wants `-32800`.
3. **Permission cancellation.** I read the comment and call site in `Frames.ts:246-298`, not `src/agent/Operations.ts`. That
   lacp sends `$/cancel_request` for pending permission requests on cancel is taken from the comment.
4. **Whether G13 can happen.** I did not look for a lacp state that the spec would call lost observability.
5. **Invalid `session/list` cursor.** The spec wants `-32602` (doc:session-list:159). lacp passes the cursor to Letta
   (`Agent.ts:621`); what comes back for a bad one depends on Letta.
6. **Field value rules I did not check in lacp:** tool call locations 1-based and absolute, notice titles never empty
   (`schema:$defs/Notice.title` has `minLength: 1`), `updatedAt` always RFC 3339.
7. **Unknown-field tolerance.** That lacp ignores unknown fields on input comes from the decision document
   (`docs/decisions/0001-acp-version.md:53`); I did not test it.
8. **The strict reading of `systemPrompt` for an agent without the capability** (4.4). The page does not settle it.
9. **Runtime behavior.** Nothing here was run. Client behavior (T3, Zed, v1 clients) was out of scope.
10. **Upstream pages not read:** subagents, security, migration, and most of authentication. Changelog entries were read by
    title only.
