# Architecture

`lacp` is a pure Effect v4 program. Every component is a `Context.Service` with a `static layer`; layers are
provided once, in `src/Cli.ts` / `src/main.ts`.

```
src/
├── main.ts               entry: Node services, Host, stderr logging, runMain
├── Cli.ts                effect/cli: `lacp`, `lacp setup`, `lacp doctor`; flags with env fallbacks
├── Config.ts             LacpConfig (auth mode, agent, model, permission mode, ACP version, …)
├── Host.ts               the host process environment (env, platform, cwd, home) as a service
├── LogFile.ts            the optional log file (`LACP_LOG_FILE`), alongside stderr
├── SchemaUtil.ts         `opt`/`optNull`: optional schema fields that may hold `undefined` (JSON drops them)
├── jsonrpc/              transport-agnostic JSON-RPC 2.0
│   ├── JsonRpc.ts        wire schemas, error codes, RpcError
│   ├── Method.ts         typed method descriptors, handlers, dispatchers
│   ├── Pending.ts        outstanding requests by id (shared with the Letta connection): answered by the reader, all failed on close
│   ├── Transport.ts      NDJSON over stdio (single writer fiber) / in-memory queues for tests
│   └── Peer.ts           bidirectional peer: requests both ways, batches, cancellation (ACP or MCP style)
├── acp/                  the ACP wire formats
│   ├── Content.ts        shared content blocks and small types
│   ├── V1.ts, V2.ts      method descriptors and schemas per protocol version
│   ├── Mcp.ts            the client's `mcpServers` (v1 or v2 shape) → MCP server configs
│   └── ProjectV1.ts, ProjectV2.ts   domain events → session/update per version
├── domain/
│   ├── Events.ts         the version-neutral session model (v2-shaped)
│   └── ClientProfile.ts  the client resolved at `initialize`: protocol version, capabilities, and the quirk table
├── agent/
│   ├── AcpServer.ts      initialize negotiation; v1 and v2 feature lists (capability + handlers) over the core
│   ├── Features.ts       a feature pairs an advertised capability with its handlers; a surface is their sum
│   ├── Agent.ts          the core service: opening sessions, their runtimes and the public operations (turns, history)
│   ├── Session.ts        the session record (which fiber mutates each field), its translator and MCP tool updates
│   ├── Frames.ts         a runtime's frames → events, approvals, questions, compactions, turn ends (held turns, grace), over an explicit `Deps`
│   ├── Operations.ts     a session's in-flight MCP tool calls and approval requests, by Letta's `request_id`, and question forms, by tool call id
│   ├── Runtime.ts        `runtime_start` for a conversation: lacp's client info and flags, frames subscribed first
│   ├── Turn.ts           a turn's phase (Submitted, Queued, Running, Held) and its transitions
│   ├── TurnTrace.ts      a prompt's diagnostics: its steps, its waits, its summary, its `Agent.turn` span
│   ├── AgentResolver.ts  which Letta agent a session uses: configured, the host's last one, or a new one
│   ├── Settings.ts       a session's model, effort and mode: config options and applying changes (a service)
│   ├── SessionIds.ts     lacp's own ids for sessions created before their conversation, and each session's stored record
│   ├── Workspace.ts      a session's additional workspace roots: validation, what the agent is told of them, and when
│   ├── Errors.ts         the core's errors, mapped onto JSON-RPC errors by AcpServer
│   ├── AuthStatus.ts     whether the user needs to sign in to Letta: read from the backend, the host's credential and what Letta last said
│   ├── Client.ts         the client port: the client's profile; emit events / request permission / ask questions on its surface
│   ├── Prompt.ts         ACP prompt content → Letta message content; slash-command detection
│   └── PromptKeys.ts     a prompt's idempotency key → its message id (UUIDv5); the keyed prompts a record keeps
├── letta/
│   ├── Executable.ts     finds and validates the host's `letta`; picks Node or Bun for `letta.js`
│   ├── Login.ts          where Letta Code's login lives (settings file or keychain)
│   ├── AppServer.ts      spawns `letta server --listen`, WebSocket client, request correlation, restarts
│   ├── Protocol.ts       schemas for App Server commands and frames (`RuntimeFrame`, `Delta` unions)
│   ├── Dropped.ts        telling an answer Letta Code dropped (over 4 MiB) from one still on its way
│   ├── History.ts        a conversation's stored messages, read around what Letta does not return
│   ├── Commands.ts       Letta's slash commands as an editor sees them
│   ├── Models.ts         Letta's models → model choices with effort levels; how a change is applied
│   ├── Translator.ts     stream deltas / history rows → domain events
│   ├── Tools.ts          tool-call presentation (titles, kinds, locations, diffs, plans)
│   ├── Questions.ts      Letta's `AskUserQuestion`: offering the tool, its receipt, and the message that answers it
│   └── Errors.ts
└── mcp/                  an MCP client for the servers the ACP client provides
    ├── Config.ts         McpServerConfig (stdio / Streamable HTTP), McpError
    ├── Protocol.ts       MCP lifecycle, tools and server-to-client method schemas
    ├── Transports.ts     stdio (child process) and Streamable HTTP (POST + JSON/SSE, session id) transports
    ├── McpClient.ts      initialize, paginated tools/list, list_changed, tools/call, roots/list, ping
    └── Bridge.ts         McpBridges: a session's servers as Letta external tools (names, definitions, results)
```

## The client profile

`initialize` resolves one `ClientProfile` (`domain/ClientProfile.ts`) and hands it to `AcpClient.select`. It holds
the negotiated protocol version, the client's name and version, its capabilities in a version-neutral shape
(`terminalAuth`, `notices`, `elicitation.form` / `.url`), and its quirks. `V1.clientProfile` and `V2.clientProfile`
read each version's request into it. The core asks `AcpClient.profile` whether the client supports a feature; the
projectors take their settings from it (`ProjectV1.features`, `ProjectV2.features`).

Quirks are the things lacp does because of who the client is, not what it advertised. They live in one table,
`QUIRKS`, each with its reason, the protocol version it was seen on, and the client names it applies to. No other
module checks a client's name.

What the agent advertises and what it serves come from one list per version (`agent/Features.ts`). A feature is
either `advertised` (a capability plus at least one handler) or `baseline` (methods the protocol has no capability
for). `Features.surface` folds the list into the `initialize` capabilities and the method dispatcher.

## Sessions and conversations

`session/new` creates nothing in Letta, and lacp never creates agents. It reads the agent (configured, or found in
the host's Letta settings) and the model catalog, and fails if there is no agent to use (`AgentNotFound`, as
opposed to `AgentUnavailable` when Letta cannot be asked). It then opens a _pending_ session with an id from `SessionIds` (`lacp-<uuid>`), the
agent's model and effort, the configured permission mode (Unrestricted by default) and Letta's built-in slash
commands. Changing the model, effort or mode only records the choice. The first prompt then creates the conversation, with `runtime_start` (`create_conversation`, the session's mode), applies
the chosen model and effort to the new conversation, and records the conversation in the session's record (`SessionIds`). The runtime's device
status then supplies the session's real commands. A session lock serializes this with config changes made
meanwhile.

Session setup registers command updates and MCP failure notices with the request's `afterResponse`. Registration
closes when the handler exits, including for children that inherited its context. The peer dispatches each
successful response's follow-ups at most once, after the local stdout sink consumes the whole reply or batch.
An interrupted dispatch can leave work unfinished. Only the client knows when it has received a reply.

Opening and closing a session id take a lock of that id, and so does looking a session up for a prompt or config
change: a request for a session that is still opening waits for it, instead of finding it without its runtime and
giving it a new conversation. A close can be cancelled while it waits for the session's turn to end, which leaves
the session open; removing the session and closing its scope are one uninterruptible step.

`SessionIds` keeps a record of each such session in memory and in `~/.letta/lacp/sessions`, so a
`lacp-` id resumes or loads its conversation in this process or a later one, and `session/list` reports
conversations under the id they were created for. A `lacp-` id without a conversation reopens as a pending
session again. Sessions opened on a stored conversation (`session/load`, `session/resume` with a conversation
id) start their runtime at once.

A record is one JSON file, `session-<sessionId>.json`:
`{ "version": 1, "sessionId", "conversationId"?, "promptIds"?, "parentSessionId"?, "additionalDirectories"?, "toldDirectories"?, "deletedAt"? }`
(`promptIds`: see "Idempotency keys" below; `parentSessionId`: see "Forking a session"; `additionalDirectories`
and `toldDirectories`: see "Additional directories"; `deletedAt`: see "Deleting a session"), read,
upserted and removed through `SessionIds`, and written whole (a temporary file, then a rename). A session opened
on a conversation id can have a record too, under that id. `conversation-<conversationId>.json` is an index
entry, `{ sessionId, conversationId }`, from a conversation to the `lacp-` session whose record names it. It
counts only while that record still names the conversation.

The record is where later per-session facts go. A new one is an optional field of the record's schema: older
files decode without it and nothing is migrated. A lacp that does not know a field keeps it when it rewrites the
record. lacp 0.2.4 and before wrote the bare pair `{ sessionId, conversationId }` to both files. A session file
without a `version` is that pair and reads as a record, and a new record still reads as the pair in an older lacp.

The store never fails a session. A file that cannot be read or decoded is ignored with one warning and replaced
by the next write. A record with a higher `version` is ignored with a warning and never overwritten. A write or
a removal that fails is a warning: the change holds for this process, and the session will not resume under its
id in a later one. The one exception is the marker of a deleted session (`forget`), which fails the delete
instead of holding for this process only (see "Deleting a session").

A session closed or deleted while its first prompt is creating the conversation keeps that conversation: once
Letta has created it, lacp records it for the session and sets nothing else up, and the prompt is answered
`-32800`. A session already closed when its turn at the setup lock comes creates none.

## Deleting a session

ACP v2 `session/delete` (capability `session.delete`) means **forget only**: lacp hides the session and never
deletes, archives or changes the Letta conversation, its messages, the agent or its memory. No App Server command
is sent for it beyond what closing the session sends. v1 has no such method and its capabilities are unchanged.

The spec allows a soft delete if it is honored everywhere: the session leaves `session/list`, and every later
request for it except `session/delete` and `session/close` fails with `-32002`. Dropping lacp's record would not
do that, because lacp does not list from its records. `session/list` asks Letta for the agent's conversations,
and an id reaches a conversation in three ways:

| Session id                                 | Listed as                                               | Opens                                                                                     |
| ------------------------------------------ | ------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `lacp-…`, never prompted (no conversation) | never listed                                            | a pending session, like any `lacp-` id without a record                                   |
| `lacp-…` whose record names a conversation | under the `lacp-` id (through the conversation's index) | that conversation                                                                         |
| a Letta conversation id                    | under its own id, when no `lacp-` record names it       | that conversation, also when a `lacp-` id exists for it, and for any agent's conversation |

So the marker is on the conversation, not on the id that was deleted.

- **Where.** `deletedAt` (an ISO time; only its presence counts) in the record filed under the conversation's
  own id, `session-<conversationId>.json`. It is the whole marker: one file, written whole or not at all. The
  `lacp-` session's own record stays, without its `promptIds`, because it is what maps the `lacp-` id to the
  conversation. Without it that id would open as a new, empty session instead of failing.
- **What it covers.** `SessionIds.forgotten(id)` resolves the id to its conversation (the record's
  `conversationId`, else the id itself unless lacp issued it) and reads that conversation's record. One marker
  therefore covers the `lacp-` id, the conversation's own id, and any other session whose record names the
  conversation. `Agent.listSessions` drops forgotten conversations. `Agent.loadSession` fails with
  `SessionNotFound` (`-32002`) before it asks Letta anything, which covers v1 `session/load` and `session/resume`
  and v2 `session/resume`. Prompts and config changes need an open session, and a deleted one is closed, so they
  fail with `-32002` as for any unknown session. A listing page can come back shorter than Letta's, or empty with
  a `nextCursor`: the cursor is Letta's and is not affected.
- **How long.** It never expires, and nothing lifts it: not a restart, and not the conversation being continued
  from another Letta client. lacp cannot tell someone continuing a conversation elsewhere from Letta's own
  background work on it, the spec says a deleted session stays out of future lists without condition, and a
  session T3 Code deleted on its own must not come back because Letta touched it. A user who wants it back
  removes the marker file.
- **Who sees it.** Every lacp on the same home. Not Letta Code, Letta's apps, or lacp on another machine: the
  conversation is all there for them. A lacp older than this one reads the marked record as a record and keeps
  the field when it rewrites it, but does not honor it. An lacp process that already has the record cached, or
  has the session open, keeps it until it ends.
- **A session that never had a prompt** has no conversation, so there is nothing to list or hide. It is closed
  and forgotten for the life of the process (`-32002` on resume), and nothing is written: T3 Code deletes one
  such session per provider check, and a file for each would pile up without limit. In a later lacp its id opens
  as an empty pending session, as any unused `lacp-` id does. This is the one place lacp falls short of "later
  requests fail with `-32002`"; nothing of the deleted session can come back through it, because it had nothing.
- **Order** (`Agent.deleteSession`, under the session id's lock). First the session is closed exactly as
  `session/close` closes it: its turn is cancelled (`abort_message`) and reported `idle` with `cancelled`, held
  prompts are answered `-32800`, and its scope ends, which withdraws open permission requests, answers Letta for
  MCP calls in flight and stops its runtime and MCP servers. Then, if a first prompt was creating the
  conversation at that moment, the delete waits for it (the setup lock), so the new conversation is forgotten
  too. Then the marker is written, and last any other open session on the same conversation is closed. The
  client therefore sees the turn's `idle` and the `-32800`s before the delete's `{}`.
- **All or nothing.** A cancelled delete (`$/cancel_request`) can only stop while the close waits for the turn,
  which leaves the session open and not forgotten. From the closed session on, the delete is uninterruptible.
  Unlike the rest of the store, `SessionIds.forget` fails when the marker cannot be saved (an unwritable
  directory, or a record a newer lacp wrote, which is never overwritten), and it marks nothing in memory first.
  The delete is then answered `-32603`: the session's work was stopped, and it is still listed and still opens.
  A session is never hidden in one process only to return in the next.
- **Answers.** `{}` for a deleted session, for one deleted before, and for an id lacp never saw; none of these
  asks Letta whether the conversation exists, so a delete works with Letta down, and another agent's
  conversation is forgotten like any other id. An id that is not a possible file name (`../x`, an empty string)
  is no session id: `{}`, nothing written. A request without a string `sessionId` is `-32602`. lacp has no child
  sessions, so the rule that one cannot be deleted does not arise.
- **Idempotency keys.** `promptIds` are dropped from the records with the delete. A key only ever answers a
  retry of a prompt in its own session, and no prompt can be sent to a deleted session again, so nothing is left
  that a key could answer. If the marker is removed by hand, the keys are gone: a retry of an old key is then a
  new prompt, unless Letta Code's own hour-long record still has it.
- **`session/close` deletes nothing**: it writes no file and the session lists and resumes as before.

What a client calls this is not lacp's to choose. T3 Code's session list asks "Permanently delete native ACP
session?", and Zed's archive has a "Delete Thread" button; with lacp both hide the session and keep the
conversation. T3 Code also deletes on its own: the session of every provider check (never prompted, so nothing
is written) and the hidden session of every text-generation call.

## Forking a session

ACP v2 `session/fork` (capability `session.fork`, unstable in the beta.7 schema) makes a new session from an
existing one. lacp forks **at the head only**: Letta copies the source's conversation as it stands
(`conversation_fork`, no body), and the copy becomes a session with an id and a record of its own. v1 has no such
method and its capabilities are unchanged.

- **What Letta does** (run on Letta Code 0.34.98, local backend). The new conversation is on the source's agent,
  so the two share the agent and its memory and nothing else: a prompt to one leaves the other's stored rows
  unchanged. Every copied row has a new id; a user row keeps its `otid`, so a prompt has the same message id in
  both. The new conversation's record does not name its source. Model settings are copied.
- **The child** (`Agent.forkSession`) gets a new `lacp-` id and a record
  `{ sessionId, conversationId, parentSessionId }`. The record is the only link between the two: `parentSessionId`
  is the id the client named, a `lacp-` id or a conversation id. It needs its own id because keyed prompt ids
  derive from the session id (`PromptKeys.ts`) and Letta does not copy its record of the source's
  `client_message_id`s: the same key is a new prompt in the child.
- **Live on the response.** The child's runtime is started before `session/fork` is answered, and the response
  carries `configOptions` and `availableCommands` and no history. T3 Code prompts the child straight away and
  never resumes it; Zed resumes it with `replayFrom`, which replays the copied rows like any history
  (`loadSession` finds the open child). Both paths are tested.
- **The request** is read leniently (`V2.ForkSessionRequest`): `sessionId` and `cwd` are required, as in both
  shapes. T3 Code's alpha.3 request adds `mcpServers` and `additionalDirectories`; beta.7 adds `cursorId`,
  `systemPrompt` and `configOptions`. Omitted and `null` are the same. `systemPrompt` and `configOptions` are
  for capabilities lacp does not advertise and are not read. `additionalDirectories` are the child's roots (see
  "Additional directories").
- **Cut points are refused.** lacp announces no `cursor_update`, so no `cursorId` can be valid: any non-null
  `cursorId` is `-32602`, and nothing is forked. The same goes for the fields another draft might put a cut
  point in (`cursor`, `messageId`, `position`), so a request for an earlier point is never served as a head
  fork. Letta can cut at one of its own row ids (`message_id`), but only while the row is still in context;
  mapping cursors onto row ids is not built.
- **The source** need not be open. A closed one is forked from what Letta stored, under its `lacp-` id or its
  conversation's id, after a `conversation_retrieve` that confirms it exists. `-32002`, with nothing sent to
  Letta that copies anything, for: a conversation Letta does not have, a session `session/delete` forgot (under
  every id of its conversation), and a `lacp-` id that is not open and has no conversation. That last case
  differs from `session/resume`, which opens such an id as a new empty session: there is nothing to copy.
- **A source that never had a prompt** (open, no conversation yet) forks into another empty session: nothing is
  copied or created in Letta, the child takes the model, effort and mode chosen for the source so far, and each
  gets its own conversation with its first prompt. The child's record holds `parentSessionId` only, until then.
  Unlike other never-prompted sessions it has a file from the start; deleting it removes the file. A fork that
  arrives while the source's first prompt is creating the conversation waits for it (the setup lock) and forks
  that conversation.
- **A busy source is forked without waiting.** The fork takes the source's session lock (so the source is not
  opened, closed or deleted meanwhile) but not its turn lock: a turn may be waiting for the user indefinitely.
  The child is a copy of what Letta has stored at that moment and starts idle. It inherits no pending approval,
  active tool, queued or held prompt, open question or background work: those live in the source's runtime and
  in lacp's `Session`, and neither is copied. The source's turn, its permission request and its held prompts are
  not touched. Run against Letta Code 0.34.98:
  - _During a running turn_, the child holds the turn's prompt and none of its answer (whatever of the answer
    Letta had stored would be there too). The source's answer arrives in the source only.
  - _During a pending approval_, the child holds the `approval_request_message` row with no request behind it.
    A replay before its first prompt shows that call as interrupted (see "Tool calls without a stored result").
    On the child's first prompt Letta itself stores a `tool_return_message` for the call ("The agent
    harness automatically closed this stale pending tool call …", `status: "error"`) and one more
    `user_message` row with an `otid` of its own, which is its `<system-reminder>` about the environment. A
    replay then shows the call as failed with that text, and not the reminder, which the translator drops like
    every reminder row.
- **Permission mode.** The child's runtime starts in the open source's mode unless one is configured
  (`LACP_PERMISSION_MODE`), so a fork is never freer than its source. A closed source has no mode to pass on:
  the child starts as a resumed session does.
- **After a compaction** the child holds what was in context: on the local backend the copied rows begin at the
  summary row (run for #12's research), and Letta's docs say the same of Letta Cloud ("shares the same
  in-context messages"). A replay of the child then begins at that compaction and says so, as for any history
  that begins at one (see "Compactions in a replay"). The source keeps what it had.
- **Partial failure.** Letta's `conversation_fork` is not interruptible in lacp and is followed by opening the
  child; if that fails or the request is cancelled (`$/cancel_request`), `abandonFork` closes what was opened,
  removes the child's record and marks the copied conversation forgotten, exactly as `session/delete` marks one
  (`deletedAt` in `session-<conversationId>.json`). The copy therefore stays in Letta, visible to Letta Code and
  Letta's apps, and lacp neither lists nor opens it: no session is left that a client was not given. lacp
  deletes no conversation, as decided for #13. If the marker cannot be written either, the copy lists under its
  own conversation id and opens like any conversation. A fork whose `conversation_fork` times out in lacp may
  have been made by Letta without lacp learning its id; it then lists the same way. If only the child's record
  cannot be written, the fork succeeds and holds for the process, as for any session (a later lacp lists the
  conversation under its own id).
- **Listing, restart, delete, fork again.** The child lists under its `lacp-` id through its conversation's
  index entry, resumes in a later lacp from its record, and can be forked and deleted like any session.
  Deleting a parent or a child does not affect the other: they are different conversations. Fork children are
  not ACP child sessions (`subagent_update`), so the rule that those cannot be deleted does not apply.
- **Not exposed.** `parentSessionId` is in the record only. Nothing on the wire names a session's parent, and
  `session/list` does not report it.

## Additional directories

ACP v2 `additionalDirectories` (capability `session.additionalDirectories`) are a session's workspace roots
besides its `cwd`, on `session/new`, `session/resume` and `session/fork`. lacp honors them as **workspace
context and nothing else**: it tells the agent and the client's MCP servers that the directories belong to the
workspace, and it reports them in `session/list`. It grants no access, because Letta Code has none to grant per
session and does not need one. v1 is unchanged: its capabilities do not name the field and a v1 request's
`additionalDirectories` is not read.

**What Letta Code has** (0.34.98; the first three read in its source, the rest run on its local backend with
the scripted model):

- No field of `runtime_start`, `input` or `change_device_state` names a second directory. A runtime has one
  `cwd`. `get_cwd_map` and `set_boot_working_directory` are about that one directory.
- Its only list of further directories is `permissions.additionalDirectories` in the settings files:
  `~/.letta/settings.json`, `<cwd>/.letta/settings.json` and `<cwd>/.letta/settings.local.json`. It is read per
  working directory, so it is shared by every session and every Letta client in that directory, and it is the
  user's file.
- `runtime_start` also takes a `workspace_sandbox` (a root and an isolation root). It confines a runtime to one
  root, the opposite of adding one, and lacp does not request it.
- **Letta's tools are not confined to the working directory.** With the session in directory A, the agent read,
  wrote and ran shell commands on files in an unrelated directory B in every mode tried:

  | Mode           | Read tool in B | Write tool in B                | `cat` of a file in B                        | Shell write in B |
  | -------------- | -------------- | ------------------------------ | ------------------------------------------- | ---------------- |
  | `unrestricted` | no question    | no question                    | no question                                 | no question      |
  | `acceptEdits`  | no question    | no question                    | asked                                       | asked            |
  | `standard`     | no question    | asked (as for a file in A too) | asked (in A it is not: a read-only command) | asked            |

- The one thing a directory in `permissions.additionalDirectories` changes: a read-only shell command on a path
  inside it is no longer asked about (`cat` of the file in B ran without a question once B was in the project's
  `settings.local.json`). File reads are never asked about, and writes are asked about inside `cwd` too.
- The approval request for a path outside `cwd` has the same shape as for one inside it. Only the title differs:
  a path inside is shown relative to `cwd`, one outside as given.
- The agent is told its working directory in a `<system-reminder>` that Letta Code puts before the user's
  message as a text part of its own ("Current working directory"). Nothing tells it of any other directory,
  also when the settings name one.

**What lacp does**, given that:

- **It tells the agent** (`Workspace.ts`). The first prompt of a session with roots is sent to Letta as content
  parts: a text part with lacp's `<system-reminder>` (it lists the roots, says relative paths still resolve
  against the working directory, and says that the list grants no permission), then the user's prompt. This is
  how Letta Code adds its own context (`prependReminderPartsToContent` in its listener), and every reader drops
  such parts again: lacp's replay (`Translator.stripInjected`) shows what the user sent only, and the client's echo
  (`user_message`) is built from the ACP prompt, not from what Letta was sent. The user's own text is never
  rewritten. A slash command carries no reminder: it is not a message.
- **Once per change.** A session keeps what its conversation was last told (`Session.toldRoots`, in the record
  as `toldDirectories`). A prompt carries the reminder only when the list to tell differs from that, so a
  session without roots sends exactly what it sent before, and a later lacp does not repeat what an earlier one
  said. It is recorded once Letta accepted the prompt. After a compaction that lacp saw finish, the list is told
  again with the next prompt, since the summary may not name it (in the same lacp only).
- **What is told** is read against the disk at that moment (`Workspace.listing`): roots equal to `cwd` or inside
  it are left out, and two roots that are the same directory (a symlink and its target; T3 Code sends each
  folder under its stored path and its real one) are listed once, under the first spelling. A root that does
  not exist is listed and marked: the client named it, and it may be created later. At most 32 are listed and
  the rest counted. A path containing `<` or `>` is counted and not written into the reminder, which it could
  close.
- **A resume states the whole list** (the spec: "the complete resulting additional-root list"; omitted, `null`
  and `[]` are none). If it differs from what the conversation was told, the next prompt says so: a new list
  replaces the old one, and an empty one tells the agent the earlier directories are no longer part of the
  workspace. A v1 resume has no roots, so a conversation a v2 client gave roots is told the same.
- **The client's MCP servers** get the roots from `roots/list`, after the working directory. MCP roots are fixed
  when a server connects, so an open session resumed with other roots is closed and reopened on its
  conversation (`Agent.loadSession`), as for another `cwd` or other MCP servers: the runtime is not reused. With
  the same roots it is.
- **Validation** (`Workspace.fromWire`, in `AcpServer.ts` before anything is opened). Each path must be absolute;
  a relative or empty one, or one with a control character, is `-32602` with the path in `data`, and no session
  is created, resumed or forked. Paths are normalized by their text (`..`, repeated and trailing separators) and
  duplicates dropped, in the client's order. Nothing is read from disk at that point, so a root need not exist.
- **The record** holds `additionalDirectories` (the roots the session was last opened with, as normalized) and
  `toldDirectories`. Nothing opens from the first: it is what `session/list` reports for a session that is not
  open (`SessionInfo.additionalDirectories`, v2 only; an open session reports the roots it has). A session
  without roots gets neither field, and a session that never had a prompt still has no file.
- **A fork** has the roots of its request, not its source's. The copied conversation holds what the source was
  told, so the child starts from the source's `toldDirectories` and is told only where its own list differs.
- **Sessions are separate**: roots live in the session and its record. Two sessions in one directory with
  different roots each tell their own conversation their own list.

**What it does not do**, on purpose:

- **No access is granted or widened.** lacp answers no approval on its own, sends Letta no mode or rule because
  of a root, and never writes `permissions.additionalDirectories`: that file is the user's, applies to every
  session in the directory and outlives the session, so it cannot hold one session's roots. In `standard` and
  `acceptEdits` mode the user is therefore still asked about a read-only shell command in an additional
  directory, where Letta would not ask inside `cwd`. That is the whole difference between a root and `cwd` in
  Letta.
- **No confinement either.** Without roots, and with them, the agent can reach any path the permission mode
  lets it. `additionalDirectories` is not a sandbox in lacp, and removing a root removes it from what the agent
  is told, not from what its tools can reach.
- **Telling is advice.** The reminder is context for the model. Nothing forces a model to use or to respect it.

**Clients** (read in their source, see `docs/decisions/0002-evidence/`): Zed sends only the first work
directory of a project until the capability is advertised, and all of them after. T3 Code sends a thread's
folders outside its `cwd` (a project's tracked folders, `t3 project add --track`), each under two spellings,
once the capability is advertised, and never for the sessions of its provider checks. T3 Code also lists the
folders itself, in a `<workspace_folders>` block it adds to the prompt, so with T3 Code the agent is told twice.
Run with T3 Code in `npm run smoke:t3` (step 11).

## History replay

`session/load`, and `session/resume` with `replayFrom`, emit the conversation's stored messages before they answer
(`replay` in `agent/Agent.ts`), and then the end of the replay. `letta/History.ts` reads them newest first in pages of `PAGE_SIZE` (100). A replay
emits at most `REPLAY_PAGE_CAP` (10) pages, so the latest 1,000 messages, oldest first, through a translator of its
own. It reads one row past the cap, only to tell a history that ends at the cap from one that goes on.
`loadSession` returns the outcome as the setup's `history`: `complete` is true when the client was sent the
conversation from its start, false when older messages were left out or Letta did not return one (see "A history
Letta cannot return whole" below), and there is none when no replay was asked for. A session without a
conversation replays as complete.

The core emits these kinds of event for a replay. `ProjectV2` puts them on the wire. `ProjectV1` keeps the
chunks and tool calls and drops the rest, so a v1 `session/load` of a history without summary rows is the chunks
and nothing else.

- The translator's history events: message and thought chunks, tool calls, and a `Compaction` for each stored
  summary row (see "Compactions in a replay" below).
- `MessageReset`, before the first chunk of each message or thought of the replay. On v2 it is that entity's own
  update with the same id and `content: []` (`user_message`, `agent_message`, `agent_thought`), which ACP v2
  requires when a replay rebuilds an entity from chunks. A client that already holds the message, because the
  session was open on the connection, ends with it once. It is keyed by kind and id: a thought and the answer it
  led to can share Letta's id, and a message that spans several rows is emptied once.
- `ReplayComplete`, once, after the last history event, also when there was none. On v2 it is `replay_complete`.
  When the replay stopped at the cap it carries the gap, which v2 sends as a warning `notice` right after the
  marker ("Older messages are not shown"), or as a finished tool call to T3 Code (the `noticesAsToolCalls`
  quirk). The marker does not claim that all history was kept; the notice is how a known gap is reported.
  A history that begins at a compaction is the other known gap (below).
- `ReplayBeginsSummarized`, before the first row of a history that begins at a compaction. Only v1 puts it on
  the wire.
- `ReplayLeavesOut`, at each place where Letta returned no row for a message. Only v1 puts it on the wire, as a
  warning `notice` for a client that presents notices. v2 is told by the gap of `ReplayComplete`.

A row the translator does not know, or cannot decode, is dropped and logged at debug once per `message_type` per
session, with its top-level key names and no value: `Dropped a Letta history row of the unrecognized message_type
"…" (keys: …)`. It is the same log as for a live frame (`noteUnrecognized` in `Frames.ts`). A known row that
replays as nothing (an empty answer, a stored `event_message`) is not logged.

A prompt is replayed once per `otid`. When Letta Code's server is killed during a turn, Letta Code (0.34.98, local
backend, run) runs the prompt again at the next `runtime_start` and stores it again: a second user row with an id of
its own and the first row's `otid`. The translator of a replay drops a user row whose `otid` an earlier user row of
that replay had (`Translator.history`), so the prompt stays where it was first stored. What the first run left (text,
a tool call and its result) follows it, then what the second run left, in stored order: a tool the first run ran is
shown, and the same tool run again by the second run is shown after it. Two prompts with the same text have two
`otid`s and are both replayed. A user row without an `otid` is always replayed. The rule holds for the whole replay,
across pages. When the first row is older than the replay reaches, or Letta cannot return it, the second row is the
one shown.

Letta also echoes the prompt it runs again, as a `user_message` delta with the prompt's `otid` and outside any turn
of the client. The replay keeps the ids of the prompts it sent (`Session.replayedPrompts`), and `Frames.onDelta`
does not send such an echo after them. The turn itself is reported as before: `running`, its output, `idle` on v2,
and its output outside any prompt on v1. A session opened without a replay knows no replayed prompt, so the echo of a
re-run is still sent there, under the prompt's id.

Whole-message upserts instead of an emptying update plus chunks were considered and not used. A history row is
not a whole message: one message id can span several rows with tool calls between them, so an upsert per row
would erase the rows before it, and one upsert per id means regrouping the whole history before sending any of
it. Chunks are also what v1 replays, so both versions share one translation of history.

A v2 `session/resume` with `replayFrom` therefore sends, in this order:

1. the history, each message emptied and then its chunks, and each stored compaction as one `compaction_update`
   at its place (nothing for an empty history);
2. `replay_complete`, and after it the notice of a known gap: a history cut at the cap, or one that begins at a
   compaction;
3. what is not history: the `session_info_update` of a session being opened, then any live events held meanwhile;
4. the `state_update` snapshot (`AcpServer.ts`);
5. the response. The session's commands follow it.

Without `replayFrom` there is no history and no marker, only steps 3 to 5. A replay that fails or is cancelled
sends no marker, no snapshot and an error response.

A session's live events never mix with its history. Each session has a gate to the client (`Session.live`, a
semaphore of one permit) that `Agent` puts in front of `AcpClient` for the core and the frame handlers: an event
is sent holding the gate, and a permission request is sent once the gate is free. A replay holds the gate from
before its first request to Letta until its marker (and the notice of a cut history) is out. The session's fibers that send meanwhile (the
frame fiber, a turn-ending fiber, a slash command) wait at the gate in the order they asked and go on when the
replay is over, so held events follow the history in order, and a turn cannot be answered before its own events.
A waiting frame fiber leaves later frames in its subscription. The gate opens however the replay ends: after a
failed or cancelled replay the request fails as before, the session and its turn are untouched, and the held
events go out.

- A session being opened has no frame fiber until `attach`, after the replay; its runtime's frames wait in the
  subscription taken before `runtime_start`.
- A session that is already open, perhaps mid-turn, is the case the gate is for.
- A permission request that Letta raises during a replay is sent to the client after the history, with the
  events around it. One the client already has stays open; its answer goes to Letta at once, and the state
  change that follows waits.
- The v2 `session/resume` state snapshot reads the state through the gate (`Agent.foreground`), so it comes after
  the held events and matches what the client was told.
- Anything that must sit between the history and the live events has to be emitted inside `replay`, while the
  gate is held. The marker is: between the resume request's first update and `replay_complete`, every update is
  replayed history.

### Tool calls without a stored result

A tool call is stored as an `approval_request_message` or `tool_call_message` row, and its result as a
`tool_return_message` row with the same `tool_call_id`. A result with `status: "success"` replays as `completed`
and one with `status: "error"` as `failed`, with Letta's text. Letta Code 0.34.98 stores an error for a denied
call ("The user rejected this tool call."), for a turn cancelled at an approval ("Interrupted by user") and for
an approval open when lacp shuts down in order ("The user cancelled the request."). All run.

A call with no result row was cut off: lacp or the editor was killed while it waited for an approval or while an
editor MCP tool ran, or the conversation was forked at an approval. Both kill cases leave the same rows, which
end at the request, so the rows cannot say whether the tool ran. An editor's tool may have. The replay therefore does not report it as `completed`. At its end (`Translator.finishReplay`), before
`ReplayComplete`, each such call is closed:

- **Status.** `cancelled` in the core. ACP v2 has that status and sends it. ACP v1 has `pending`, `in_progress`,
  `completed` and `failed` only, so `ProjectV1` sends `failed`, as it does for a call cancelled live.
- **Words.** The call's content keeps what it showed (a diff, for an edit) and gains one line of text,
  `NO_STORED_RESULT`: "Interrupted. Letta's history holds no result for this tool call, so it is not known
  whether it ran." No `rawOutput` is sent. On v1 that line is what tells this `failed` from a tool's own failure.
- **A call the running turn still has is left alone.** When an open session is replayed during its turn
  (`loadSession` on a session lacp holds), the session's own translator knows the calls of that turn. A call it
  holds without a result (`Translator.isOpen`: a pending approval, a tool that is running, work Letta started on
  its own) stays as the row gave it, `pending`, and the turn's live events end it as they always did.
- **A session being opened knows of no turn.** `openSession` replays before `attach`, so a new lacp closes every
  call without a result. If a live App Server then offers the approval again (`recover_approvals`) or sends the
  result, that live update reopens or ends the call. The status can then go from `cancelled` to `pending` or
  `completed`.
- **The session state is unchanged.** The replay still ends `idle` after a turn that was cut off, which is true:
  nothing is running and a prompt can be sent. Nothing but the closed call says that a turn was cut off (see
  `docs/decisions/0003-durable-recovery.md`).

### Images in a replayed prompt

A stored prompt is replayed as one `user_message_chunk` for each run of text and each image, in the prompt's
order, all under the prompt's id (its `otid`, the id the live prompt had). So a prompt that was an image alone
is replayed, and a client that applies the chunks holds the blocks its live echo (`user_message`) had: the same
image blocks in the same places. `userBlocks` in `letta/Translator.ts` builds them, for a history row and for a
user message Letta reports live.

- **Text.** Adjacent text parts are one block, without what Letta Code and lacp injected (`stripInjected`). A
  run that was only reminders gives nothing, also next to an image: the first prompt of a session is stored as
  Letta's reminder parts, lacp's additional-directories reminder, then the prompt.
- **An image whose data is in the row** is sent as an `image` block. Letta Code 0.34.98 stores
  `{ type: "image", source: { type: "base64", media_type, data } }` on its local backend (run). It stores what
  it was sent when the image is within 2000 by 2000 pixels and 5 MiB of base64, and a smaller copy otherwise
  (a JPEG or PNG), so a replayed image can differ from the echoed one in bytes and media type.
- **Other sources** are Letta's API types, read in `@letta-ai/letta-client` 1.12.1 and not seen in a run. Letta
  Code passes a Cloud history page through as the server returned it. A `letta` source (a `file_id`) that
  carries `data` is sent as the image, with the media type its data begins as when it names none. A `url`
  source is the image when it is a `data:` URL and a `resource_link` to the URL when it is a web URL.
- **No data: a line of text.** A `letta` source without data, and any source lacp cannot read, is replayed as
  the text block "[An image was attached here. Letta's history does not hold its data.]" in the image's place.
  An image part never replays as nothing.
- **Size: no limit of lacp's own.** Letta Code 0.34.98 sends no frame over 4 MiB (`WIRE_LIMITS.SCOPE_BYTES`,
  read, and run in `test/e2e.test.ts`), so a history page is under 4 MiB and a replay's 1,000 rows under 40 MiB.
  Measured over stdio on the local backend: a page of 3.9 MB with three images replays in 1.5 s, most of it
  starting the App Server. A history with more than that in 100 rows is read in smaller pages, and an image
  whose row is over 4 MiB alone is left out of the replay with its message (next section).
- **Clients (read, not run but for T3 Code's smoke test).** T3 Code keeps a replayed image as the text
  `[ACP image (image/png)]` in the thread snapshot it takes of a replay and drops the data. Zed shows it as an
  "Image" mention that holds the data. Neither has a limit on a line from the agent.

### A history Letta cannot return whole

Letta Code 0.34.98 sends no frame over 4 MiB. An answer that would be larger is dropped where it is sent
(`safeSocketSend` in its source): no frame comes in its place, nothing is written to its output, and the request is
never answered. The limit is on the encoded frame and holds for every answer but a base64 `read_file`. A stored
image is kept at up to 5 MiB of base64 in its row, so one row can be over the limit alone (run: a 5.1 MB image's
row is not returned at any `limit`). `conversation_messages_list` has no option that makes a row smaller:
`include_return_message_types` filters whole rows, and nothing leaves media out.

- **Telling a dropped answer (`letta/Dropped.ts`).** Right after a request whose answer may be too large, lacp
  sends `app_server_info`. Once that is answered, the first answer is given a grace and then taken as dropped:
  2 seconds on the local backend, 10 on any other. On the local backend the App Server computes an answer before
  it reads the next request (read), and a 3.9 MB page arrived before the second answer in 36 of 36 runs, 13 to
  28 ms after the request, so the grace only covers Letta Code's own send queue. Another backend asks a remote
  server and can answer `app_server_info` meanwhile, so the grace is the whole wait there; it is a guess, not
  measured. A plain short timeout was not used: a slow first read of a long transcript would look dropped. When
  `app_server_info` is not answered either, the request ends at its own 60 seconds, as before.
- **A wrong guess costs a retry, not a wrong replay.** A page taken as dropped is asked for again with fewer
  rows. The answer to a request that was given up is not delivered to anyone: its `request_id` is forgotten, and
  `AppServer.ts` drops a late `*_response` with one of lacp's ids instead of publishing it as a frame.
- **Smaller pages (`letta/History.ts`).** 100 rows, then 10, then 1. After a dropped page of 100, the next 100
  places are read 10 at a time before 100 is tried again, and likewise 10 places one at a time, so one row that
  is too large costs three dropped answers (about 6 seconds on the local backend) however many rows are near it.
- **Past a row that is not returned alone.** `before` needs an id, and the row's was never returned. The
  conversation's record (`conversation_retrieve`) lists the ids of its messages in order
  (`in_context_message_ids`, run on the local backend), so the id listed before the oldest row read is the
  missing row's, and `before: <that id>` reads on. A message stored as several rows has rows whose ids begin
  with its id (`ui-msg-6:tool:<call>:request`), so its own id is tried first. Letta's local backend ignores a
  cursor that is no row's id and answers from the newest row; such an answer is recognized by a row already
  read and never replayed twice. Ten ids are tried for one place. If none works (the ids are not listed, as for
  rows older than the agent's context on a backend that keeps them, or more than ten messages in a row are too
  large), the read ends there: the replay begins after the missing message and says so.
- **What the client is sent.** The rows that were read, in order, each message emptied first as usual. On v2 the
  gap follows `replay_complete`: a warning `notice` "Some messages are not shown" with how many messages Letta did
  not return, that the ones before them could not be read either when that is so, and the cap's sentence when
  the history was also cut there. On v1 a client that presents notices gets a warning `notice` at each place
  ("A message could not be loaded", "3 messages could not be loaded", "Older messages could not be loaded"); one
  that does not gets the rows and nothing else. The request succeeds and the session runs.
- **The same limit elsewhere.** Every answer goes through the same send. `session/list` asks for 50
  conversations, then 5, then 1 when a page is dropped (a record lists its message ids, so 50 long conversations
  can be over 4 MiB), and fails with a message that says so when one record alone is too large. `list_models`,
  `agent_retrieve`, `conversation_retrieve` and `runtime_start` have no smaller form: an answer over 4 MiB there
  still ends as "Letta did not respond in time". None was made that large in a run.
- **Seen on the way, Letta Code's own (run).** After its App Server is started again and a turn runs, the local
  backend's history and `in_context_message_ids` begin after a stored image of 3.9 MB or more: the rows before
  it are no longer returned. This happens without lacp reading the history, and not with a small image.

### Compactions in a replay

Letta stores a `summary_message` row for every compaction, automatic or `/compact`
(`{ id, date, message_type, summary, compaction_stats }`). The two backends return different histories, both seen
on Letta Code 0.34.98:

| Backend     | What `conversation_messages_list` returns                                                                                                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Local       | Only what is still in the agent's context: the newest summary row, returned as the oldest row, then the kept messages. Earlier messages and earlier summary rows are gone from the read.               |
| Letta Cloud | The whole history, with every summary row at its place in time. Nothing is missing. Stats have `trigger: "post_step_context_check"` and no `summary_source`. Read with `letta messages list`, not run. |

- **Each stored summary row is one `compaction_update`** on v2: `status: "completed"`, the row's `summary` as the
  whole summary, at the row's place among the messages and before `replay_complete`. A null or empty summary
  leaves `summary` out. The row's `compaction_stats` are not decoded: `trigger` is an open string, and the token
  counts never become usage.
- **Not through the live rule.** Live compactions are reported only inside a turn (`Frames.onCompaction`).
  Replayed ones are history: `replay` in `Agent.ts` sends them itself, under the gate, whether a turn is running
  or not. It does not read or change `Session.compaction`, so a live compaction in progress during a replay ends
  afterwards under its own id.
- **`compactionId` is `compaction-<row id>`** (`replayedCompactionId` in `letta/Translator.ts`): `compaction-ui-msg-6`
  on the local backend, `compaction-message-<uuid>` on Cloud. Row ids are unique in a conversation and stable, so
  the same row has the same id in every replay and in a later lacp, and a client that is replayed to twice
  upserts one compaction. A summary row without an id has nothing stable to be known by: it is not replayed, and
  is logged as a row that did not decode.
- **A live compaction and its replay have different ids.** The live id is random (`compaction-<UUIDv4>`), because
  Letta gives the live deltas and the stored row nothing in common: the delta's `id` (`letta-msg-6`) is not the
  row's (`ui-msg-6`), the row has no `run_id`, `seq_id` or `otid`, and the two `date`s differ. Only
  `compaction_stats` match, and they identify nothing. A client that saw a compaction live and is then replayed
  to, in the same session, holds two compactions for it. T3 Code resends its app context once per completed id,
  so it does so once more after such a resume.
- **No emptying update.** The rule that a replayed entity is emptied before its chunks is for entities rebuilt
  from chunks (`compaction_summary_chunk` for this one). lacp sends none: the update carries `summary`, which the
  schema defines as the complete replacement.
- **A history that begins at a compaction** is told apart by its rows, not by the backend: the replay reached the
  start of what Letta returned (it was not cut at the cap) and the first row is a summary row. Then, and only
  then, the client is told that earlier messages were summarized and are not shown: on v2 by the replayed
  compaction, which is the replay's first update, and by an `info` notice after `replay_complete` ("Earlier
  messages are not shown"; a finished tool call to T3 Code). The update alone does not say it: a Cloud history
  has the same update with the earlier messages in front of it. Nothing is claimed for a history with its
  summaries inline.
- **v1** has no compaction update. A history that begins at a compaction gets one `notice` with the same text,
  before the kept messages, if the client advertised `session.notices`; any other v1 client gets the kept
  messages only, because v1 has nothing else to say it with that is not a made-up message. Summary rows inside a
  history give a v1 client nothing, as a live compaction does.
- **T3 Code** takes a replayed compaction as history: run in `npm run smoke:t3`, it resumed, started no run of
  its own and showed nothing new for it (no second "Context compacted", no notice row).
- **With the cap.** A replay is the latest 1,000 rows, summary rows included, so a long Cloud history replays
  the compactions among those rows and then the warning that older messages are not shown. If the cut happens
  to fall on a summary row, only that warning is sent: the history did not begin there.

## Flow of a prompt

1. The client sends `session/prompt`. `AcpServer` decodes it with the negotiated version's schema and calls
   `Agent.prompt`.
   - A prompt with an `audio` block ends here with `-32602` (`Prompt.supported`): Letta Code has no audio
     input and would drop the block silently, so the `audio` prompt capability is not advertised. Nothing is
     held or sent, and the error names the content type only.
   - An `image` block is always sent on. Letta Code's local backend replaces it with a note to the model when
     the model takes no images, and reports no model's input types, so lacp has nothing to refuse on (#35 in
     `docs/decisions/0002-acp-v2-preview-assessment.md`).
2. `Agent` takes the session's turn lock (one turn at a time), creates the session's conversation if it has none
   yet (see above) or makes sure it is attached to the current App Server generation, and sends an `input`
   command. Once Letta acknowledges it (`input_accepted`), the prompt
   is _inserted_: a `UserMessage` event and `State(running)` are emitted and a `PromptHandle` is returned.
   - v2 answers `session/prompt` right away with `{ messageId }`.
   - v1 awaits `handle.completion` and answers with the stop reason.
3. The session's frame fiber (`agent/Frames.ts`) decodes App Server frames for its conversation (`RuntimeFrame`)
   and routes them by type (`Match`):
   - `stream_delta` → `Translator` → events (message/thought chunks, tool-call upserts, terminals, plans, usage),
     the steps of a compaction (see "Compactions" below), and the questions Letta's model asks the user (see
     "Questions" below);
   - `control_request` → a permission request to the client, answered back as an `approval_response`. Each one is
     kept under its `request_id`; interrupting one (`Frames.interruptApproval`) cancels the client's request and
     answers Letta with a denial. No ACP method reaches these interrupts yet;
   - `turn_finished` → remaining tool calls and a compaction still in progress are closed, `State(idle, stopReason)`
     is emitted and the turn resolves.
     If the turn started background subagents that are still running (`update_subagent_state`, not silent) or a
     `task_notification` is queued (`update_queue`), the result is held instead: the subagent's report comes in a
     follow-up turn Letta runs on its own, which streams into the still-open turn, and that turn's end resolves it
     (or the held result stands if no follow-up starts within a grace period). A subagent counts as done when its
     state says so or when its report arrives (the `subagent_id=` in the `<task-notification>`): once the turn
     that started it has ended, Letta Code does not send the subagent's final state. A turn Letta ends as
     cancelled is never held, and cancelling a held turn ends it at once. This is for clients that do not show
     turns the agent starts on its own, such as T3 Code.
4. `AcpClient` projects each event onto the negotiated version (`ProjectV1` / `ProjectV2`) and sends
   `session/update` notifications in order, always before the v1 prompt response. Notices (retries, Letta errors,
   unavailable MCP servers) go out as `notice` where the client presents them: v1 clients that advertise
   `session.notices`, and v2 clients other than T3 Code. T3 Code's ACP draft predates notices and shows one as an
   empty "Unsupported ACP update" row, so it gets each as a finished tool call (failed for errors) with the
   notice's text (the `noticesAsToolCalls` quirk).

Cancellation sends `abort_message` and ends the turn as soon as Letta acknowledges the abort: Letta reports the end
of an aborted turn only once the model request settles, which takes as long as the model stays silent. If Letta
has nothing to abort and never reports the end of the turn, the turn is ended locally after 15 seconds. Either way
the turn's late output and end are dropped. A queued input (Letta still finishing earlier work) only counts as
started once Letta dequeues or echoes it, so a `turn_finished` for the earlier work cannot end the new turn.

A turn stays Submitted until Letta accepts its `input` and lacp publishes the prompt echo and running state.
Replay can hold those updates after acknowledgement. Each buffered finish records whether a matching start
had arrived **before that finish**. For a queued input, only a finish after that start belongs to the prompt.
An immediately started input needs no separate start signal. The other phases in `src/agent/Turn.ts` are
Queued, Running and Held (waiting for background work).

### Compactions

Letta compacts a conversation's context when it nears the model's window, and on `/compact`. Every mode summarizes
older messages; the default one (`sliding_window`) keeps the recent ones as they are. A v2 client is told with
`compaction_update`, an upsert by `compactionId`. A v1 client is told nothing, because ACP v1 has no such update:
its turn reads as it did before, and `/compact` still answers with the command's text.

`letta/Translator.ts` names what Letta said (`CompactionStep`) and keeps no state for it. The session decides
what is reported (`onCompaction` in `agent/Frames.ts`) and holds the one compaction that is in progress
(`Session.compaction`).

| Letta sends                                                         | Step                              | The client gets                                                                                        |
| ------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `event_message` with `event_type: "compaction"`                     | `Started`                         | `in_progress`, under a new id. Nothing if one is already in progress.                                  |
| `summary_message`                                                   | `Summarized`                      | `completed` with the whole summary, under the id in progress, or under a new id if none was announced. |
| `/compact` through lacp: the `execute_command` call, and its answer | none (`runCommand` in `Agent.ts`) | `in_progress` when the command is sent, then `completed`, or `failed` with Letta's error as `error`.   |
| `slash_command_start` / `slash_command_end` for `compact`           | `CommandStarted`, `CommandEnded`  | Nothing for lacp's own command, which the row above reports. Otherwise `in_progress` and the end.      |
| the end of the turn, with one still in progress                     | none (`completeTurn`)             | `cancelled` if the turn was cancelled, else `failed`, before the turn's `idle`.                        |

- **Two updates for an automatic compaction, always.** On the local backend the event and the summary arrive
  within a millisecond or two, after the summary exists, so `in_progress` is followed at once by `completed`.
  On Letta Cloud the event may come before the summarizing. One rule covers both, with no timer and no update
  held back, and the spec's upsert makes the pair equal to a single `completed`.
- **Every update carries `status`.** The schema makes it a patch field, but T3 Code's decoder (alpha.3) requires
  it. `summary` and `error` are left out when there is nothing to say.
- **The summary is sent whole**, in the `completed` update, never as `compaction_summary_chunk`: Letta sends it in
  one piece. It summarizes messages of the session the client was shown.
- **`/compact` keeps its text answer** as the agent's message ("Compaction completed. …", which ends with the
  summary). It is Letta's wording, not a protocol field, so lacp does not cut a summary out of it, and sending it
  twice would repeat it. The update for a manual compaction therefore has no `summary`.
- **Ids** are `compaction-<UUIDv4>`, made by lacp when it first reports a compaction. Letta gives a compaction no
  id: the ids of its two deltas are not stored and differ in a replay. A random id is unique in the session and
  also across lacp processes and resumes, which matters because clients keep compactions per thread (T3 Code
  resends its app context once per completed id).
- **Only inside a turn.** A step is reported when the session is between a turn's `running` and its `idle`. In the
  turn of a prompt Letta has not acknowledged yet, `running` is sent first, as for any other output. With no turn,
  the step is dropped and logged at debug (`Dropped a Letta compaction report (…): no turn is running`): a client
  may take an update that arrives while it is idle for new work, and T3 Code starts a run of its own for one. This
  drops a compaction another controller ran, the late frames of a turn that already ended, and one in Letta's own
  background work before that work has shown any output. A compaction in a subagent's stream is never the
  session's. This rule is for live compactions. The stored ones of a replayed history are sent as history, at any
  time (see "Compactions in a replay" under "History replay").
- **What is opened is closed.** `completeTurn` gives a compaction still in progress its final status before the
  `idle`, whichever fiber ends the turn (Letta, a cancel, a dropped connection, a closed session). A turn that
  Letta ended but that stays open for background work closes it when Letta's turn ends. A summarizer that fails
  sends no compaction frame at all, so lacp reports no failed compaction for it.
- **`compaction_stats` is not decoded.** Its token counts are estimates of the messages alone and are not the
  context usage lacp reports from `usage_statistics`, so they never become a `usage_update`.
- **No usage after a `/compact`.** `usage_statistics` comes with a model call, and the command makes none that
  reports one, so the client's meter keeps the earlier value until the next turn. Letta sends no other count
  and has no request for one (see the #33 entry in `docs/decisions/0002-acp-v2-preview-assessment.md`). An
  automatic compaction runs before a model request, whose usage follows it in the same turn.

### Questions

Letta Code's model can ask the user a question with the `AskUserQuestion` tool: one to four questions, each with
a short header, two to four options (a label and a description) and, optionally, several choices allowed. lacp
puts them to an ACP v2 client that advertises `elicitation.form` as one `elicitation/create` form, and gives
Letta the answer. Seen on Letta Code 0.34.98; the frames are in `test/fixtures/question-frames.json`.

**What Letta does** (`src/letta/Questions.ts`):

- **The tool is opt-in per prompt.** Letta offers it only when the `input` carries
  `client_toolset: { include: ["AskUserQuestion"] }` and not `exclude_interactive_tools: true`. lacp sends that
  for a client that presents forms, and `exclude_interactive_tools: true` alone for every other client (all v1
  clients, v2 without `elicitation.form`), as before: for those the tool does not exist.
- **It does not wait, and it asks for no approval.** There is no `control_request`. Letta runs the tool at once
  and it returns a _receipt_: `{ type: "ask_user_question", version: 2, toolCallId, questions, message }`. The
  model's turn goes on, and usually ends.
- **The answer is a user message**, an ordinary `input`, whose text is a `<task-notification>` that holds
  `{ type: "ask_user_question_response", version: 2, toolCallId, questions, status: "answered", answers }`, with
  one non-empty string per question keyed by the question's text, or `status: "dismissed"` and no answers. Letta
  runs a turn for it, after the current one if that is still running. There is nothing in Letta to withdraw: a
  question nobody answers stays unanswered, and the model was told that may happen.

**The form** (`ProjectV2.elicitationParams`), kept inside what T3 Code's form parser takes: session scope
(`sessionId` and the tool call's `toolCallId`, no `requestId`), `mode: "form"`, `message` (the question, or "The
agent has N questions for you." for several), and two properties per question, `qN` and `qN_other`. Nothing is
`required`, and there is no `pattern`.

| Letta's question                | `qN`                                                                         | `qN_other`                              |
| ------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------- |
| one choice                      | `type: "string"`, `oneOf` of `{ const, title, description }`                 | `type: "string"`: the user's own answer |
| several choices (`multiSelect`) | `type: "array"`, `items.anyOf` of the same, `maxItems` the number of options | `type: "string"`: anything to add       |

- The header is the property's `title`, the question its `description`, and each option's label is both `const`
  and `title` (Letta has no other name for an option), with its description. Labels are de-duplicated.
- Letta's own clients always let the user type instead of choosing; the text property is that. T3 Code folds a
  text property named `<id>_other` into the choice `<id>` as its "own answer" box.

**The answer** (`ProjectV2.questionOutcome`, `Questions.answersOf`):

| The client answers                                                                  | Letta is told                                 |
| ----------------------------------------------------------------------------------- | --------------------------------------------- |
| `accept` with at least one question answered                                        | `answered`, one message                       |
| `accept` with nothing chosen or typed                                               | `dismissed`, one message                      |
| `decline`, `cancel`, an action lacp does not know, or a JSON-RPC error              | `dismissed`, one message                      |
| `accept` with content the form does not allow (not an object, a value not offered…) | `dismissed`, one message; a warning is logged |

- One choice: the typed text if there is any, else the chosen label. Several: the chosen labels and then the
  typed text, joined with `", "` (how Letta Code's own clients send several). A question left out while another
  was answered is sent as "No answer given.", because Letta rejects a reply that omits a question.
- **A declined form is not asked a second way.** There was no older presentation to fall back to: before this,
  the tool was not offered at all. A permission request cannot carry an answer, and T3 Code declines a form it
  cannot render without showing it, so a second prompt could appear for something the user never saw. Letta's
  model reads "dismissed" and decides what to do, usually asking in plain text.
- **Never a form for a secret.** A question whose wording asks the user to enter a credential
  (`Questions.asksForSecret`, a guess from the text) is not shown; Letta is told `dismissed`.

**The turn.** The question's form is an operation of the session (`session.questions` in `Operations.ts`, keyed
by tool call id), like an approval.

- If the client answers while Letta's turn is still running, the answer is queued by Letta, and the turn Letta
  runs for it streams into the same client turn. The session stays `running` throughout.
- If Letta's turn ends first, the client's turn is _held_ (the `Held` phase, as for background work) and the
  session becomes `requires_action`: nothing can go on before the user answers. Once Letta has taken the answer
  the session is `running` again, and the end of the answer's turn is the `idle` the client gets. A v1 prompt
  would stay unanswered for as long, but v1 clients are never asked.
- Each call of the tool is its own form. With two open, the session is `requires_action` whenever Letta has no
  turn running and a form is still open.
- A form and a permission request can be open together; each is answered on its own.
- If Letta does not take the answer message, the held turn ends with the result Letta's own turn had.

**Withdrawing a form.** A pending `elicitation/create` is cancelled (the peer sends `$/cancel_request`) on
`session/cancel`, when the turn ends (a failed or cancelled Letta turn, a dropped connection), and on
`session/close` and `session/delete`. In those cases **Letta is told nothing about the questions**: a dismissal
is a user message and Letta would run a new turn for it, right after the user stopped the work or closed the
session. A cancel while the session waits for the answer ends the turn as `cancelled` at once. A question in a
replayed history opens no form, and one left unanswered when a session closed is not asked again on resume.

### Output outside a turn

Letta also sends frames while no prompt of the client is running: its own follow-up turn after background work,
a prompt or a command another controller sent to the conversation, the late frames of a turn lacp already ended.
The rule: **every `running` or `requires_action` lacp sends is followed by an `idle`**, and nothing opens one
unless something is certain to close it. A v2 client takes its busy state from `state_update` (Zed from nothing
else, T3 Code waits for `idle` before the next prompt), so an unclosed `running` shows the session as working
until the next turn ends.

What closes it is the end of a run. Output that belongs to a run of Letta's opens `running` (`setForeground` in
`Frames.ts`), and that run's `turn_finished` ends it in `completeTurn`, with or without a turn of the client's.
Output of no run opens nothing.

| Letta sends while the session is idle                                                                 | Opens                                | Closed by                      |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------ |
| `assistant_message`, `reasoning_message`, tool calls and returns, another controller's `user_message` | `running`                            | the run's `turn_finished`      |
| `control_request` (an approval)                                                                       | `requires_action`                    | the run's `turn_finished`      |
| a question's receipt, with the run then ending while its form is open                                 | `running`, then `requires_action`    | the answer's turn, or a cancel |
| `slash_command_end` / `command_end` with output                                                       | nothing: dropped, logged at debug    |                                |
| `slash_command_start`, a compaction step (`event_message`, `summary_message`, `/compact`'s lifecycle) | nothing: dropped (see "Compactions") |                                |
| `retry`, `error_message`, `loop_error`                                                                | nothing: a notice, no state          |                                |
| `usage_statistics`                                                                                    | nothing: a `usage_update`, no state  |                                |

- **A command result is dropped while the session is idle** (`droppedCommandResult`: `Dropped the result of
  Letta's /… command: the session is idle`). A command is not a turn: Letta ends it with `slash_command_end` and
  sends no `turn_finished`, so nothing would close a `running` sent for it. Sending the text inside a made-up
  `running` … `idle` pair was not chosen: the command is over when its result arrives, so `running` would be
  false, T3 Code would start a run of its own for it, and the text alone (no prompt, no command) reads as new
  work of the agent. It is a command another controller ran, or the end of a command whose turn was cancelled,
  which the client was already told about. It matches a compaction outside a turn, whose `/compact` result this
  is. Inside a turn, or during work Letta started on its own, the result is shown as before. A prompt Letta has
  not acknowledged yet does not count: until then the session is idle and a command result is not the prompt's.
- **A question in work Letta started on its own** (no turn of the client's) follows the same rule. The run's
  `turn_finished` would close its `running`, but a form is open, so the result is kept (`session.heldWork`) and
  the session shows `requires_action`. The answer puts it back to `running` and the answer's turn ends it with
  `idle`; `session/cancel` or closing the session ends it as `cancelled`. Approvals outside a turn are unchanged:
  an approval's `requires_action` is still closed only by the run's `turn_finished`.
- **v1** has no state. The same result outside a prompt was an agent message the client could attribute to
  nothing, and is dropped by the same rule. Output of a run of Letta's own still reaches a v1 client outside a
  prompt.
- **If the connection drops**, the `turn_finished` is lost: `watch` ends the work with `idle` and
  `stopReason: "error"`, as it ends a turn.
- **A prompt Letta refuses** (or answers as a duplicate) is withdrawn without an `idle` of its own, since it
  never got a `running`. If other work of Letta's streamed and ended while the prompt was on its way, that end
  was kept for the prompt's turn; the withdrawal hands it on, so the work gets its `idle`.

A prompt that arrives during a turn is _held_: it waits for the turn lock and is not sent to Letta until the turn
has ended. Each session counts the cancellations that cover held prompts (`heldCancellations`). A prompt notes the
count when it arrives (before it waits for anything, the session included) and checks it once it has the lock and
again just before its `input` goes to Letta; if the count moved, it fails with `PromptCancelled`, which is JSON-RPC
error `-32800`, and Letta never sees it. A prompt that arrives after the cancel notes the new count, so it waits
for the cancelled turn's `idle` and then runs. The check is never made after the `input` is sent: an inserted
prompt is not answered with an error. Held prompts are answered once the cancelled turn has ended, in the order
they arrived.

- v2 `session/cancel` covers held prompts, as ACP v2 requires. That includes a cancel with no turn running: the
  first prompt of a session holds the lock while Letta creates its conversation, and it and the prompts behind it
  are dropped.
- v1 `session/cancel` ends the running turn only, and so does `$/cancel_request` of a v1 prompt whose turn is
  running. ACP v1 has no rule for held prompts and a v1 client may queue a follow-up this way and expect it to run,
  so a held v1 prompt still runs after the cancelled turn. `$/cancel_request` of the held prompt itself withdraws it.
- `session/close` drops held prompts in both versions: the session is gone, so they cannot run. Before this rule a
  held prompt was sent to Letta as the session closed; a v2 client got a receipt for a turn that never ended and a
  v1 client got no answer.

A prompt Letta queued itself (`disposition: "queued"`) is inserted, not held, and none of this applies to it.

### A prompt interrupted while it is inserted

A prompt can be stopped at any point between its arrival and its receipt: by `$/cancel_request` of its own
request, by `session/cancel`, or by `session/close`. What happens depends on whether Letta can have the prompt.

| the prompt is                                                | `$/cancel_request` of its request        | `session/cancel`                      |
| ------------------------------------------------------------ | ---------------------------------------- | ------------------------------------- |
| waiting for the session (it is opened again, or replayed)    | withdrawn: `-32800`, Letta never sees it | v2: `-32800`, never sent. v1: it runs |
| held behind another turn                                     | withdrawn                                | v2: `-32800`, never sent. v1: it runs |
| waiting for its conversation, or reading the session's roots | withdrawn                                | v2: `-32800`, never sent. v1: it runs |
| on its way to Letta (`input` sent, no receipt yet)           | inserted, then its turn is cancelled     | inserted, then its turn is cancelled  |
| inserted (receipt in hand)                                   | v1: its turn is cancelled                | its turn is cancelled                 |

The fourth row is the one that needs a rule. Letta has been sent the prompt and may already run it, and lacp
cannot take it back, so the prompt is treated as inserted from the moment its `input` is sent:

- **Nothing interrupts the insertion.** `Agent.prompt` is not interruptible from the moment it begins the turn
  until it has the turn's handle: the `input` call, the idempotency record, the "told" directories, the
  `user_message` and `running`. Before that it is interruptible only where the table says "withdrawn". An
  interrupt in between used to leave a turn Letta ran with nobody to end it, and the session stayed `running`.
- **A cancel waits for publication.** A cancel while the turn is `Submitted` is recorded on the turn
  (`cancelRequested`) and applied once lacp has announced the accepted turn. Ending it earlier reported an `idle`
  for a turn that had no `running`, and the receipt then reported `running` with nothing left to end it.
- **Accepted:** the prompt is inserted as usual (`user_message`, `running`, its key recorded), then cancelled as
  any accepted turn is: `abort_message`, and `idle` with `cancelled`. v2 answers the prompt with its receipt
  after a `session/cancel`, since an inserted prompt is not answered with an error. A request that was itself
  cancelled is answered `-32800` on both versions, and `PromptHandle.cancel` then cancels its turn. That cancel
  is of the one request: prompts held behind it are kept, on v2 too.
- **Refused, or a duplicate:** there is no turn. The prompt is answered with Letta's refusal, or as the retry a
  duplicate is, or `-32800` if its request was cancelled. Nothing is reported and nothing is aborted.
- **The turn ended meanwhile** (the session closed and stopped waiting, or the connection dropped): the client has
  its `idle`. A late receipt reports nothing more; Letta is asked to stop the turn it took.

A cancelled request is answered once its handler has finished, so the `-32800` of a prompt that was on its way to
Letta follows the receipt, after the turn's `user_message` and `running`.

### Idempotency keys

A v2 `session/prompt` may carry an `idempotencyKey` (1 to 255 characters; anything else is `-32602`). A client
sends the same key again when it does not know whether its prompt arrived. The key's prompt is inserted once per
session, and every attempt gets the first one's answer. v1 has no key, and a prompt without one is never
deduplicated. `Agent.prompt` takes the key as an option; the rest is in the core.

The message id of a keyed prompt is derived from the key: `uuid5(uuid5(lacp's namespace, sessionId), key)`
(`agent/PromptKeys.ts`, SHA-1 through `effect/crypto`). The session id is part of it, so the same key in another
session is another message. lacp sends the id to Letta as `client_message_id`, Letta stores it as the user
message's `otid`, and a replay shows the message under it. The key itself is not stored, logged, or sent to the
client or to Letta.

A key is looked up in three places, in this order:

1. **The session, in memory** (`Session.submissions`, by key): the answer of the key's first attempt, open while
   that attempt is held or being inserted. A later attempt waits for it and gets the same answer, so no second
   prompt is held. It lasts as long as the session is open on the connection. This is the only place a slash
   command's key is kept: its message exists in the live session only.
2. **The session's record** (`promptIds` in `SessionIds`): the ids of the keyed prompts Letta accepted, written
   right after `input_accepted` and before the receipt. A later lacp on the same home answers a retry from it
   without asking Letta. It keeps the latest 4,096 ids of a session (`RECORDED_PROMPTS`) and lasts as long as the
   record file does.
3. **Letta Code itself**, which keeps the `client_message_id`s it took (one hour, 4,096 per conversation). It
   answers a repeated id with `input_accepted` and `duplicate_owner_live`, inserts nothing and sends no frame.
   lacp gets there when its own record does not have the id: the record could not be written, was removed, or lacp
   stopped between Letta's acceptance and the write. lacp then withdraws the turn it had begun, gives the turn
   lock back, lists the id in the record and answers with the id. No `user_message` and no `state_update` are
   sent, because nothing was inserted. This holds for any duplicate receipt, keyed or not, on v1 too (a v1 prompt
   is answered `end_turn`).

What each attempt after the first gets:

- after the first one's turn ended, or while it runs: the same `messageId`, at once. No turn, no echo.
- while the first one is held: nothing until the first is answered, then the same answer.
- after the first one failed (Letta refused it, `-32800` for a cancel or close while held, a withdrawn request):
  attempts that were already waiting get that same error. The key is then unused, and the next attempt is a new
  first one.
- after the first one's request was cancelled while its `input` was on its way and Letta accepted it: the key is
  used, although that request was answered `-32800`. A retry gets the `messageId` and runs nothing.
- with a different prompt under the same key: the first one's `messageId`. lacp does not compare contents.

A cancelled turn does not free its key: the prompt was inserted, so a retry returns its id and runs nothing.

### Turn diagnostics

Every prompt has one `TurnTrace` (`agent/TurnTrace.ts`), from the moment it arrives (`insert` in `Agent.ts`) to
its end. It records when each step happened (sent to Letta, acknowledged, started, first output), what the turn
waited for and for how long, and what ended it. The README's
["Reading a turn in the log"](../README.md#reading-a-turn-in-the-log) shows the output and lists the waits.

- **Log.** Each step is logged at debug (`logTurn` in `Frames.ts`) with the session, the turn (the id of the
  prompt's user message) and the time since the prompt arrived. The end is one line at info, with the turn's
  summary as annotations (`TurnTrace.annotations`). This is the existing log: stderr and the optional log file.
  The summary leaves out a kind of wait that took less than 10 ms in total (`SHORTEST_WAIT_SHOWN`). Letta Code
  0.34.98 answers every prompt `disposition: "queued"` and starts it a millisecond or two later, so the step is
  logged as `Letta queued the prompt` and `letta_queue` is on the summary only when the prompt did wait there.
  One more debug line reports each App Server call: its command type, its outcome and how long it took.
- **Spans.** `Agent.prompt` covers accepting the prompt and ends when the client has its answer. `Agent.turn`
  starts inside it and ends with the turn, however long that takes, with the summary as attributes and the steps
  as events. Every App Server call runs in a `LettaAppServer.call` span with the command's type and its outcome
  (`observed` in `letta/AppServer.ts`). The turn's span keeps every wait, however short. No exporter is
  installed: Effect's default tracer keeps the spans in memory only, and the tests read them with a tracer of
  their own.

A trace is closed exactly once, by `TurnTrace.end`, on every path: `completeTurn` for a turn that ended, `insert`
for a prompt that failed or was withdrawn before it had one, and the session scope's finalizer for a turn still
open when lacp stops (`abandoned`). Closing ends the span and every wait still open. What a trace keeps is
bounded: a fixed set of steps, one total per kind of wait, the waits open right now, and at most eight run ids.

Diagnostics hold times, counts, ids and tool names. Prompts, tool input and output and file contents are never
logged or put on a span, and a turn's diagnostics hold no path either.

A frame, stream delta or replayed history row that does not decode is dropped, and logged at debug once per type per session
(`noteUnrecognized` in `Frames.ts`): `Dropped a Letta frame of the unrecognized type "…" (keys: …)`. The line names
the type and its top-level keys and no value. It says whether the type is new to lacp or a known type whose payload
did not decode. [Capturing frames](development/capturing-frames.md) turns such frames into test fixtures.

## The Letta connection

`LettaAppServer` owns one connection at a time. The first use resolves the host's `letta` (`LettaExecutable`).
When that is a link to `letta.js`, the script is run with Node or Bun (`LACP_LETTA_RUNTIME`): Letta Code keeps its
login in the system keychain only under Bun and in `~/.letta/settings.json` under Node, so `auto` follows the
login (`letta/Login.ts`), with Node on Windows. It then spawns `letta [--backend …] server --listen
ws://127.0.0.1:0` with the host's environment (minus ambient Letta session variables) and connects over WebSocket
(`effect/socket`). Responses are correlated by `request_id`; the frame router subscribes each session
before runtime startup to capture early replay. Once Letta confirms the conversation id, the router sends the
session only that conversation's frames. Pending sessions filter their startup backlog against the confirmed id. If the process exits or the
socket drops, active turns (and work Letta started on its own) end with an error and the next use starts a new
App Server; sessions see the new
`generation` and re-attach their runtimes.

### Authentication status

ACP v2 only (`auth/status`, `auth/status_update`, capability `auth.status`). lacp holds no credential: the login
is the host's Letta Code's, shared with every other Letta Code session on the machine. `AuthStatus` only reads,
and decides in this order:

1. The backend. lacp's own flag for `local`, `api-key` and `cloud-oauth`. For `host`, and for an App Server lacp
   did not start, what `app_server_info` reports. `local` is `not_required`. Not known yet is `unknown`.
2. What Letta said. A session request it refused for want of a valid credential (the failures answered
   `-32000`) is `unauthenticated`. A network or server failure (`-32603`) says nothing.
3. The credential Letta Code would use: `LETTA_API_KEY` reaching it, else a login in `~/.letta/settings.json`,
   else, when Bun may run Letta Code, one in the system keychain. Found is `authenticated`, which means
   configured and not checked. None for Letta Cloud is `unauthenticated`. None for another server, or one lacp
   cannot see, is `unknown` until a session starts.

`auth/status` sends Letta nothing. An update goes only to a client that has asked for the status, and only when
the status differs from the last one sent. lacp learns of a change at a v2 session request (`new`, `resume`,
`fork`, `list`), at `auth/login`, and when a slow App Server answers. An expired or revoked credential is
therefore reported at the next session request, not when it happens.

A running App Server keeps the login it started with. After a refusal, `auth/login`, or a session request that
finds a different credential on the host, makes lacp start it again (`LettaAppServer.restart`). `auth/logout` is
answered with an error: lacp signs nobody out. The run and read evidence is in
`docs/decisions/0002-evidence/auth-status.md`.

## Models and effort

Sessions offer three config options: model, effort (`thought_level`) and mode, built and applied by the `Settings`
service (`agent/Settings.ts`) on each session's settings record. `letta/Models.ts` builds the model
choices from `list_models`, one per handle and context window, and takes each model's effort levels from
`letta model list` (run once per App Server, through `LettaAppServer.cli`), falling back to the levels of its
presets when that is unavailable.

Letta Code expresses effort in two ways, and `Settings` applies a change accordingly:

- Hosted models have one catalog preset per effort level: `update_model` with the preset's `model_id`.
- Models from the user's own providers, a ChatGPT subscription or the local backend report their levels instead:
  `letta model set --conversation <id> --reasoning <level>`, which uses Letta's own per-provider translation, and
  then `conversation_retrieve` to read the result back.

The current effort is read from the conversation's `model_settings`. A model switch selects the preset for the
current effort, else the medium one (Letta resolves a bare handle to its first preset, often `none`), and then
re-applies the effort if the new model supports it as a setting.

## Client MCP servers

ACP clients may pass MCP servers to `session/new`, `session/load` and `session/resume`. `lacp` itself is the MCP
client: Letta Code has no way to attach a server to one runtime, but it does accept controller-owned _external
tools_.

1. `acp/Mcp.ts` decodes the version-specific entries; SSE servers, servers offered over ACP (`type: "acp"`, not
   advertised: decision 0002, #16) and malformed entries are skipped, each with a warning that names the server and
   the transport and none of its other fields.
2. While the Letta connection is prepared, `Bridge.connectAll` starts up to four servers at a time in the
   configured order. Each gets a child scope so closing the session stops the servers. The MCP client reuses
   the JSON-RPC peer over an MCP transport and answers `ping` and `roots/list` (the session's working directory).
   A server that fails or takes longer than 30 seconds is reported as a warning notice and left out.
3. `runtime_start` carries the tools as `external_tools`, named `mcp__<server>__<tool>` (sanitized, at most 64
   characters) with `auto_background: false` and Letta's maximum timeout. Each name stays reserved for the
   original connection and tool throughout the bridge's lifetime, even after removal. Connection slots distinguish
   servers with identical labels. A conflicting name gets a suffix. If the suffix is also taken, the established
   owner keeps its route. Duplicate definitions of the same tool on one connection are skipped.
4. Letta sends `external_tool_call_request` frames on the runtime's channel; the session runs the call with
   `tools/call` and answers with `external_tool_call_response`. Errors become `is_error` results. Each call is
   kept under its `request_id` (`agent/Operations.ts`): interrupting one (`Frames.interruptMcpCall`) or closing
   the session sends the server `notifications/cancelled` and still answers Letta once, with an error result.
5. Each connection lists tools serially. A single pending signal covers any number of
   `notifications/tools/list_changed` messages received during a listing. A cursor remaining after 50 pages
   means the listing failed. Initial failures leave the server out. A later failure keeps the last complete
   catalog and retries from page one until success or scope closure. The delay starts at one second and doubles
   up to 30 seconds. When the catalog changes, the session sends `runtime_external_tools_update` if Letta Code
   advertises that capability.

Tool calls are presented with the MCP tool's title and its `readOnlyHint`, through the translator's
`externalTool` hook.

## Testing

- `test/helpers/FakeLetta.ts` is an in-memory App Server connection with scripted responses and frames, and
  `test/helpers/AcpClient.ts` a scripted ACP client over in-memory queues. Together they exercise the full server
  (peer, negotiation, adapters, core) deterministically.
- `test/mcp.test.ts` drives the MCP client and bridge against `test/fixtures/mcp-server.mjs` (stdio) and an
  in-test Streamable HTTP server; `test/acp-mcp.test.ts` covers the bridge end to end through the ACP server.
- `test/e2e.test.ts` runs the same stack against a real Letta Code install with its offline deterministic backend
  (opt-in with `LACP_E2E_LETTA`).
- `test/session-fork.test.ts` covers `session/fork` on the fake, which answers `conversation_fork` as Letta Code
  0.34.98 does (a new conversation, copied rows under new ids with the user rows' `otid` kept). The `session/fork`
  cases of `test/e2e.test.ts` run it against a real Letta Code, one of them with the scripted model's
  `SLOW_ANSWER`, so that a fork can be made while a turn runs.
- `test/replay-images.test.ts` covers a replayed prompt's images on the fake, one case for each way Letta can
  hold an image. Its media is made in `test/helpers/Media.ts`: a 1x1 PNG, and `noisePng`, which makes a PNG of
  any size that does not compress. No real media is in the repository.
- `test/questions.test.ts` replays the frames of a real question (`test/fixtures/question-frames.json`, through
  `test/helpers/QuestionFrames.ts`) with a test's own questions filled in; `test/question-frames.test.ts` asserts
  what the capture itself shows.
- `test/turn-diagnostics.test.ts` reads a turn's diagnostics as data (log annotations and spans) through
  `test/helpers/Observed.ts`, which gives each test a logger and a tracer of its own.
