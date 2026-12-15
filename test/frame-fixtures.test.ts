/**
 * `scripts/frame-fixtures.ts`: a trace log becomes frames with their structure,
 * types and ids, and without the text, tool payloads, paths and secrets.
 * `fixtures/letta-trace.txt` is a log as lacp writes it at trace level.
 */
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import {
  Array as Arr,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  pipe,
  Schema,
  Stream,
  String as Str
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { captureFrames, PATH, sanitizedFrames, sanitizeFrame, SECRET, TEXT } from "../scripts/frame-fixtures.ts"
import { idle, setupV2, text } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

const Json = Schema.fromJsonString(Schema.Unknown)

const capturedLog = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = yield* path.fromFileUrl(new URL("./fixtures/letta-trace.txt", import.meta.url))
  const bytes = yield* fs.readFile(file)
  // The frames are `unknown`; the tests read into them freely.
  const frames: ReadonlyArray<{ readonly direction: string; readonly frame: any }> = yield* Stream.runCollect(
    sanitizedFrames(Stream.succeed(bytes))
  )
  return { log: new TextDecoder().decode(bytes), frames }
}).pipe(Effect.provide(NodeServices.layer))

/** What the fixture log holds that must not survive. */
const PRIVATE = [
  "rocket",
  "Ada",
  "/Users",
  "sk-fixture",
  "Bearer",
  "thrust",
  "quiet",
  "manifest",
  "classified",
  "satellite",
  "balloon",
  "countdown",
  "launch",
  "notes.md",
  "private note",
  "persona",
  "fuel",
  "Toggle",
  "overwrite",
  "lacp"
]

describe("capture-frames command", () => {
  const setup = Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped()
    const input = path.join(directory, "trace.log")
    const out = path.join(directory, "fixture.json")
    const run = captureFrames(input, out)
    const files = fs.readDirectory(directory)
    return { fs, input, out, run, files }
  })

  it.live("runs the capture CLI as a subprocess and publishes only a successful capture", () =>
    Effect.gen(function*() {
      const { fs, input, out } = yield* setup
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const script = yield* path.fromFileUrl(new URL("../scripts/capture-frames.ts", import.meta.url))
      const run = spawner.exitCode(ChildProcess.make(process.execPath, [script, input, out]))
      const raw = yield* Schema.encodeEffect(Json)({ type: "example", note: "private" })
      yield* fs.writeFileString(input, `message="letta <-" message=${yield* Schema.encodeEffect(Json)(raw)}`)
      assert.strictEqual(yield* run, 0)
      const fixture = yield* fs.readFileString(out)
      assert.deepStrictEqual(yield* Schema.decodeEffect(Json)(fixture), [
        { direction: "received", frame: { type: "example", note: TEXT } }
      ])
      yield* fs.writeFileString(input, "message=\"letta <-\" message=\"420 characters\"")
      assert.strictEqual(yield* run, 1)
      assert.strictEqual(yield* fs.readFileString(out), fixture)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 20000)

  it.live("replaces a private fixture with the sanitized frames and keeps it private", () =>
    Effect.gen(function*() {
      const { files, fs, input, out, run } = yield* setup
      const { frames, log } = yield* capturedLog
      yield* fs.writeFileString(input, log)
      yield* fs.writeFileString(out, "[]", { mode: 0o600 })
      yield* run
      if (process.platform !== "win32") assert.strictEqual((yield* fs.stat(out)).mode & 0o777, 0o600)
      assert.deepStrictEqual(yield* Schema.decodeEffect(Json)(yield* fs.readFileString(out)), frames)
      assert.sameMembers(yield* files, ["trace.log", "fixture.json"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("leaves the output untouched when the trace contains no Letta records", () =>
    Effect.gen(function*() {
      const { files, fs, input, out, run } = yield* setup
      const original = "[{\"direction\":\"sent\",\"frame\":{\"id\":\"original\"}}]\n"
      for (const line of ["message=\"letta connected\"", ""]) {
        yield* fs.writeFileString(input, line)
        yield* fs.writeFileString(out, original)
        const error = yield* Effect.flip(run)
        assert.strictEqual(error._tag, "NoLettaFrames")
        assert.strictEqual(yield* fs.readFileString(out), original)
        assert.sameMembers(yield* files, ["trace.log", "fixture.json"])
      }
      yield* fs.remove(out)
      yield* Effect.flip(run)
      assert.deepStrictEqual(yield* files, ["trace.log"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("rejects malformed Letta records anywhere in a capture without publishing a partial fixture", () =>
    Effect.gen(function*() {
      const { files, fs, input, out, run } = yield* setup
      const good = `message="letta <-" message={"type":"future_frame","event_seq":1}`
      const bad = `message="letta ->" message={private-canary`
      yield* fs.writeFileString(out, "original")
      const invalid = [
        "null",
        "false",
        "0",
        `"420 characters"`,
        "[]",
        "{}",
        `{"type":0}`,
        `{"type":""}`,
        `{"type":" "}`,
        `"unterminated`,
        `${yield* Schema.encodeEffect(Json)(`{"type":"input"}`)}junk`
      ]
      for (const log of [
        ...Arr.map(invalid, (value) => `message="letta <-" message=${value}`),
        bad,
        `${bad}\n${good}`,
        `${good}\n${bad}`,
        `${good}\n${bad}\n${good}`,
        `${good}\nmessage="letta <-`,
        `${good}\nmessage="letta ->`,
        `${good}\nmessage="letta ->"`,
        `${good}\nmessage="letta <-" message="420 characters"`
      ]) {
        yield* fs.writeFileString(input, log)
        const error = yield* Effect.flip(run)
        assert.strictEqual(error._tag, "InvalidLettaFrame")
        const line = Str.startsWith(log, good) ? 2 : 1
        assert.isTrue(Str.includes(error.message, `line ${line}.`))
        assert.isFalse(Str.includes(error.message, "private-canary"))
        assert.strictEqual(yield* fs.readFileString(out), "original")
        assert.sameMembers(yield* files, ["trace.log", "fixture.json"])
      }
      yield* fs.remove(out)
      yield* Effect.flip(run)
      assert.deepStrictEqual(yield* files, ["trace.log"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("rejects invalid UTF-8 in a frame or at EOF without replacing the fixture", () =>
    Effect.gen(function*() {
      const { files, fs, input, out, run } = yield* setup
      const encode = (text: string) => new TextEncoder().encode(text)
      const good = encode(`message="letta <-" message={"type":"input"}\n`)
      yield* fs.writeFileString(out, "original")
      for (const tail of [
        [...encode(`message="letta ->" message={"type":"`), 0xff, ...encode(`"}`)],
        [0xc3]
      ]) {
        yield* fs.writeFile(input, Uint8Array.from([...good, ...tail]))
        assert.strictEqual((yield* Effect.flip(run))._tag, "InvalidTraceEncoding")
        assert.strictEqual(yield* fs.readFileString(out), "original")
        assert.sameMembers(yield* files, ["trace.log", "fixture.json"])
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("ignores a direction in the second message of an unrelated log line", () =>
    Effect.gen(function*() {
      const log = `level=WARN message="Received a response for an unknown request id" message="letta ->"`
      const bytes = Stream.succeed(new TextEncoder().encode(log))
      assert.deepStrictEqual(yield* Stream.runCollect(sanitizedFrames(bytes)), [])
    }))

  it.live("preserves the old fixture if writing the opening bracket, frame or closing bracket fails", () =>
    Effect.gen(function*() {
      const { files, fs, input, out, run } = yield* setup
      yield* fs.writeFileString(input, `message="letta <-" message={"type":"example"}`)
      yield* fs.writeFileString(out, "original")
      // Send just the chosen write to a read-only descriptor. All earlier writes reach the temporary file.
      const readOnly = yield* fs.open(input)
      for (const failAt of [1, 2, 3]) {
        let writes = 0
        const error = yield* run.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            open: (file, options) => fs.open(file, options).pipe(Effect.map((handle) => {
              const write = handle.writeAll.bind(handle)
              return Object.assign(handle, {
                writeAll: (bytes: Uint8Array) => ++writes === failAt ? readOnly.writeAll(bytes) : write(bytes)
              })
            }))
          }),
          Effect.flip
        )
        assert.strictEqual(error._tag, "PlatformError")
        assert.strictEqual(writes, failAt)
        assert.strictEqual(yield* fs.readFileString(out), "original")
        assert.sameMembers(yield* files, ["trace.log", "fixture.json"])
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.live("discards a partial fixture on interruption", () =>
    Effect.gen(function*() {
      const { files, fs, out, run } = yield* setup
      yield* fs.writeFileString(out, "original")
      const waiting = yield* Deferred.make<void>()
      const first = new TextEncoder().encode(`message="letta <-" message={"type":"input_response"}\n`)
      const blocked = Stream.fromEffect(Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)))
      const fiber = yield* run.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          stream: () => Stream.concat(Stream.succeed(first), blocked)
        }),
        Effect.forkChild
      )
      yield* Deferred.await(waiting)
      yield* Fiber.interrupt(fiber)
      assert.strictEqual(yield* fs.readFileString(out), "original")
      assert.deepStrictEqual(yield* files, ["fixture.json"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe("frame fixtures", () => {
  it.effect("streaming capture handles single bytes and split lines", () =>
    Effect.gen(function*() {
      const log =
        "message=\"letta ->\" message={\"type\":\"input\"} x=1\r\nmessage=\"letta <-\" message={\"type\":\"input_response\"}"
      const bytes = new TextEncoder().encode(log)
      const chunks = Stream.fromIterable(bytes).pipe(Stream.map((byte) => Uint8Array.of(byte)))
      assert.deepStrictEqual(yield* Stream.runCollect(sanitizedFrames(chunks)), [
        { direction: "sent", frame: { type: "input" } },
        { direction: "received", frame: { type: "input_response" } }
      ])
    }))

  it.effect.prop("a split UTF-8 space inside a frame still triggers credential redaction", [
    Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 })))
  ], ([sizes]) =>
    Effect.gen(function*() {
      // U+00A0 matches the whitespace in Bearer credentials. Replacement characters would yield TEXT instead.
      const raw = yield* Schema.encodeEffect(Json)({ type: "future", id: "kept", content: "Bearer\u00a0canary" })
      const line = `message="letta <-" message=${yield* Schema.encodeEffect(Json)(raw)}\r\n`
      const bytes = new TextEncoder().encode(line)
      const split = bytes.indexOf(0xc2) + 1
      const chunks: Array<Uint8Array> = []
      let offset = 0
      for (const size of sizes) {
        if (offset + size >= split) break
        chunks.push(bytes.subarray(offset, offset + size))
        offset += size
      }
      chunks.push(bytes.subarray(offset, split), bytes.subarray(split))
      assert.deepStrictEqual(yield* Stream.runCollect(sanitizedFrames(Stream.fromIterable(chunks))), [
        { direction: "received", frame: { type: "future", id: "kept", content: SECRET } }
      ])
    }))

  it.effect("reads the frames of a trace log in order and skips every other line", () =>
    Effect.gen(function*() {
      const { frames, log } = yield* capturedLog
      assert.strictEqual(Str.split(log, "\n").length, 20)
      assert.deepStrictEqual(Arr.map(frames, (f) => `${f.direction} ${f.frame.type}`), [
        "sent runtime_start",
        "received runtime_start_response",
        "received update_device_status",
        "sent input",
        "received input_response",
        "received update_loop_status",
        "received stream_delta",
        "received stream_delta",
        "received stream_delta",
        "received stream_delta",
        "received control_request",
        "sent input",
        "received stream_delta",
        "received update_memory_sync",
        "received stream_delta",
        "received turn_finished"
      ])
    }))

  it.effect("removes text, tool payloads, paths and secrets", () =>
    Effect.gen(function*() {
      const { frames, log } = yield* capturedLog
      const fixture = yield* Schema.encodeEffect(Json)(frames)
      for (const word of PRIVATE) {
        assert.isTrue(Str.includes(log, word), `the log holds ${word}`)
        assert.isFalse(Str.includes(fixture, word), `the fixture holds ${word}`)
      }

      const deltas = pipe(
        frames,
        Arr.filter((f) => f.frame.type === "stream_delta"),
        Arr.map((f) => f.frame.delta)
      )
      assert.deepStrictEqual(deltas[0], { message_type: "user_message", id: "u-1", otid: "msg-1", content: TEXT })
      assert.strictEqual(deltas[1].reasoning, TEXT)
      assert.deepStrictEqual(deltas[2].content, [{ type: "text", text: TEXT }])
      assert.deepStrictEqual(deltas[4], {
        message_type: "tool_return_message",
        id: "t-2",
        run_id: "run-1",
        tool_call_id: "call-1",
        status: "success",
        tool_return: SECRET,
        stdout: [TEXT, PATH],
        stderr: []
      })

      // Tool arguments are JSON in a string: the shape stays, the values and a path used as a key go.
      assert.strictEqual(deltas[3].tool_call.name, "Bash")
      assert.deepStrictEqual(yield* Schema.decodeUnknownEffect(Json)(deltas[3].tool_call.arguments), {
        command: SECRET,
        cwd: PATH,
        env: { API_TOKEN: SECRET },
        "<key-3>": TEXT
      })

      const request = frames[10]?.frame.request
      assert.deepStrictEqual(request.input, { file_path: PATH, content: TEXT, type: TEXT })
      assert.deepStrictEqual(request.permission_suggestions, [{ id: "allow-write", text: TEXT }])
      assert.strictEqual(request.blocked_path, PATH)
      assert.strictEqual(request.diffs[0].fileName, PATH)
      assert.deepStrictEqual(request.diffs[0].hunks[0].lines, [
        { type: "remove", content: TEXT },
        { type: "add", content: TEXT }
      ])

      const prompt = frames[3]?.frame.payload.messages[0]
      assert.deepStrictEqual(prompt, {
        role: "user",
        content: [{ type: "text", text: TEXT }],
        client_message_id: "msg-1"
      })
      assert.strictEqual(frames[0]?.frame.cwd, PATH)
    }))

  it.effect("keeps structure, types, statuses and ids, and redacts a field it does not know", () =>
    Effect.gen(function*() {
      const { frames } = yield* capturedLog
      assert.deepStrictEqual(frames[5]?.frame, {
        type: "update_loop_status",
        runtime: { agent_id: "agent-7f3a", conversation_id: "conv-91bc" },
        event_seq: 1,
        emitted_at: "2026-12-01T10:00:00.000Z",
        idempotency_key: "k-1",
        loop_status: { status: "PROCESSING_API_RESPONSE", active_run_ids: ["run-1"] }
      })
      assert.deepStrictEqual(frames[15]?.frame.usage, { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 })
      assert.strictEqual(frames[1]?.frame.agent.model, "anthropic/claude-sonnet-4-5")

      // A frame type lacp does not know: unknown fields and unknown containers are redacted by default.
      const unknown = frames[13]?.frame
      assert.strictEqual(unknown.type, "update_memory_sync")
      assert.strictEqual(unknown.status, "syncing")
      assert.strictEqual(unknown.access_token, SECRET)
      assert.strictEqual(unknown.note, TEXT)
      assert.deepStrictEqual(unknown.blocks, [{ id: TEXT, label: TEXT, value: TEXT }])
      assert.strictEqual(unknown.attempts, 2)
    }))

  it("does not keep a value under an allowed key that is not an identifier", () => {
    assert.deepStrictEqual(
      sanitizeFrame({
        type: "x",
        status: "it failed while reading the diary",
        run_id: "sk-fixture-not-a-real-key-0000000000",
        tool_name: "/Users/ada/bin/tool",
        api_key: 12345,
        stop_reason: "max_tokens",
        delta: { id: "ok-1", input: { id: "diary" } }
      }),
      {
        type: "x",
        status: TEXT,
        run_id: SECRET,
        tool_name: PATH,
        api_key: SECRET,
        stop_reason: "max_tokens",
        delta: { id: "ok-1", input: { id: TEXT } }
      }
    )
  })

  it.effect("keeps what identifies Letta's question receipt inside a tool return, and nothing else of it", () =>
    Effect.gen(function*() {
      const receipt = Schema.encodeEffect(Json)
      const sanitized: any = sanitizeFrame({
        type: "stream_delta",
        delta: {
          message_type: "tool_return_message",
          tool_return: yield* receipt({
            type: "ask_user_question",
            version: 2,
            toolCallId: "call_1",
            questions: [{ question: "Which diary?", header: "Diary", options: [{ label: "Mine", description: "x" }] }],
            message: "Questions posted."
          })
        },
        payload: {
          client_toolset: { include: ["AskUserQuestion", "/Users/ada/tool"] },
          // Any other JSON a tool returns stays opaque, a `type` and a `status` included.
          other: yield* receipt({ type: "diary_entry", status: "private", toolCallId: "call_2" }),
          // A receipt's kept fields are still checked: nothing shaped like a credential survives.
          answer: yield* receipt({
            type: "ask_user_question_response",
            status: "answered",
            toolCallId: "sk-fixture-0000000000"
          })
        }
      })
      assert.strictEqual(
        sanitized.delta.tool_return,
        yield* receipt({
          type: "ask_user_question",
          version: 2,
          toolCallId: "call_1",
          questions: [{ question: TEXT, header: TEXT, options: [{ label: TEXT, description: TEXT }] }],
          message: TEXT
        })
      )
      assert.deepStrictEqual(sanitized.payload.client_toolset, { include: ["AskUserQuestion", PATH] })
      assert.strictEqual(sanitized.payload.other, yield* receipt({ type: TEXT, status: TEXT, toolCallId: TEXT }))
      assert.strictEqual(
        sanitized.payload.answer,
        yield* receipt({ type: "ask_user_question_response", status: "answered", toolCallId: SECRET })
      )
    }))

  it.live("replays through FakeLetta", () =>
    Effect.gen(function*() {
      const { frames } = yield* capturedLog
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* client.request("session/prompt", { sessionId, prompt: text("hello") })
      const conversation = yield* fake.conversation
      for (const captured of frames) {
        if (captured.direction === "received") yield* fake.emit(Fake.captured(conversation, captured.frame))
      }
      yield* client.update(idle)
      const updates = yield* client.updates
      const said = Arr.findFirst(updates, (u) => u.sessionUpdate === "agent_message_chunk")
      assert.strictEqual(Option.getOrThrow(said).content.text, TEXT)
      assert.isTrue(Arr.some(updates, (u) => u.sessionUpdate === "agent_thought_chunk"))
      assert.isTrue(Arr.some(updates, (u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === "call-1"))
    }))
})
