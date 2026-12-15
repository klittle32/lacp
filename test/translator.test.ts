import { NodePath } from "@effect/platform-node"
import { assert, describe, expect, it } from "@effect/vitest"
import { Array as Arr, Effect, Option, Path, Schema, String as Str } from "effect"
import * as Translator from "../src/letta/Translator.ts"

const make = Effect.gen(function*() {
  const path = yield* Path.Path
  return Translator.make({ cwd: "/work", path, contextWindow: () => Option.some(100_000) })
}).pipe(Effect.provide(NodePath.layerPosix))

const Json = Schema.fromJsonString(Schema.Unknown)
const encodeJson = (value: unknown) => Effect.runSync(Schema.encodeEffect(Json)(value))

const events = (items: ReadonlyArray<Translator.TranslatedEvent>) =>
  Arr.flatMap(items, (item) => (item._tag === "Event" ? [item.event] : []))

const inputs = (t: Translator.Translator, id: string, parts: ReadonlyArray<string>) =>
  Arr.flatMap(parts, (part) =>
    Arr.flatMap(
      events(t.delta({
        message_type: "tool_call_message",
        id,
        tool_call: { tool_call_id: id, name: "test", arguments: part }
      })),
      (e) => e._tag === "ToolCall" && e.patch.rawInput !== undefined ? [e.patch.rawInput] : []
    ))

describe("Translator", () => {
  it.effect("keys assistant and reasoning fragments by otid and drops replays", () =>
    Effect.gen(function*() {
      const t = yield* make
      const a = { message_type: "assistant_message", id: "a", otid: "o1", run_id: "r", seq_id: 1, content: "Hi" }
      assert.deepStrictEqual(events(t.delta(a)), [{
        _tag: "AgentMessageChunk",
        messageId: "o1",
        content: { type: "text", text: "Hi" }
      }])
      assert.deepStrictEqual(events(t.delta(a)), [], "replayed (run_id, seq_id) is dropped")
      const r = events(t.delta({ message_type: "reasoning_message", id: "b", otid: "o1", reasoning: "hmm" }))
      assert.deepStrictEqual(r, [{
        _tag: "AgentThoughtChunk",
        messageId: "o1",
        content: { type: "text", text: "hmm" }
      }])
    }))

  it.effect("accumulates streamed tool arguments until they parse", () =>
    Effect.gen(function*() {
      const t = yield* make
      const fragment = (args: string) => ({
        message_type: "approval_request_message",
        id: "x",
        tool_call: { tool_call_id: "c1", name: "Read", arguments: args }
      })
      const first = events(t.delta(fragment("{\"file_path\":")))
      assert.strictEqual(first.length, 1)
      assert.strictEqual(first[0]?._tag === "ToolCall" && first[0].patch.title, "Read file")
      const second = events(t.delta(fragment("\"src/index.ts\",\"offset\":10,\"limit\":5}")))
      assert.deepStrictEqual(second[0]?._tag === "ToolCall" ? second[0].patch : undefined, {
        toolCallId: "c1",
        name: "Read",
        title: "Read src/index.ts (lines 10-14)",
        kind: "read",
        locations: [{ path: "/work/src/index.ts", line: 10 }],
        content: [],
        rawInput: { file_path: "src/index.ts", offset: 10, limit: 5 },
        status: "pending"
      })
    }))

  it.effect("every split of a nested argument produces exactly one complete input", () =>
    Effect.gen(function*() {
      const t = yield* make
      const input = { outer: [{ item: "x\"}\\{☃" }] }
      const value = yield* Schema.encodeEffect(Json)(input)
      for (let i = 1; i < value.length; i++) {
        for (let j = i; j < value.length; j++) {
          const parts = [Str.slice(value, 0, i), Str.slice(value, i, j), Str.slice(value, j)]
          assert.deepStrictEqual(inputs(t, `${i}-${j}`, parts), [input])
        }
      }
    }))

  it.effect("never treats the suffix of malformed arguments as a new input", () =>
    Effect.gen(function*() {
      const t = yield* make
      assert.deepStrictEqual(inputs(t, "c", ["}", "{\"x\":", "1}"]), [])
      for (const prefix of ["x", "\u00a0", "[]", "{\"x\":]}", "{\"x\":\"\\q\"}", "{}junk", "{\"unfinished\":"]) {
        assert.deepStrictEqual(inputs(t, prefix, [prefix, "{\"ok\":true}"]), [], prefix)
      }
    }))

  it.effect("accepts JSON whitespace, escapes and split surrogate pairs one code unit at a time", () =>
    Effect.gen(function*() {
      const t = yield* make
      const text = " \t\r\n{\"x\":[[[{\"emoji\":\"🌍\",\"escape\":\"\\u007d\"}]]]} \n"
      assert.deepStrictEqual(inputs(t, "c", Str.split(text, "")), [{ x: [[[{ emoji: "🌍", escape: "}" }]]] }])
      assert.deepStrictEqual(inputs(t, "empty", [" ", "{", "}", "\n"]), [{}])
    }))

  it.effect.prop("publishes generated objects only when complete, regardless of fragment sizes", {
    input: Schema.JsonObject,
    sizes: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 })))
  }, ({ input, sizes }) =>
    Effect.gen(function*() {
      const t = yield* make
      const value = yield* Schema.encodeEffect(Json)(input)
      let offset = 0
      for (const size of sizes) {
        if (offset + size >= value.length) break
        assert.deepStrictEqual(inputs(t, "valid", [Str.slice(value, offset, offset + size)]), [])
        offset += size
      }
      const expected = yield* Schema.decodeEffect(Json)(value)
      assert.deepStrictEqual(inputs(t, "valid", [Str.slice(value, offset)]), [expected])
    }))

  it.effect.prop("never accepts a generated object after an invalid prefix", {
    prefix: Schema.Literals(["}", "[}", "{\"a\":}", "null", "!", "\u00a0"]),
    input: Schema.JsonObject
  }, ({ prefix, input }) =>
    Effect.gen(function*() {
      const t = yield* make
      const value = yield* Schema.encodeEffect(Json)(input)
      assert.deepStrictEqual(inputs(t, "invalid", [prefix, value]), [])
    }))

  it.effect("a tool start supersedes an incomplete stream with its full arguments", () =>
    Effect.gen(function*() {
      const t = yield* make
      t.delta({
        message_type: "tool_call_message",
        id: "x",
        tool_call: { tool_call_id: "c", name: "Read", arguments: "{\"file_path\":\"par" }
      })
      const [started] = events(t.delta({
        message_type: "client_tool_start",
        tool_call_id: "c",
        tool_args: "{\"file_path\":\"final\"}"
      }))
      assert.deepStrictEqual(started?._tag === "ToolCall" && started.patch.rawInput, { file_path: "final" })
    }))

  it.effect("isolates interleaved calls and accepts snapshots after bad arguments", () =>
    Effect.gen(function*() {
      const t = yield* make
      assert.deepStrictEqual(inputs(t, "a", ["{\"x\":"]), [])
      assert.deepStrictEqual(inputs(t, "b", ["}", "{\"x\":2}"]), [])
      assert.deepStrictEqual(inputs(t, "a", ["1}"]), [{ x: 1 }])
      assert.deepStrictEqual(inputs(t, "a", ["}", "{}"]), [])
      const [start] = events(t.delta({ message_type: "client_tool_start", tool_call_id: "b", tool_args: "{\"x\":3}" }))
      assert.deepStrictEqual(start?._tag === "ToolCall" && start.patch.rawInput, { x: 3 })
      assert.deepStrictEqual(inputs(t, "b", ["{\"x\":4}"]), [])

      assert.deepStrictEqual(inputs(t, "c", ["{\"x\":}"]), [])
      const { request } = t.permission({
        subtype: "can_use_tool",
        tool_name: "test",
        input: { x: 5 },
        tool_call_id: "c"
      })
      assert.deepStrictEqual(request.toolCall.rawInput, { x: 5 })
      assert.deepStrictEqual(inputs(t, "c", ["{\"x\":6}"]), [])
    }))

  it.effect("keeps the last decoded input when a start snapshot is absent or malformed", () =>
    Effect.gen(function*() {
      const t = yield* make
      for (const id of ["absent", "malformed"]) {
        assert.deepStrictEqual(inputs(t, id, ["{\"x\":1}"]), [{ x: 1 }])
        const [start] = events(t.delta({
          message_type: "client_tool_start",
          tool_call_id: id,
          ...(id === "absent" ? {} : { tool_args: "{\"x\":" })
        }))
        assert.deepStrictEqual(start?._tag === "ToolCall" && start.patch.rawInput, { x: 1 })
        assert.deepStrictEqual(inputs(t, id, ["2}"]), [])
      }
    }))

  it.effect("drops late arguments after a result and clears unfinished streams at cancellation", () =>
    Effect.gen(function*() {
      const t = yield* make
      assert.deepStrictEqual(inputs(t, "done", ["{\"x\":"]), [])
      t.delta({
        message_type: "tool_return_message",
        id: "result",
        tool_call_id: "done",
        status: "success",
        tool_return: "ok"
      })
      assert.deepStrictEqual(inputs(t, "done", ["{\"x\":1}"]), [])
      assert.isFalse(t.isOpen("done"))
      assert.deepStrictEqual(inputs(t, "cancelled", ["{\"x\":"]), [])
      t.finishTurn("cancelled")
      assert.deepStrictEqual(inputs(t, "cancelled", ["{\"fresh\":true}"]), [{ fresh: true }])
    }))

  it.effect("completes tools with their output and status", () =>
    Effect.gen(function*() {
      const t = yield* make
      t.delta({
        message_type: "tool_call_message",
        id: "x",
        tool_call: { tool_call_id: "g", name: "Grep", arguments: "{\"pattern\":\"TODO\"}" }
      })
      const done = events(t.delta({
        message_type: "tool_return_message",
        id: "tool-return-g",
        tool_call_id: "g",
        status: "error",
        tool_return: "rg: not found"
      }))
      assert.deepStrictEqual(done, [{
        _tag: "ToolCall",
        patch: {
          toolCallId: "g",
          status: "failed",
          content: [{ _tag: "Content", content: { type: "text", text: "rg: not found" } }],
          rawOutput: "rg: not found"
        }
      }])
    }))

  it.effect("renders shell tools as terminals with live output", () =>
    Effect.gen(function*() {
      const t = yield* make
      t.delta({
        message_type: "tool_call_message",
        id: "x",
        tool_call: { tool_call_id: "b", name: "Bash", arguments: "{\"command\":\"ls\",\"description\":\"List\"}" }
      })
      const started = events(t.delta({ message_type: "client_tool_start", tool_call_id: "b" }))
      assert.deepStrictEqual(started[0], { _tag: "Terminal", terminalId: "b", command: "ls", cwd: "/work" })
      const live = events(t.delta({
        message_type: "tool_return_message",
        id: "synthetic-tool-return-stream-1",
        tool_call_id: "b",
        status: "success",
        tool_return: "a"
      }))
      assert.deepStrictEqual(live, [{ _tag: "Terminal", terminalId: "b", output: "a" }])
      const final = events(t.delta({
        message_type: "tool_return_message",
        id: "tool-return-b",
        tool_call_id: "b",
        status: "error",
        tool_return: "a\nExit code: 2"
      }))
      assert.deepStrictEqual(final[0], { _tag: "Terminal", terminalId: "b", output: "a\nExit code: 2", exitCode: 2 })
    }))

  it.effect("builds a plan from TaskCreate / TaskUpdate results", () =>
    Effect.gen(function*() {
      const t = yield* make
      const call = (id: string, name: string, args: unknown) =>
        t.delta({
          message_type: "tool_call_message",
          id,
          tool_call: { tool_call_id: id, name, arguments: encodeJson(args) }
        })
      const ret = (id: string, output: string) =>
        events(
          t.delta({
            message_type: "tool_return_message",
            id: `r-${id}`,
            tool_call_id: id,
            status: "success",
            tool_return: output
          })
        )
      call("t1", "TaskCreate", { subject: "Write docs", description: "" })
      const created = ret("t1", "Task #1 created successfully: Write docs")
      assert.deepStrictEqual(created.at(-1), {
        _tag: "Plan",
        planId: "plan",
        entries: [{ content: "Write docs", status: "pending", priority: "medium" }]
      })
      call("t2", "TaskUpdate", { taskId: "1", status: "completed" })
      const updated = ret("t2", "Updated")
      assert.deepStrictEqual(updated.at(-1), {
        _tag: "Plan",
        planId: "plan",
        entries: [{ content: "Write docs", status: "completed", priority: "medium" }]
      })
    }))

  it.effect("builds permission requests with Letta's suggestions and diffs", () =>
    Effect.gen(function*() {
      const t = yield* make
      const { request } = t.permission({
        subtype: "can_use_tool",
        tool_name: "Write",
        input: { file_path: "/work/new.txt", content: "x" },
        tool_call_id: "w",
        permission_suggestions: [{ id: "s", text: "Always" }],
        blocked_path: null
      })
      assert.strictEqual(request.title, "Write new.txt")
      assert.deepStrictEqual(Arr.map(request.options, (o) => o.optionId), ["allow", "always:s", "reject"])
      // Letta sent no hunks for this file: `hunks` is `undefined`, which `toEqual` ignores.
      expect(request.toolCall.content).toEqual([{ _tag: "Diff", path: "/work/new.txt", oldText: null, newText: "x" }])
    }))

  it.effect("strips system reminders and flags user echoes", () =>
    Effect.gen(function*() {
      const t = yield* make
      const [echo] = t.delta({
        message_type: "user_message",
        id: "u",
        otid: "client-1",
        content: [{ type: "text", text: "<system-reminder>\nenv\n</system-reminder>\nfix it" }]
      })
      assert.strictEqual(echo?._tag, "UserEcho")
      if (echo?._tag === "UserEcho") {
        assert.deepStrictEqual(echo.otid, Option.some("client-1"))
        assert.deepStrictEqual(echo.events, [{
          _tag: "UserMessageChunk",
          messageId: "client-1",
          content: { type: "text", text: "fix it" }
        }])
      }
    }))

  it.effect("drops the task notifications Letta injects as user messages, live and in history", () =>
    Effect.gen(function*() {
      const t = yield* make
      const notification = "<task-notification>\n<task-id>task_1</task-id>\n<summary>Agent finished</summary>\n" +
        "</task-notification>\nFull transcript available at: /tmp/task_1.log\n"
      assert.deepStrictEqual(t.delta({ message_type: "user_message", id: "u1", content: notification }), [])
      assert.deepStrictEqual(t.history({ message_type: "user_message", id: "u2", content: notification }), [])
      assert.deepStrictEqual(
        t.history({ message_type: "user_message", id: "u3", content: `${notification}and also this` }),
        [{
          _tag: "UserMessageChunk",
          messageId: "u3",
          content: { type: "text", text: "and also this" }
        }]
      )
    }))

  it.effect("reports which background subagents a delivered task notification covers", () =>
    Effect.gen(function*() {
      const t = yield* make
      // As Letta Code 0.34.15 delivers a subagent's report.
      const subagent = "<task-notification>\n<task-id>task_1</task-id>\n<status>completed</status>\n" +
        "<summary>Agent \"List directory\" completed</summary>\n<result>subagent_type=general-purpose " +
        "subagent_id=subagent-1792186857398-1 subagent_status=success agent_id=agent-local-6fd4 " +
        "conversation_id=default\n\na.txt b.txt</result>\n</task-notification>\n" +
        "Full transcript available at: /tmp/task_1.log"
      const shell = "<task-notification>\n<task-id>bash_2</task-id>\n<status>completed</status>\n" +
        "<summary>Background command \"build\" completed</summary>\n<result>$ make</result>\n</task-notification>"
      assert.deepStrictEqual(t.delta({ message_type: "user_message", id: "u1", content: `${subagent}\n${shell}` }), [
        { _tag: "SubagentsReported", subagentIds: ["subagent-1792186857398-1"] }
      ])
      assert.deepStrictEqual(t.delta({ message_type: "user_message", id: "u2", content: shell }), [])
      assert.deepStrictEqual(t.history({ message_type: "user_message", id: "u3", content: subagent }), [])
    }))

  it.effect("reports retries from either backend as warnings", () =>
    Effect.gen(function*() {
      const t = yield* make
      const notice = {
        _tag: "Notice",
        severity: "warning",
        title: "Retrying (attempt 1/3)",
        description: "503: overloaded"
      } as const
      assert.deepStrictEqual(
        t.delta({ message_type: "retry", id: "r1", message: "503: overloaded", attempt: 1, max_attempts: 3 }),
        [{ _tag: "Event", event: notice }]
      )
      // As Letta Code 0.34.15's local backend reports it.
      assert.deepStrictEqual(
        t.delta({
          message_type: "event_message",
          id: "letta-msg-1",
          event_type: "retry",
          event_data: { attempt: 1, max_attempts: 3, delay_ms: 1000, message: "503: overloaded" },
          run_id: "local-run-1"
        }),
        [{ _tag: "Event", event: notice }]
      )
      // Another lifecycle event is not output.
      assert.deepStrictEqual(
        t.delta({ message_type: "event_message", id: "e2", event_type: "heartbeat", event_data: {} }),
        []
      )
    }))

  it.effect("names the steps of a compaction, and leaves the ids and the reporting to the session", () =>
    Effect.gen(function*() {
      const t = yield* make
      const step = (delta: Record<string, unknown>) => t.delta(delta)
      assert.deepStrictEqual(
        step({ message_type: "event_message", id: "e2", event_type: "compaction", event_data: {} }),
        [{ _tag: "Compaction", step: { _tag: "Started" } }]
      )
      assert.deepStrictEqual(
        step({
          message_type: "event_message",
          id: "letta-msg-7",
          event_type: "compaction",
          event_data: { trigger: "context_window_limit" },
          run_id: "local-run-4",
          seq_id: 1
        }),
        [{ _tag: "Compaction", step: { _tag: "Started" } }]
      )
      // The stats are estimates of the messages alone: no usage comes of them.
      assert.deepStrictEqual(
        step({
          message_type: "summary_message",
          id: "letta-msg-8",
          summary: "Earlier, the user asked for a listing.",
          compaction_stats: { context_tokens_before: 12335, context_tokens_after: 6017, context_window: 40000 }
        }),
        [{
          _tag: "Compaction",
          step: { _tag: "Summarized", summary: Option.some("Earlier, the user asked for a listing.") }
        }]
      )
      assert.deepStrictEqual(step({ message_type: "summary_message", id: "s2" }), [
        { _tag: "Compaction", step: { _tag: "Summarized", summary: Option.none() } }
      ])
      assert.deepStrictEqual(step({ message_type: "slash_command_start", command_id: "compact", input: "/compact" }), [
        { _tag: "Compaction", step: { _tag: "CommandStarted" } }
      ])
      assert.deepStrictEqual(step({ message_type: "slash_command_start", command_id: "init" }), [])
      assert.deepStrictEqual(
        step({ message_type: "slash_command_end", command_id: "compact", output: "Failed", success: false }),
        [
          { _tag: "Compaction", step: { _tag: "CommandEnded", success: false, output: Option.some("Failed") } },
          {
            _tag: "Event",
            event: {
              _tag: "AgentMessageChunk",
              messageId: "command-compact",
              content: { type: "text", text: "Failed" }
            }
          }
        ]
      )
      // A stored summary row is the compaction it records, under an id made from the row's (issue #32).
      assert.deepStrictEqual(t.history({ message_type: "summary_message", id: "s3", summary: "Earlier." }), [{
        _tag: "Compaction",
        compactionId: "compaction-s3",
        status: "completed",
        summary: [{ type: "text", text: "Earlier." }]
      }])
      assert.deepStrictEqual(t.history({ message_type: "summary_message", summary: "No id." }), [])
    }))

  it.effect("closes open tool calls when a turn ends", () =>
    Effect.gen(function*() {
      const t = yield* make
      t.delta({
        message_type: "tool_call_message",
        id: "x",
        tool_call: { tool_call_id: "open", name: "Glob", arguments: "{\"pattern\":\"*.ts\"}" }
      })
      assert.deepStrictEqual(t.finishTurn("cancelled"), [{
        _tag: "ToolCall",
        patch: { toolCallId: "open", status: "cancelled" }
      }])
      assert.deepStrictEqual(t.finishTurn("end_turn"), [])
    }))

  it.effect("ends a replay by cancelling the calls without a result, except the ones a running turn has", () =>
    Effect.gen(function*() {
      const t = yield* make
      const call = (id: string) => ({
        message_type: "approval_request_message",
        id: `row-${id}`,
        tool_call: { tool_call_id: id, name: "Glob", arguments: "{\"pattern\":\"*.ts\"}" }
      })
      t.history(call("done"))
      t.history({
        message_type: "tool_return_message",
        id: "r",
        tool_call_id: "done",
        status: "success",
        tool_return: ""
      })
      t.history(call("cut-off"))
      t.history(call("live"))
      assert.isFalse(t.isOpen("done"))
      assert.isTrue(t.isOpen("cut-off"))
      assert.isFalse(t.isOpen("unknown"))
      // Never `completed` or `failed`: the rows do not say whether the tool ran.
      assert.deepStrictEqual(t.finishReplay((id) => id === "live"), [{
        _tag: "ToolCall",
        patch: {
          toolCallId: "cut-off",
          status: "cancelled",
          content: [{ _tag: "Content", content: { type: "text", text: Translator.NO_STORED_RESULT } }]
        }
      }])
      assert.isFalse(t.isOpen("cut-off"))
      assert.deepStrictEqual(t.finishReplay(() => false), [])
    }))

  it.effect("reports usage against the context window", () =>
    Effect.gen(function*() {
      const t = yield* make
      assert.deepStrictEqual(events(t.delta({ message_type: "usage_statistics", context_tokens: 5000 })), [
        { _tag: "Usage", used: 5000, size: 100_000 }
      ])
    }))
})
