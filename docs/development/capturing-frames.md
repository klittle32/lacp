# Capturing Letta frames

For anyone adding or fixing support for a Letta Code frame: how to record what Letta really sends and turn it into a test fixture without the prompts, tool payloads, paths, and credentials the recording holds.

## 1. Find out what lacp drops

Decoding is lenient. A frame or stream delta that does not decode is dropped, and at debug level lacp logs it once per type per session:

```
Dropped a Letta frame of the unrecognized type "update_memory_sync" (keys: event_seq, note, runtime, type)
Dropped a Letta delta of the unrecognized message_type "mystery_message" (keys: body, id, message_type)
Dropped a Letta frame of the known type "turn_finished" that did not decode (keys: error, event_seq, runtime, type)
Dropped a Letta delta without a message_type (keys: content)
Dropped a Letta history row of the unrecognized message_type "system_message" (keys: content, date, id, message_type)
```

The last line is a stored message that a history replay (`session/load`, `session/resume` with `replayFrom`) read and could not use.

- "unrecognized" means lacp has no schema for that `type` or `message_type`.
- "known … did not decode" means lacp has a schema and Letta's payload no longer fits it.
- The line holds the type and the top-level key names. It never holds a value.

## 2. Record a trace log

Ordinary trace logging records frame directions and sizes. For a local fixture, explicitly enable raw ACP, Letta and MCP messages with all three settings below. Use a test session with synthetic data.

```sh
LACP_CAPTURE_WIRE=true LACP_LOG_LEVEL=trace LACP_LOG_FILE=~/lacp-trace.log lacp
```

In an editor, set the same three variables in the agent's environment (in T3 Code: **Settings → Providers**, the provider's environment). The CLI flags `--log-level trace --log-file ~/lacp-trace.log` also require `LACP_CAPTURE_WIRE=true` to capture payloads. Then do the thing in the editor that produces the frames you are after, and close the session.

The script reads the log file's format (logfmt, one line per entry). It does not read a copy of stderr.

**A trace log is not safe to share.** It holds your prompts, the model's replies, tool input and output, file paths, and whatever credentials passed through a tool. Keep it out of the repository and delete it when you are done. `LACP_LOG_FILE` appends, so start from a new file for each capture.

## 3. Sanitize it

```sh
npm run capture:frames -- ~/lacp-trace.log test/fixtures/my-case.json
```

The output is a JSON array, in log order, of `{ "direction": "received" | "sent", "frame": … }`. A `received` frame came from Letta. A `sent` frame records an attempted command.

The log must be valid UTF-8. Capture uses the first logfmt `message` field to identify the event and skips unrelated
lines. Each `letta <-` or `letta ->` entry must contain a JSON object with a nonblank
string `type`. Unknown types and fields are useful for debugging and go through the same sanitizer. Capture checks
this minimum structure without requiring a known protocol version or a complete conversation.

A missing payload, a size-only entry or a malformed frame anywhere in the log fails the entire capture. The error
reports the line number without echoing the payload. Invalid UTF-8 fails before line parsing. In either case, start
a fresh log with raw capture enabled.

Capture writes a temporary file beside the destination and replaces the fixture only after closing a complete,
nonempty result. On POSIX, new and replacement fixtures are private to the owner (`0600`). If the log is empty,
contains only metadata or has no readable Letta frames, the command fails and leaves any existing fixture intact.

### What is kept

The sanitizer is an allow-list (`scripts/frame-fixtures.ts`). A new field is redacted until someone adds it.

- **Structure**: every object, array, and key name. A key that is not a plain name (a path or a sentence used as a key) becomes `<key-N>`.
- **Numbers, booleans, and `null`**, except under a credential-like key.
- **Strings under these keys**: `type`, `message_type`, `subtype`, `kind`, `role`, `mode`, `status`, `stop_reason`, `disposition`, `behavior`, `event_type`, `backend`, `otid`, `tool_name`, `idempotency_key`, `date`, `model`, `handle`, `model_handle`, `provider_type`, `reasoning_effort`, `effort`, `letta_code_version`, `current_permission_mode`, `media_type`, `mimeType`, `supported_commands`, `applied_to`, `trigger`, `summary_source`; any key that is `id` or `ids` or ends in `_id` or `_ids`; any key ending in `_at`; and `name` inside `tool_call` / `tool_calls`.

A string under one of those keys is still replaced unless both of these hold:

- Every object above it is a known protocol container (`delta`, `runtime`, `request`, `device_status`, …; the `STRUCTURE` list). A tool's `input`, a request `body`, and any object lacp does not know are opaque: the shape stays and every string in them goes, an `id` or `type` included.
- The value looks like an identifier: at most 128 characters of letters, digits, and `_ . : @ / + -`, not a path, and not shaped like a credential.

### What is replaced

| Placeholder      | Stands for                                                                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `<redacted>`     | Any other string: prompts, replies, reasoning, tool input and output, descriptions, summaries, agent names                                   |
| `/redacted/path` | A string that starts like a path (`/…`, `~/…`, `./…`, `C:\…`, `file:…`)                                                                      |
| `<secret>`       | Any value under a key that names a credential (`token`, `api_key`, `password`, `authorization`, …) and any string shaped like a key or token |

One exception inside tool output: Letta Code's own receipt for `AskUserQuestion`. A JSON string whose `type` is
exactly `ask_user_question` or `ask_user_question_response` keeps `type`, `toolCallId` and `status` (when they
look like identifiers); its questions, options and answers are redacted like any text. The tool names under
`client_toolset.include` are kept too.

A string that holds a JSON object or array (a tool call's `arguments`) keeps its shape: it is sanitized as an opaque object and written back as JSON. A fragment of JSON, as in a streamed tool call, becomes `<redacted>`, so a fixture of streamed arguments no longer joins into valid JSON. An empty string stays empty.

**Read the fixture before you commit it.** The sanitizer cannot know that an id is sensitive to you: agent, conversation, run, and message ids are kept on purpose.

## 4. Use the fixture in a test

`Fake.captured` addresses a captured frame to the conversation of the session under test (the recording's conversation id would not reach it):

```ts
const fake = yield * Fake.make
const { client, sessionId } = yield * setupV2(fake)
yield * client.request("session/prompt", { sessionId, prompt: text("hello") })
const conversation = yield * fake.conversation
for (const captured of frames) {
  if (captured.direction === "received") yield * fake.emit(Fake.captured(conversation, captured.frame))
}
yield * client.update(idle)
```

`test/frame-fixtures.test.ts` does this with `test/fixtures/letta-trace.txt`. Replies to lacp's own commands (frames with a `request_id`) are in the capture too. `FakeLetta` answers commands itself, so leave those out of a replay or use them to write a handler with `fake.on`.
