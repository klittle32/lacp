# lacp

An [Agent Client Protocol](https://github.com/agentclientprotocol/agent-client-protocol) (ACP) server for
[Letta Code](https://github.com/letta-ai/letta-code), written in [Effect](https://github.com/Effect-TS/effect) v4.

`lacp` lets any ACP client — Zed, T3 Code, JetBrains IDEs, Neovim and Emacs plugins — talk to your Letta agents.
It does not bundle its own copy of Letta Code: it drives **the Letta Code already installed on your machine**, so
your login, settings, permission rules, skills, hooks, subagents, MCP servers and **mods** all carry over exactly
as they are in your terminal.

- **ACP v1 and v2.** Every connection negotiates the best version both sides support. v1 (stable) works with every
  client; the v2 draft is used with clients that ask for it, such as T3 Code nightly.
- **Your Letta Code, not a copy.** `lacp` finds the host's `letta` (PATH, global npm/bun/pnpm installs, your login
  shell) and runs it as an App Server (`letta server --listen`).
- **One process, many sessions.** A single App Server serves every ACP session; it is started on demand and
  restarted transparently if it dies.
- **Editor-native experience.** Streaming answers and reasoning, tool calls with diffs and file locations, shell
  commands as terminals, permission prompts (including Letta's "always allow" rules), plans, slash commands
  (including mod commands), model, effort and mode switching, session list / load / resume with history replay,
  usage. Deleting a session in the editor hides it there and never deletes the Letta conversation. Forking a
  session (ACP v2) gives a new session on a copy of the conversation, on the same agent.

## Requirements

- Node.js 22.19 or newer
- Optionally [Bun](https://bun.sh), if you run Letta Code with it (see [Node or Bun](#node-or-bun))
- Letta Code 0.30 or newer, installed globally:

  ```sh
  npm install -g @letta-ai/letta-code
  letta setup   # once, to sign in (or use an API key, below)
  ```

## Install

```sh
npm install -g @kylelittle/lacp
```

Or from source:

```sh
git clone https://github.com/klittle32/lacp.git
cd lacp
npm install
npm run build
npm link        # puts `lacp` on your PATH
```

Check that everything is found:

```sh
lacp doctor
```

## Configure your editor

`lacp` is configured the same way as Letta's own ACP adapter: choose how to authenticate and, optionally, which
Letta agent to talk to. Everything can be set through environment variables in your editor's agent settings.

| Setting               | Env var                    | Flag                       | Values                                                                                                                                                                    |
| --------------------- | -------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication        | `LACP_AUTH`                | `--auth`                   | `host` (default: whatever your Letta Code uses), `cloud-oauth` (the login from `letta setup`), `api-key` (with `LETTA_API_KEY`), `local` (Letta Code's on-device backend) |
| API key               | `LETTA_API_KEY`            | —                          | Your Letta API key (for `api-key`)                                                                                                                                        |
| Agent                 | `LETTA_AGENT_ID`           | `--agent-id`               | An existing Letta agent id. Default: the agent you last used in that project (as `letta` would). lacp never creates agents; see below                                     |
| Model                 | `LACP_MODEL`               | `--model`                  | A model handle for new sessions, e.g. `anthropic/claude-sonnet-4-5`                                                                                                       |
| Permission mode       | `LACP_PERMISSION_MODE`     | `--permission-mode`        | `standard`, `acceptEdits`, `unrestricted`, `strict`. Default: `unrestricted` for new sessions; a reopened session keeps its own                                           |
| Letta Code executable | `LACP_LETTA_PATH`          | `--letta-path`             | Path to `letta`, if discovery does not find it                                                                                                                            |
| Letta Code runtime    | `LACP_LETTA_RUNTIME`       | `--letta-runtime`          | `auto` (default), `node` or `bun`: what runs Letta Code. See [Node or Bun](#node-or-bun)                                                                                  |
| Existing App Server   | `LACP_APP_SERVER_URL`      | `--app-server-url`         | Connect to a running `letta server --listen ws://…` instead of starting one                                                                                               |
| ACP version           | `LACP_ACP_VERSION`         | `--acp-version`            | `2` (default: negotiate v1 or v2) or `1` (never negotiate the v2 draft)                                                                                                   |
| Echo prompts          | `LACP_ECHO_PROMPTS`        | `--no-echo-prompts`        | `true` (default) or `false`. ACP v2: echo prompt content. T3 Code always gets the message ID                                                                              |
| Wait for background   | `LACP_WAIT_FOR_BACKGROUND` | `--no-wait-for-background` | `true` (default) or `false`: keep a turn open until the background subagents it started report back. See below                                                            |
| Startup timeout       | `LACP_STARTUP_TIMEOUT`     | `--startup-timeout`        | Seconds to wait for the App Server (default `60`)                                                                                                                         |
| Log level             | `LACP_LOG_LEVEL`           | `--log-level`              | `debug`, `info` (default), `warn`, … (any case). `trace` records wire directions and sizes. Logs go to stderr                                                             |
| Log file              | `LACP_LOG_FILE`            | `--log-file`               | Also append the server's log to this file (`~/` is your home). Useful in T3 Code, which keeps none of an agent's stderr                                                   |

Self-hosted Letta servers work through Letta Code's own `LETTA_BASE_URL` setting.

Letta Code uses `LETTA_API_KEY` from its environment ahead of your stored login. With the default `LACP_AUTH=host`,
a key that reaches `lacp` therefore wins; `LACP_AUTH=cloud-oauth` removes it so your login is used. Editors started
from the macOS Dock usually do not see variables exported in your shell profile, so only a key set in the editor's
agent settings reaches `lacp` there. `lacp doctor` notes when the key is set.

### Node or Bun

Letta Code keeps your Letta Cloud login in a different place depending on what runs it. Under **Bun** it is in the
system keychain (the macOS Keychain); under **Node** it is in `~/.letta/settings.json`. Bun also moves a login it
finds in that file into the keychain, after which Letta Code under Node no longer sees it. So `lacp` runs Letta
Code's `letta.js` with the runtime that can see your login:

- `auto` (default): Node while `~/.letta/settings.json` holds your login, otherwise Bun when it is installed. On
  Windows, always Node.
- `node` or `bun`: always that runtime.

`lacp doctor` shows the runtime it picked, why, and where your login is. `lacp` itself runs on Node either way; this
setting only decides what runs Letta Code. It applies when `letta` is an npm or Bun install (a link to `letta.js`,
or npm's `letta.cmd` shim on Windows, which `lacp` resolves to its `letta.js`). For other launchers (Volta or pnpm
shims), set `LACP_LETTA_PATH` to the `letta.js` file to choose the runtime. Under Bun, Letta Code loads the `.env` files of the folder your editor starts `lacp` in (the
project), as it does in your terminal; under Node it does not. With `LACP_AUTH=cloud-oauth`, `lacp` passes an empty
`LETTA_API_KEY`, which no `.env` file can override, so your login is used either way.

### Zed

```jsonc
// settings.json
{
  "agent_servers": {
    "Letta Code": {
      "type": "custom",
      "command": "lacp",
      "args": [],
      "env": {
        "LACP_AUTH": "cloud-oauth",
        "LETTA_AGENT_ID": "agent-…"
      }
    }
  }
}
```

With an API key instead:

```jsonc
"env": { "LACP_AUTH": "api-key", "LETTA_API_KEY": "sk-let-…", "LETTA_AGENT_ID": "agent-…" }
```

Open the Agent Panel, click **+**, and choose **Letta Code**. If Zed cannot find `lacp`, use its absolute path
(`which lacp`): editors launched from the macOS Dock may not see your shell's PATH.

### T3 Code

**Settings → Providers → Add provider → Local ACP command**, then:

- Command: `lacp` (or its absolute path)
- Environment: `LACP_AUTH=cloud-oauth` and `LETTA_AGENT_ID=agent-…` (or `LACP_AUTH=api-key` with `LETTA_API_KEY`)
- Letta's notices (a retried model request, an error, an MCP server that did not start) show as rows in the
  turn's work log: T3 Code's ACP version has no notices of its own.
- To see what `lacp` logs, add `LACP_LOG_FILE=~/lacp.log` (and `LACP_LOG_LEVEL=debug`, or `trace` for wire
  directions and sizes): T3 Code does not keep an agent's stderr. Each turn's end is logged with its stop reason and
  duration; at `debug`, so is every step in between (accepted, first output, approvals, background work,
  cancellation), which shows where a slow turn waited.

T3 Code nightly speaks the ACP v2 draft, so `lacp` negotiates v2 with it: turns end with `state_update`, shell
commands appear as terminals, and edits arrive as git patches. `lacp` sends each prompt back as a `user_message`.
T3 Nightly needs that update before it will finish a turn on `idle`. With `LACP_ECHO_PROMPTS=false` or
`--no-echo-prompts`, T3 still gets the message ID, with the prompt content omitted. Other v2 clients get
no live prompt echo when this setting is off. History replay is unchanged.

### Other ACP clients

Run `lacp` as the agent command with the environment above. Clients that support terminal authentication are
offered a **Sign in to Letta** method, which runs `lacp setup` (that is, your `letta setup`) in a terminal.

ACP v2 clients can ask whether you need to sign in (`auth/status`). `lacp` answers from what it can read: the
backend in use, whether `LETTA_API_KEY` or a stored Letta login is there, and whether Letta refused the last
session request. It does not test the credential, so an expired login shows as signed in until Letta refuses a
session. `lacp` never signs you out: `auth/logout` is answered with an error, because the login is Letta Code's
and all your Letta Code sessions share it. To sign out, run `letta` and use `/logout`.

### Reading a turn in the log

`lacp` logs to stderr, and to a file with `LACP_LOG_FILE`. Every turn ends with one line at the default level.
These two are from a real run against Letta Code 0.34.98 (ids shortened): a first prompt whose tool call you
approved, and the prompt after it.

```
level=INFO message="The turn ended: end_turn" session=lacp-e403af18 turn=3a496f0d elapsed="1s 918ms"
  outcome=end_turn ended_by=letta accepted=178ms first_output=307ms
  waits="setup 147ms, approval 1s 504ms, tool 59ms" runs=local-run-1,local-run-2 conversation=local-conv-1
level=INFO message="The turn ended: end_turn" session=lacp-e403af18 turn=268b8d2d elapsed=48ms
  outcome=end_turn ended_by=letta accepted=24ms first_output=38ms runs=local-run-3 conversation=local-conv-1
```

- `session` and `turn` (the id of the prompt's message) are on every line of the turn. `runs` and `conversation`
  are Letta's ids for it.
- `elapsed` is the whole turn, from the prompt's arrival at `lacp` to its end. `accepted` and `first_output` are
  measured from the same moment: when Letta acknowledged the prompt, and when the first output arrived.
- `outcome` is the stop reason the editor was given. `ended_by` says what ended the turn: `letta` (it reported
  the end), `cancel_acknowledged` or `cancel_grace` (a cancel, with or without Letta's confirmation),
  `background_grace` (background work finished and nothing followed), `connection_lost`, `session_closed`,
  `command` (a slash command).
- `waits` is where the time went, in total per kind: `previous_turn` (the prompt waited for the session's turn
  before it), `setup` (Letta created the conversation, or `lacp` attached to a restarted App Server),
  `letta_queue` (the prompt was in Letta's queue), `approval` and `question` (waiting for you), `tool`,
  `background` (Letta's turn was over and its background work had not reported back) and `compaction`. Waits can
  overlap, so they need not add up. A kind that took less than 10 ms in total is left out, and a turn with none
  has no `waits`, as the second one above. Time in no wait is the model's.

For a turn that is stuck now, set `LACP_LOG_LEVEL=debug` and follow its `turn=` id. Each step is a line with
the time since the prompt arrived, and the last one says what the turn is waiting for. The first turn above,
trimmed:

```
level=DEBUG message="Sending the prompt to Letta" … elapsed=147ms
level=DEBUG message="Letta input call: ok" command=input outcome=ok took=30ms
level=DEBUG message="Letta queued the prompt" … elapsed=178ms
level=DEBUG message="Letta started the queued prompt" … elapsed=180ms
level=DEBUG message="First output from Letta" … elapsed=307ms
level=DEBUG message="Waiting for the client to approve Bash" … elapsed=313ms
level=DEBUG message="The client answered the approval for Bash: allow" … elapsed="1s 818ms"
level=DEBUG message="The tool call Bash ended: failed after 59ms" … elapsed="1s 887ms"
```

Letta Code queues every prompt and starts it a millisecond or two later, so the two queue lines are on every
turn. `letta_queue` is in `waits` only when the prompt did wait there.

Turn summaries use tool names, ids and timings. Logs can also contain paths, server diagnostics and errors.
Treat them as private. Setting `LACP_CAPTURE_WIRE=true` together with trace logging records **raw ACP, MCP and
Letta messages**, including prompts, files and potentially credentials, on stderr and in any configured log file.
Only enable this for [isolated fixture capture](docs/development/capturing-frames.md) with synthetic data.

## How it works

```
ACP client ──stdio, JSON-RPC (ACP v1 or v2)──▶ lacp ──WebSocket──▶ letta server --listen ──▶ Letta Cloud /
 (Zed, T3 Code, …)                               │                 (your Letta Code install)     local backend
                                                 └── spawns and supervises ───────┘
```

- lacp only talks to agents that already exist, and never creates one. With no `LETTA_AGENT_ID` or `--agent-id`
  it uses the agent you last used in the project, skipping any that Letta no longer has. Opening a session fails
  with "resource not found" (`-32002`) when there is no agent to use or the configured one does not exist; a
  configured id never falls back to another agent. A failure to reach Letta is reported as that instead
  (`-32603`, or "authentication required" when it needs a sign-in). To get started without one, run `letta` once
  in the project or create one with `letta agents create`.
- Each ACP session is a Letta **conversation** on your agent, attached to the App Server as a runtime with the
  session's working directory. A new session gets its conversation with its first prompt, so sessions a client
  opens and never uses (T3 Code opens one each time it checks its providers) leave nothing behind in Letta. Such a
  session has an id of `lacp`'s own (`lacp-<uuid>`), which it keeps once its conversation exists: `lacp` records
  the pair in `~/.letta/lacp/sessions`, so the session lists and resumes under that id. A session opened on an
  existing conversation (`session/load`, `session/resume`) uses the conversation id.
- **Deleting a session only makes `lacp` forget it.** When an ACP v2 client deletes a session
  (`session/delete`), `lacp` stops whatever the session was doing, then hides it: it is gone from the client's
  session list and can no longer be opened through `lacp` on this machine, also after a restart.
  **Nothing is deleted in Letta.** The conversation and all its messages stay on your agent, the agent's memory
  keeps what it learned from them, and the conversation still shows in Letta Code, in Letta's own apps, and in
  `lacp` on another machine. To remove a conversation for real, delete it in Letta. This is deliberate: T3 Code
  deletes sessions on its own (the ones it opens to check its providers), and that must never cost you a
  conversation.
  - A hidden conversation stays hidden, even if you continue it from another Letta client. To get it back in
    your editor, delete its marker, `~/.letta/lacp/sessions/session-<conversation id>.json` (the file with a
    `deletedAt` line), and restart the editor's agent.
  - The marker lives in your home directory, so it applies to every editor that runs `lacp` as you on this
    machine.
  - ACP v1 has no `session/delete`, so v1 clients (Zed's stable channel) offer no delete for `lacp`.
- **Forking a session copies the conversation, not the agent.** When an ACP v2 client forks a session
  (`session/fork`; T3 Code's "Fork from this response", Zed's v2 preview), Letta Code copies the conversation as
  it stands and `lacp` opens the copy as a new session with its own id. From there the two go their own ways: a
  prompt in one never changes the other.
  - **Memory is shared with the parent.** Both conversations belong to the same Letta agent, so what the agent
    learns or writes to its memory in one is there in the other. Only the message history is separate.
  - **Only the latest point can be forked.** A request to fork from an earlier message is refused
    (`-32602`) and never quietly forks the latest point instead. `lacp` announces no cursors, so a well-behaved
    client does not ask. T3 Code forks from a thread's last response; asked to fork from an earlier one, it
    refuses by itself.
  - **A fork of a compacted conversation starts at the last summary.** Once Letta Code has summarized older
    messages to make room, the copy holds the summary and the messages after it, not the ones before. The
    original keeps whatever history it had.
  - **Work in progress is not copied.** Forking while the agent is working, or waiting for you to approve a
    tool or answer a question, does not wait and does not disturb the original. The fork starts idle with what
    was stored at that moment: a tool call that was waiting for approval shows in the fork as failed (Letta
    Code closes it with a note of its own on the fork's first prompt), and an answer still being written is not
    there. The fork starts in the original's permission mode.
  - `lacp` remembers which session a fork came from in the fork's record
    (`~/.letta/lacp/sessions/session-<id>.json`, `parentSessionId`); Letta keeps no such link. Clients are not
    told. A fork lists, resumes, forks and deletes like any other session, and deleting one side leaves the other.
  - If a fork fails after Letta Code made the copy, the copy stays in Letta (nothing is ever deleted there) and
    `lacp` hides it, as it hides a deleted session.
  - ACP v1 has no `session/fork`, so v1 clients offer no fork for `lacp`.
- **A project's other folders are told to the agent, not granted.** When an ACP v2 client opens a session with
  more than one folder (`additionalDirectories`: T3 Code's tracked folders, Zed's v2 preview with several
  worktrees), `lacp` tells the agent which directories belong to the workspace besides the working directory, in
  a short note Letta Code receives with your next prompt, and tells it again only when the list changes (a
  resume with other folders, or after a compaction). The note is not shown as something you typed, in the editor
  or in a replay. The editor's MCP servers get the same folders as their roots, and `session/list` reports them.
  - **It changes what the agent knows, not what it may do.** Letta Code's tools are not limited to the working
    directory to begin with: in Unrestricted mode the agent could already read and write anywhere, and in
    Standard mode it asks first, as before. `lacp` approves nothing because a folder is on the list, and never
    edits Letta's permission settings. One consequence: in Standard mode Letta Code runs a read-only shell
    command (`cat`, `ls`) inside the working directory without asking, and still asks for one in another folder
    of the workspace.
  - **It is not a sandbox.** Leaving a folder off the list, or removing it on resume, does not stop the agent
    from reaching it. It is then only no longer told about it.
  - A folder that is not an absolute path is refused (`-32602`) and the session does not open. Folders inside
    the working directory, and the same folder named twice (also through a symlink), are told once or not at all.
  - ACP v1 clients are not offered this: a v1 session has its working directory only.
- Tool calls run inside Letta Code, with its permission rules. When Letta needs approval, `lacp` asks the editor
  (`session/request_permission`) and forwards the answer, including "always allow" suggestions.
- When the agent wants to ask you something (Letta Code's `AskUserQuestion` tool), editors that support ACP v2
  forms (`elicitation.form`: T3 Code, Zed's v2 preview) show the questions as a form: each with its header, its
  options and their descriptions, one choice or several, and a place to type your own answer instead. While the
  form waits for you the session shows as needing your input, and the turn carries on with your answer once you
  submit it. Dismissing the form tells the agent you did not answer; it then decides what to do, usually asking
  in plain text. Stopping the turn or closing the session withdraws the form. `lacp` never shows a form for a
  question that asks you to type a password, key or token. Other editors (all ACP v1 clients, and v2 clients
  without forms) are not offered the tool, as before: the agent asks in its reply text.
- Sessions offer three settings, in this order: **Model**, **Effort** and **Mode**.
  - Models are Letta Code's, one per model and context window (a `…-1M` variant is its own entry), named with
    their provider, since the same model can come from several.
  - Effort lists the levels the selected model supports (from `letta model list`, which covers your own
    providers, a ChatGPT subscription and the local backend, not just Letta's hosted models). A model on a
    provider you added that reports no levels (say `lc-xai/grok-4.7`) offers those of the same hosted model
    (`xai/grok-4.7`), as Letta Code does. Effort is applied through Letta's effort preset where the model has
    one, in the conversation's model settings for such a model, and with `letta model set --reasoning`
    otherwise. A level the model lacks gets the closest one it has, also when switching models. Clients show
    it as a `thought_level` setting with id `reasoning_effort` (T3 Code: the traits menu; Zed: a dropdown next
    to the model). T3 Code shows one session's settings for every model in its picker, so it is offered the
    levels of all models.
  - Before the first prompt, a session shows its agent's model and effort. What it shows is what the new
    conversation gets.
  - Modes are Letta Code's permission modes.
- Slash commands are the App Server's commands plus those contributed by your mods. Until a new session's first
  prompt starts its runtime, it offers Letta's built-in commands.
- When Letta compacts a conversation's context (it summarizes older messages when the context nears the model's
  window, or on `/compact`), ACP v2 clients get a `compaction_update` in the turn it happens in: in progress, then
  completed with Letta's summary, or failed. T3 Code marks it in the thread ("Context compacted"), and Zed
  shows a compaction in the thread. `/compact` still answers with Letta's text. ACP v1 has no such update, so
  v1 clients see the turn as before. A compaction that happens while no turn is running is not reported.
- After a `/compact`, the client's context meter keeps the value from before the compaction until the next
  prompt. Letta Code reports the context size only with a model call, and `/compact` makes none that reports
  one. Its own meter does the same. An automatic compaction is followed by the usage of the request it made
  room for, in the same turn.
- A resumed or loaded session replays the compactions Letta stored in the conversation's history: ACP v2 clients
  get each as a completed `compaction_update` with its summary, at its place among the messages. On Letta Code's
  local backend the history is only what is still in the agent's context, so it begins at the latest compaction:
  the client gets that compaction first, then the kept messages (the first can be an answer whose prompt is gone),
  and a notice that earlier messages are not shown. Letta Cloud keeps the whole history, so nothing is missing
  there and each compaction sits where it happened. ACP v1 clients that advertise `session.notices` get the
  notice; v1 has no compaction update. A compaction seen live and then replayed appears under two ids: Letta
  gives lacp nothing that links them. T3 Code keeps its own copy of a thread and shows nothing new for a
  replayed compaction.
- Background subagents, such as a Codex worker started with the Agent tool, report back in a follow-up turn that
  Letta runs on its own. Clients like T3 Code only show turns they started, so `lacp` keeps a turn open until the
  background subagents it started have reported back, and their report appears in it. Meanwhile the client shows
  the turn as working; stopping it ends the wait (the subagent carries on, but its report is then not shown in T3).
  T3 Code holds back the end of a reply that is still streaming, so the report shows in full when the turn ends.
  Letta's silent subagents (reflection, memory), background shell commands and subagents started before the prompt
  do not hold a turn open. Letta's `<task-notification>` messages are not shown as if you had typed them.
- MCP servers the editor offers in `session/new` (for example T3 Code's per-session server) are connected by
  `lacp`, over stdio or Streamable HTTP, and their tools are registered with the Letta runtime as external tools
  named `mcp__<server>__<tool>`. Letta Code runs them like its own tools (with its approval rules), and `lacp`
  executes each call against the editor's server. Tools added later (`notifications/tools/list_changed`) are
  re-registered live. A server that cannot start is skipped with a warning; the session still opens. MCP
  servers configured in Letta Code itself keep working alongside them.
- Ambient variables leaked by a parent Letta session (`AGENT_ID`, `USER_CWD`, `MEMORY_DIR`, …) are removed before
  `letta` starts, so the editor session cannot accidentally bind to another agent.

More detail: [docs/architecture.md](docs/architecture.md). Why both ACP versions:
[docs/decisions/0001-acp-version.md](docs/decisions/0001-acp-version.md).

### Known limitations

- Client MCP servers using the deprecated SSE transport, or offered over ACP itself (`type: "acp"`, unstable in
  ACP v2), are skipped (stdio and Streamable HTTP are supported).
  A bridged tool call may take at most 5 minutes, Letta's limit for external tools.
- Client file-system and terminal capabilities are not used: tools run in Letta Code on your machine.
- One tool call or one shell command cannot be stopped on its own (ACP v2 `tool_call/cancel` and
  `terminal/cancel`): Letta Code can only stop the whole turn. Stopping the turn stops its running tools; a
  command the agent put in the background keeps running until the agent stops it.
- A session can be forked at its latest point only, and only by ACP v2 clients. The fork shares the agent's
  memory with its parent, and a fork of a compacted conversation starts at the last summary (see "How it
  works"). `session/fork` is still an unstable part of the ACP v2 draft and may change. On Letta Cloud it was
  not run: the behavior there is taken from Letta's documentation.
- Additional workspace folders (`additionalDirectories`, ACP v2 only) are context for the agent and roots for
  the editor's MCP servers. They grant no access and confine nothing (see "How it works"): Letta Code has no
  per-session list of extra folders, and `lacp` does not write its settings files to fake one. Whether a model
  makes use of the list is up to the model. After a compaction the list is told again only by the `lacp` that
  saw the compaction. Zed and Letta Cloud were not run with it.
- Audio in a prompt is not supported, and `lacp` does not advertise it. Letta Code 0.34.98 has no audio input:
  it accepts an audio part and drops it without telling anyone. A prompt with an audio block is answered with
  an error (`-32602`) and nothing of it is sent. `lacp` does not transcribe.
- An image in a prompt is always passed to Letta Code, and `lacp` cannot tell you when the selected model does
  not take images: Letta Code reports no model's input types. On its local backend (0.34.98), such a model is
  sent the text "(image omitted: model does not support images)" in the image's place, and nothing else says
  so. The image stays in the conversation and is sent once a model that takes images is selected. A model
  behind a generic OpenAI-compatible endpoint counts as text only. Letta Cloud was not run.
- A resumed or loaded session replays a prompt's images with its text. An image Letta's history only refers to
  (possible on Letta Cloud, not run) is replayed as a line of text that says an image was attached. `lacp` has
  no size limit of its own for a replay, because Letta Code 0.34.98 has one: its App Server sends no frame over
  4 MiB and drops a larger answer without an error.
- A prompt Letta Code ran again by itself is replayed once. When `lacp` is killed during a turn, Letta Code
  0.34.98 runs the interrupted prompt again when the session is reopened, and stores it a second time. A replay
  shows the prompt once, then what both runs left: a tool the first run already ran is shown, and shown again if
  the second run ran it again. `lacp` cannot stop that second run. On ACP v1 a client that sends the prompt
  again runs it a third time, because v1 has no idempotency key. A session resumed without a replay is still
  sent Letta's echo of the prompt under the prompt's id. Letta Cloud was not run.
- A tool call Letta's history holds no result for is replayed as interrupted, not as completed. That happens
  when `lacp` or the editor was killed while the call waited for an approval or an editor's tool ran.
  ACP v2 clients see it `cancelled`, v1 clients `failed` (v1 has no other status for it), both with the line
  "Interrupted. Letta's history holds no result for this tool call, so it is not known whether it ran." An
  editor's tool may have run and changed something before the kill: `lacp` cannot tell. The session is idle
  afterwards and nothing else says that the turn was cut off.
- A message Letta Code cannot return is missing from a replay. That is a message whose stored row is over 4 MiB
  alone, in practice a prompt with an image of more than about 4 MiB of base64. The rest of the history is
  replayed around it, `session/load` and `session/resume` succeed, and the client is told: ACP v2 clients get a
  warning notice "Some messages are not shown" after the replay (T3 Code a finished tool call), v1 clients
  that present notices get one at the message's place. Each such message adds about 6 seconds to the replay
  on Letta's local backend. Where Letta gives no way to read past the message (not seen on the local backend),
  the replay begins after it and says that older messages could not be loaded. Letta Cloud was not run.
- Deleting a session hides it in `lacp` and leaves the Letta conversation in place (see "How it works"). A
  client's own wording may promise more: T3 Code's session list asks "Permanently delete native ACP session?",
  and Zed's button says "Delete Thread". Neither removes anything from Letta.

## Development

The project uses the toolchain the Effect v4 repository recommends:

| Tool                                                                                       | Purpose                                                                                            |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| [TypeScript 7](https://github.com/microsoft/typescript-go) (`tsc`, the Go-native compiler) | type checking                                                                                      |
| [`@effect/tsgo`](https://github.com/Effect-TS/tsgo)                                        | the Effect Language Service for TS 7; `npm install` patches `tsc` so it reports Effect diagnostics |
| [oxlint](https://oxc.rs) + `oxlint-tsgolint`                                               | linting, with the Effect rule presets shipped in `@effect/tsgo`                                    |
| [dprint](https://dprint.dev)                                                               | formatting                                                                                         |
| [Rolldown](https://rolldown.rs)                                                            | bundles the CLI into one dependency-free `dist/main.js`, which starts about 5x faster              |
| [Vitest](https://vitest.dev) + `@effect/vitest`                                            | tests                                                                                              |

```sh
npm install          # also runs `effect-tsgo patch`
npm run check        # tsc with Effect diagnostics
npm run lint         # oxlint + dprint check
npm test             # unit and integration tests
npm run build        # bundle to dist/main.js
npm run dev -- doctor  # run from source (Node type stripping)
```

End-to-end tests drive a real Letta Code with its offline deterministic backend (no network, no account):

```sh
LACP_E2E_LETTA="$(command -v letta)" npm test
```

```powershell
$env:LACP_E2E_LETTA = (Get-Command letta.cmd).Source; npm test   # Windows
```

A smoke test runs this checkout in a real T3 Code. It installs a T3 Code release (the nightly by default, kept in
`~/.cache/lacp/t3-smoke`), adds `lacp` as a Local ACP command on Letta Code's local backend with a scripted model,
and drives T3's web UI in your Chrome. It checks that a background subagent's report appears and the turn ends on
its own, that Stop ends a turn waiting for one, that a stopped thread resumes with its history replayed (each
prompt shown once, no unsupported row), that Letta's retries show as readable rows, that a question the agent asks shows as a form whose chosen option and
typed answer both reach the model, that a compaction shows in the
turn it happened in (no unsupported row, no run of T3's own), that the compacted thread resumes with its stored
compaction replayed (no run of T3's own, no unsupported row, each prompt shown once), that only the
threads it prompted (not T3's provider checks) created Letta conversations, that the `session/delete` calls
T3 makes on its own succeed and forget no conversation, that T3's own "Fork from this response" opens a fork
that answers its first prompt with no resume and shows the original's turn above it, and that a prompt with an
image attached in the composer is replayed with its image when its thread resumes. Screenshots, `lacp.log` and T3's
output go to the directory it prints (macOS and Linux):

```sh
npm run smoke:t3
T3_SMOKE_VERSION=0.1.1-nightly.20261016.3218 npm run smoke:t3   # a specific release
T3_SMOKE_BROWSER=/path/to/chromium npm run smoke:t3              # without Google Chrome
```

In VS Code, install the TypeScript 7 (native preview) extension to get the Effect Language Service in the editor;
`.vscode/settings.json` already points at the workspace TypeScript.

### Releasing

A GitHub Release publishes to npm (`.github/workflows/release.yml`, through npm trusted publishing, so no token is
involved). The tag must be `v` followed by the version in `package.json`, which `npm version` guarantees:

```sh
npm version minor        # or patch / major: bumps package.json, commits, and tags v0.2.0
git push --follow-tags
gh release create v0.2.0 --generate-notes   # or write the notes on GitHub
```

## License

MIT
