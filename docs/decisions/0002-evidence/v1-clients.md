# Issue #23: representative ACP v1 clients and lacp's v1 surface

Researched 2026-12-13. Scope: CodeCompanion.nvim, agent-shell, marimo, Zed's default path, the stable
v1 schema, and `AcpServer.initialize`. Out of scope (other agents): the v2 schema, T3 Code, Zed's v2 path.

"Read" means I read it in the cited source. "Inferred" means I concluded it from what I read and did not
run or test it. Nothing fetched was executed. Fetched files are under
a scratch directory.

## 1. Headline

- **No v1 client breaks.** All four still send `protocolVersion: 1` (read), and lacp answers v1 to that.
- None of the four requests v2 on its default path. Zed requests v2 only behind the `acp-beta` flag.
- The stable v1 schema is now **1.38.0** (decision doc and `src/acp/V1.ts:2` say 1.26.0). Every stable
  addition since is optional and capability-gated. lacp sends nothing the 1.38.0 stable schema lacks.
- Three negotiation deviations from the current v2 rules, none hit by these four clients (section 4).
- Two soft gaps: lacp sends legacy `plan` to a client that advertises `plan` (Zed), where the spec now
  says SHOULD `plan_update`; and marimo gets no model picker from lacp (it reads legacy `models`).

## 2. Clients

### 2.1 Zed, default (non-beta) path

Repo `zed-industries/zed`, commit `3c13985892fd12d6d262cc60500da974f4240baa` (HEAD on 2026-12-13, the
same commit the issue cites).

| Claim                                                                              | Source                                    | Kind |
| ---------------------------------------------------------------------------------- | ----------------------------------------- | ---- |
| v2 is tried only when `AcpBetaFeatureFlag` is set; otherwise `v1::connect`         | `crates/agent_servers/src/acp.rs:146-181` | read |
| Flag name is `acp-beta`, a `PresenceFlag`                                          | `crates/feature_flags/src/flags.rs:22-28` | read |
| Sends `InitializeRequest::new(ProtocolVersion::V1)`                                | `crates/agent_servers/src/acp/v1.rs:673`  | read |
| `clientInfo`: name `zed`, version, title = release channel                         | `v1.rs:675-677`                           | read |
| Rejects a response below v1 only                                                   | `v1.rs:414`, `v1.rs:686`                  | read |
| SDK pin `agent-client-protocol = "=5.8.0"` with `unstable`, `unstable_protocol_v2` | `Cargo.toml:518`                          | read |

Client capabilities (`v1.rs:521-555`, read): `fs.readTextFile` and `fs.writeTextFile` true, `terminal`
true, `auth.terminal` true, `session.configOptions.boolean`, `session.compaction`, `session.notices`,
`session.cursors` only with the beta flag, `elicitation.form` and `elicitation.url`, `subagents`, `plan`,
and `_meta` `terminal_output: true`, `terminal-auth: true`.

v1 methods (all read in `v1.rs`):

| Method                      | Line     | Gate                                                                        |
| --------------------------- | -------- | --------------------------------------------------------------------------- |
| `session/load`              | 1317     | `agentCapabilities.loadSession` (1586-1588, 1616)                           |
| `session/resume`            | 1327     | `sessionCapabilities.resume` (1594-1598)                                    |
| `session/list`              | 304      | `sessionCapabilities.list` (about 718-722)                                  |
| `session/close`             | 67, 1461 | `sessionCapabilities.close` (981-982)                                       |
| `session/set_mode`          | 1515     | applies the user's default mode when the response has `modes`               |
| `session/set_config_option` | 240      | none seen                                                                   |
| `session/set_model`         | never    | 0 matches for `SetSessionModelRequest`, `set_model` in `v1.rs` and `acp.rs` |

Also calls, each behind an agent capability lacp does not advertise: `session/delete` (360),
`session/fork` (1708), `session/set_title` (1968), `auth/status` (1735), `logout` (1803).

Not determined: who has the `acp-beta` flag by default (staff or nobody). That is the v2 agent's part.

### 2.2 CodeCompanion.nvim

Repo `olimorris/codecompanion.nvim`, commit `bebdb352dff7d0f220c15fde45d02d51ecdf7f47`.

| Claim                                                                             | Source                                                                 | Kind |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ---- |
| `protocolVersion = 1`                                                             | `lua/codecompanion/adapters/acp/claude_code.lua:32`, `opencode.lua:26` | read |
| Capabilities: `fs = { readTextFile = true, writeTextFile = true }` only           | `claude_code.lua:33-35`                                                | read |
| `clientInfo`: `CodeCompanion.nvim`, `1.0.0`                                       | `claude_code.lua:36-39`                                                | read |
| Adds `subagents = {}` when the `subagents` option is on                           | `lua/codecompanion/acp/init.lua:218-222`                               | read |
| An agent answering a different version only logs a warning, then continues        | `acp/init.lua:231-239`                                                 | read |
| Full method list has no `session/resume`, `session/set_mode`, `session/set_model` | `lua/codecompanion/acp/methods.lua:1-15`                               | read |

Methods (read, `acp/init.lua`): `session/load` 574-577 gated on `loadSession` (551-553); `session/list`
421 gated on `sessionCapabilities.list` (375-380); `session/close` 743-748 gated on
`sessionCapabilities.close` being a table (385-390); `session/set_config_option` 1279. Model changes go
through the config option with category `model` (1211-1218). `systemPrompt` is added to `session/new`
and `session/load` only if the agent advertises `sessionCapabilities.systemPrompt` (479-491, 561).

Limits: parameters are per adapter and I read 2 of the 15 bundled adapters. lacp has no bundled adapter,
so a lacp user writes their own (inferred from the adapter directory listing).

### 2.3 agent-shell (Emacs)

Repos `xenodium/agent-shell` commit `1c8ea05847b124bd50aae80bb9e3fa3bc226c9ee` and `xenodium/acp.el`
commit `d88257acea098a4777366a42c177a27f0b2ca103`.

| Claim                                                                                                                                                       | Source                                       | Kind                   |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ---------------------- |
| `:protocol-version 1`                                                                                                                                       | `agent-shell.el:8149-8150`                   | read                   |
| `clientInfo`: `agent-shell`, `Emacs Agent Shell`, version                                                                                                   | `agent-shell.el:8151-8153`                   | read                   |
| Capabilities: `fs` read and write (default on, `agent-shell.el:697`), `elicitation.form` only with an experimental switch. No `terminal`, `auth`, `session` | `acp.el:615-656`, `agent-shell.el:8154-8156` | read                   |
| Users can add capabilities through a hook (example: `subagents`)                                                                                            | `agent-shell.el:287`, `agent-shell.el:650`   | read (docstrings only) |

Methods acp.el can build (`acp.el:639-1004`, read): `initialize`, `authenticate`, `session/new`,
`session/prompt`, `session/set_mode`, `session/set_model`, `session/set_config_option`, `session/resume`,
`session/fork`, `session/list`, `session/load`, `session/delete`, `session/set_title`, `session/cancel`.
There is **no `session/close`**.

Use (read, `agent-shell.el`):

- Model: `session/set_config_option` (8265) when a config option with category `model` exists, else
  `session/set_model` (8307).
- Mode: same rule with category `mode`, else `session/set_mode` (8344).
- Restore: `session/load` or `session/resume` (9461, 9467). Verbosity `last`, `first-last`, `full` prefer
  load; `minimal` prefers resume (9061-9079).
- `session/list` (9581, 10328), gated on `sessionCapabilities.list` (8161-8164).

Inferred: lacp always sends config options for mode and model, so agent-shell takes the
`set_config_option` branch and does not call `session/set_model` or `session/set_mode` against lacp.
Inferred: `(form . nil)` is serialized by `json-serialize` (`acp.el:1258`) as `{}`, which lacp's
`Predicate.isNotNullish` check (`src/acp/V1.ts:79`) reads as supported. Not run.

### 2.4 marimo

Repo `marimo-team/marimo`, commit `e692ed8e99ab35bd81b5de2740a542dcea8ce1fb`. Client library
`marimo-team/use-acp` commit `90356713d918a20e9001ecb2f0224dbd9cba0cfc` (package version 0.2.6).

| Claim                                                                         | Source                                                               | Kind                            |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------- |
| `protocolVersion: 1`, capabilities `fs` read and write only, no `clientInfo`  | `frontend/src/components/chat/acp/agent-panel.tsx:744-753`           | read                            |
| Depends on `@zed-industries/agent-client-protocol ^0.4.5` and `use-acp 0.2.6` | `frontend/package.json:92`, `:151`                                   | read                            |
| use-acp depends on `@agentclientprotocol/sdk ^0.4.9`                          | use-acp `package.json:79`                                            | read                            |
| `session/new` with `mcpServers: []`                                           | `agent-panel.tsx:812-815`                                            | read                            |
| `session/load` to restore a session                                           | `agent-panel.tsx:843-854`                                            | read                            |
| `setSessionModel` on model change                                             | `agent-panel.tsx:1082-1085`                                          | read                            |
| That SDK maps `setSessionModel` to `session/set_model`                        | `agentclientprotocol/typescript-sdk` tag `v0.4.9`, `src/schema.ts:9` | read                            |
| `setSessionMode` on mode change                                               | `agent-panel.tsx:1114-1117`                                          | read                            |
| The model list comes from `newSession.models` / `loadedSession.models`        | `agent-panel.tsx:819-821`, `:859-861`                                | read                            |
| Agent ids are a fixed set: claude, gemini, codex, opencode, cursor            | `state.ts:15-18`, `state.ts:233`                                     | read (grep, not the whole file) |

No match for `configOption`, `listSessions`, `resumeSession`, `closeSession` in `agent-panel.tsx`,
`state.ts`, `model-selector.tsx`. So marimo does not call `session/list`, `session/resume`,
`session/close` or `session/set_config_option` from those files (read by grep; other files not checked).

Inferred consequences for lacp:

- lacp's v1 session responses carry `modes` and `configOptions` but no `models` (`src/acp/V1.ts:221-226`),
  so marimo would show no model picker and never send `session/set_model`. Mode switching works through
  `modes` and `session/set_mode`.
- lacp is not in marimo's agent list, so it is not selectable there without a marimo change. Not verified
  beyond `state.ts`.
- marimo may still track the tag sha `42bf16a` for use-acp v0.2.6; I read HEAD, which has the same version.

### 2.5 Summary matrix (dated 2026-12-13)

| Client             | Sends | Asks for v2          | load | resume | list | close | set_mode           | set_model            | set_config_option |
| ------------------ | ----- | -------------------- | ---- | ------ | ---- | ----- | ------------------ | -------------------- | ----------------- |
| Zed default        | 1     | only with `acp-beta` | yes  | yes    | yes  | yes   | yes (default mode) | no                   | yes               |
| CodeCompanion.nvim | 1     | no                   | yes  | no     | yes  | yes   | no                 | no                   | yes               |
| agent-shell        | 1     | no                   | yes  | yes    | yes  | no    | fallback only      | fallback only        | yes               |
| marimo             | 1     | no                   | yes  | no     | no   | no    | yes                | yes (needs `models`) | no                |

"yes" means the client has the call in source, gated as described above. It is not a smoke result. I ran
no client against lacp.

### 2.6 Other clients

The upstream client list (`docs/get-started/clients.mdx` at `6cfd016`) is now long: JetBrains IDEs,
Qt Creator, Visual Studio, several VS Code extensions, Obsidian, Sublime, and about 20 terminal clients.
JetBrains AI Assistant is the one I would call significant. Its source is closed, so I could not
determine its `protocolVersion` or method use. I did not read any of the others.

## 3. Stable v1 schema: 1.26.0 to 1.38.0

Repo `agentclientprotocol/agent-client-protocol`, commit `6cfd016aa671d049c7ae35a0354f09b68168050c`
(2026-12-11). Latest release tag `schema-v1.38.0`, 2026-12-11. Read: `schema/v1/CHANGELOG.md`,
`schema/v1/schema.json`, `schema/v1/meta.json`, their unstable twins, and `docs/protocol/v1/*.mdx`.

### 3.1 Stable changes since 1.26.0 and their effect on lacp

| Version | Change                                                                                                                                  | Effect on lacp                                                                                                                                                                                                                                                            |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1.28.0  | `Cost.currency` accepts non-ISO units                                                                                                   | None. lacp sends no `cost` (`src/acp/ProjectV1.ts:169`).                                                                                                                                                                                                                  |
| 1.30.0  | Client system prompt stabilized: `systemPrompt` on `session/new`, `load`, `resume`; agent capability `sessionCapabilities.systemPrompt` | Optional. lacp does not advertise it and drops the field. CodeCompanion and agent-shell both send it only when advertised (read). Feature gap, not a break.                                                                                                               |
| 1.34.0  | Plan operations stabilized: `plan_update`, `plan_removed`, client capability `plan`                                                     | Soft gap, see 3.3.                                                                                                                                                                                                                                                        |
| 1.34.0  | Subagent sessions stabilized: `subagent_update`, `session_message`, client capability `subagents`, tool content type `session`          | None. lacp sends none of it.                                                                                                                                                                                                                                              |
| 1.35.0  | Schema rejects string payloads for boolean config setters                                                                               | None in practice. lacp rejects every boolean setter (`src/agent/AcpServer.ts:185-189`). A request with `type: "boolean"` and a string `value` would decode as the string variant and be passed to `setConfigOption` (inferred, not tested); the result is still an error. |
| 1.36.0  | `speed` config option category                                                                                                          | None. lacp's category is an open string (`src/acp/V1.ts:189`).                                                                                                                                                                                                            |
| 1.36.0  | Authentication status stabilized: `auth/status`, `auth/status_update`, capability `auth.status`                                         | Optional, not advertised. Tracked by #22.                                                                                                                                                                                                                                 |
| 1.37.0  | Session titles stabilized: `session/set_title`, capability `sessionCapabilities.title`                                                  | Optional, not advertised. Zed and agent-shell call it only when advertised (read).                                                                                                                                                                                        |
| 1.38.0  | Docs name `-32800` Request cancelled                                                                                                    | None. lacp has the code (`src/jsonrpc/JsonRpc.ts:79`) and handles `$/cancel_request` (`src/jsonrpc/Peer.ts:52-53`).                                                                                                                                                       |

Everything else in 1.27.0 to 1.38.0 is marked `(unstable)` or is documentation.

### 3.2 What lacp sends or advertises, checked against 1.38.0

All present in the stable schema (read, by comparing `schema.json` definitions with `src/acp/V1.ts` and
`src/acp/ProjectV1.ts`):

- `initialize` response: `protocolVersion`, `agentCapabilities` (`loadSession`, `promptCapabilities`,
  `mcpCapabilities`, `sessionCapabilities.list` / `resume` / `close`), `authMethods` with
  `type: "terminal"`, `id`, `name`, `description`, `args`, and `agentInfo`.
- Session responses: `sessionId`, `modes`, `configOptions` (select options with `description`, `category`).
- Updates: the three chunk kinds with optional `messageId`, `tool_call` (with `name`), `tool_call_update`,
  `plan`, `available_commands_update`, `current_mode_update`, `config_option_update`,
  `session_info_update`, `usage_update`, `notice` (gated on `clientCapabilities.session.notices`).
- Stop reasons, tool kinds, tool statuses, plan entry statuses and permission option kinds match.

Not in the schema:

- `session/set_model` is in neither `meta.json` nor `meta.unstable.json`. lacp only receives it
  (`src/agent/AcpServer.ts:67-72`), never advertises it. From section 2, none of the four clients would
  send it to lacp today (inferred). I did not verify the comment's "removed in 0.13.5".
- Error `-32022` is not a named v1 code. The v1 `ErrorCode` type allows other integers, so it is valid.

Stale text: `src/acp/V1.ts:2` and the decision doc name schema 1.26.0.

Schema is stricter than lacp on input, which is fine for a lenient decoder: `mcpServers` is required on
`session/new` and `session/load`; lacp accepts it missing (`src/acp/V1.ts:217`, `:234`).

### 3.3 Soft gap: plans for clients that advertise `plan`

`docs/protocol/v1/agent-plan.mdx:53-55` (read): without the client capability the agent MUST use `plan`;
with it the agent SHOULD send `plan_update` instead. lacp always sends `plan`
(`src/acp/ProjectV1.ts:149-156`) and does not decode `clientCapabilities.plan` (`src/acp/V1.ts:38-52`).
Zed advertises `plan` (`v1.rs:553`). This is a SHOULD, and `plan` is still in the schema, so nothing
breaks. Whether Zed renders a legacy `plan` the same way when it advertised `plan` is not determined.

## 4. Negotiation in `AcpServer.initialize`

Code: `src/agent/AcpServer.ts:280-343`. Rules: `docs/protocol/v2/initialization.mdx:104-141` and
`docs/protocol/v1/initialization.mdx:95-101` at `6cfd016` (read).

| Case                                         | lacp does                                                                                            | Rule                                                                                                                                                      | Verdict                                                                                                                |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Requests 1                                   | v1 surface, `protocolVersion: 1` (lines 319-342). Tested: `test/acp-server.test.ts:10`               | v1: same version back. v2: highest supported at or below                                                                                                  | OK                                                                                                                     |
| Requests 2, v2 shape (`info` present)        | v2 (287-310). Tested: `test/acp-server.test.ts:21`                                                   | Select 2                                                                                                                                                  | OK                                                                                                                     |
| Requests 2, v1 shape (no `info`)             | v1, `protocolVersion: 1` (287, then 319-342)                                                         | Select 2, validate against v2; a missing required `info` would be `-32602`                                                                                | Deliberate deviation (decision doc point 3). Kinder to hybrid clients than the rule. No test found for this exact case |
| Requests 2 with `LACP_ACP_VERSION=1`         | v1. Tested: `test/acp-server.test.ts:33`                                                             | Highest supported at or below                                                                                                                             | OK                                                                                                                     |
| Requests 0                                   | `-32022`, data `{ requested: 0, supported: [1, 2] }` (312-317). Tested: `test/acp-server.test.ts:41` | Same                                                                                                                                                      | OK                                                                                                                     |
| Requests 0 with `LACP_ACP_VERSION=1`         | Answers v1 with `protocolVersion: 1` (the 312 guard needs max 2)                                     | v1 rule: answer with the latest supported                                                                                                                 | OK under v1 rules; not what the v2 page says, which is moot when v2 is off                                             |
| Requests 3 or more, v2 shape                 | v2                                                                                                   | Select 2, ignore what does not parse                                                                                                                      | OK                                                                                                                     |
| Requests 3 or more, any other shape          | v1                                                                                                   | Select 2                                                                                                                                                  | Deviation, same cause as row 3. No known client                                                                        |
| Missing or non-integer `protocolVersion`     | `-32602` (284-286)                                                                                   | `-32602`                                                                                                                                                  | OK                                                                                                                     |
| Negative, or above 65535                     | Negative: `-32022`. Above 65535: accepted as v2 or v1. `Schema.Int` has no range (line 40)           | Out of range MUST be `-32602`                                                                                                                             | Minor deviation                                                                                                        |
| Second `initialize` before any other request | `-32600` "already initialized" (281-283). Pinned by `test/acp-server.test.ts:65`                     | v2 page 137-141: the client MAY repeat `initialize`; the agent handles each like the first. Only agents that implement just an earlier version may refuse | Deviation. lacp implements v2, so it should accept the repeat                                                          |

Why the repeat matters: the v2 page tells a client that asked for 2 and was given 1 that it may send
`initialize` again with v1 parameters. lacp would answer `-32600`. None of the four v1 clients does this
(read: each sends one `initialize`). Zed's beta path falls back through `v1::connect` with the command
(`acp.rs:167-176`), which I take to be a new process, not a repeat (inferred; the v2 agent should confirm).

`-32022` is checked before any other parameter except the version header, as the rule requires.
`protocolVersion` in a v1 answer never exceeds the request for requests of 1 or more.

## 5. Could not determine

- Who gets Zed's `acp-beta` flag by default.
- JetBrains AI Assistant's version and method use (closed source).
- The 13 CodeCompanion adapters I did not read, and what a user-written lacp adapter would send.
- Whether marimo can run an agent outside its fixed list.
- Any runtime behaviour. I ran no client and no lacp test; every "works" above is from reading source.
- Whether Zed treats legacy `plan` differently after advertising `plan`.
