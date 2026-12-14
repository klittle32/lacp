/**
 * Letta's context compactions as ACP v2 `compaction_update` upserts (issue #11).
 *
 * The automatic cases replay the frames a real Letta Code sent
 * (`fixtures/compaction-frames.json`, see `compaction-frames.test.ts`); the
 * others reuse its two compaction deltas with different timing.
 *
 * What holds in every case: a compaction is only reported between a turn's
 * `running` and its `idle`, each reported one reaches a final status before
 * that `idle`, every update carries a status, and no id is used twice.
 */
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import {
  Array as Arr,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Logger,
  Option,
  Path,
  pipe,
  References,
  Schema,
  String as Str
} from "effect"
import { idle, isInput, setupV1, setupV2, type TestClient, text } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

const Fixture = Schema.fromJsonString(Schema.Array(Schema.Struct({ direction: Schema.String, frame: Schema.Any })))

interface Captured {
  readonly direction: string
  readonly frame: any
}

/** The fixture's two exchanges, and the deltas of its automatic compaction. */
const fixture = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = yield* path.fromFileUrl(new URL("./fixtures/compaction-frames.json", import.meta.url))
  const frames: ReadonlyArray<Captured> = yield* Schema.decodeEffect(Fixture)(yield* fs.readFileString(file))
  const command = Option.getOrThrow(Arr.findFirstIndex(frames, (f) => f.frame.type === "execute_command"))
  const delta = (messageType: string): Record<string, unknown> =>
    pipe(
      Arr.findFirst(frames, (f) => f.frame.type === "stream_delta" && f.frame.delta.message_type === messageType),
      Option.getOrThrow
    ).frame.delta
  return {
    automatic: Arr.take(frames, command),
    manual: Arr.drop(frames, command),
    event: delta("event_message"),
    summary: delta("summary_message")
  }
}).pipe(Effect.provide(NodeServices.layer))

const isCompaction = (messageType: string) => messageType === "event_message" || messageType === "summary_message"

/** Sends the session what Letta sent on its own: FakeLetta answers lacp's commands, so captured replies stay out. */
const play = (fake: Fake.FakeLetta, conversation: string, frames: ReadonlyArray<Captured>) =>
  Effect.forEach(
    Arr.filter(frames, (f) => f.direction === "received" && f.frame.request_id === undefined),
    (f) => fake.emit(Fake.captured(conversation, f.frame)),
    { discard: true }
  )

const compactions = (updates: ReadonlyArray<any>) => Arr.filter(updates, (u) => u.sessionUpdate === "compaction_update")

const isCompactionUpdate = (status: string) => (u: any) =>
  u.sessionUpdate === "compaction_update" && u.status === status

const running = (u: any) => u.sessionUpdate === "state_update" && u.state === "running"

/** Updates about the session's setup, which Letta's device status can cause at any time. */
const ofSetup = (u: any) =>
  u.sessionUpdate === "available_commands_update" || u.sessionUpdate === "config_option_update" ||
  u.sessionUpdate === "current_mode_update"

/** The kinds of the updates from the turn's `running` to its `idle`, with each compaction's status. */
const turnShape = (updates: ReadonlyArray<any>) => {
  const from = Option.getOrThrow(Arr.findFirstIndex(updates, running))
  const to = Option.getOrThrow(Arr.findFirstIndex(updates, idle))
  return Arr.map(
    Arr.filter(updates.slice(from, to + 1), (u) => !ofSetup(u)),
    (u): string =>
      u.sessionUpdate === "compaction_update"
        ? `compaction:${u.status}`
        : u.sessionUpdate === "state_update"
        ? u.state
        : u.sessionUpdate
  )
}

/** A v2 session with a prompt accepted and its turn running. */
const prompted = Effect.gen(function*() {
  const fake = yield* Fake.make
  const { client, sessionId } = yield* setupV2(fake)
  yield* client.request("session/prompt", { sessionId, prompt: text("hello") })
  const conversation = yield* fake.conversation
  yield* client.update(running)
  return { fake, client, sessionId, conversation }
})

const reply = (conversation: string, id: string) =>
  Fake.delta(conversation, { message_type: "assistant_message", id, content: "Done.", run_id: "local-run-4" })

/** Everything the client was sent, once a turn's `idle` at or after `from` is among it. */
const ended = (client: TestClient, from = 0) =>
  Effect.gen(function*() {
    yield* client.update(idle, from)
    // The recorded updates trail the messages by a step; a round trip lets them catch up.
    yield* client.dispatched
    return yield* client.updates
  })

/** Ends the turn and returns everything the client was sent. */
const finish = (fake: Fake.FakeLetta, client: TestClient, conversation: string, from = 0) =>
  fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "local-run-4" })).pipe(
    Effect.andThen(ended(client, from))
  )

/** Runs `body` with every log line at debug and above collected instead of printed. */
const logged = <A, E, R>(body: (lines: ReadonlyArray<string>) => Effect.Effect<A, E, R>) => {
  const lines: Array<string> = []
  const collect = Logger.make<unknown, void>(({ message }) => {
    lines.push(pipe(Arr.isArray(message) ? message : [message], Arr.map((part) => String(part)), Arr.join(" ")))
  })
  return body(lines).pipe(
    Effect.provide(Logger.layer([collect])),
    Effect.provideService(References.MinimumLogLevel, "Debug")
  )
}

describe("compaction updates", () => {
  it.live("an automatic compaction is opened and completed inside its turn, with Letta's summary", () =>
    Effect.gen(function*() {
      const { automatic } = yield* fixture
      const { client, conversation, fake } = yield* prompted
      yield* play(fake, conversation, automatic)
      const updates = yield* ended(client)

      const [opened, completed, ...rest] = compactions(updates)
      assert.deepStrictEqual(rest, [])
      // The exact wire shapes: only the id and the status, then the status and the whole summary.
      assert.deepStrictEqual(opened, {
        sessionUpdate: "compaction_update",
        compactionId: opened.compactionId,
        status: "in_progress"
      })
      assert.deepStrictEqual(completed, {
        sessionUpdate: "compaction_update",
        compactionId: opened.compactionId,
        status: "completed",
        summary: [{ type: "text", text: "<redacted>" }]
      })
      assert.match(opened.compactionId, /^compaction-[0-9a-f-]{36}$/)

      // Between the turn's `running` and its `idle`, where Letta sent them: after the echo, before the reply.
      assert.deepStrictEqual(turnShape(updates), [
        "running",
        "user_message_chunk",
        "compaction:in_progress",
        "compaction:completed",
        "agent_message_chunk",
        "usage_update",
        "idle"
      ])
      assert.isFalse(Arr.some(updates, (u) => u.sessionUpdate === "compaction_summary_chunk"))
    }))

  it.live("the token counts of compaction_stats never become a usage update", () =>
    Effect.gen(function*() {
      const { automatic, summary } = yield* fixture
      const { client, conversation, fake } = yield* prompted
      yield* play(fake, conversation, automatic)
      const updates = yield* ended(client)
      const stats = summary["compaction_stats"] as Record<string, number>
      assert.deepStrictEqual(
        [stats["context_tokens_before"], stats["context_tokens_after"], stats["context_window"]],
        [12335, 6017, 40000]
      )
      // The only usage is what Letta reported for the model request: 27,166 of the model's window.
      assert.deepStrictEqual(
        pipe(updates, Arr.filter((u) => u.sessionUpdate === "usage_update"), Arr.map((u) => [u.used, u.size])),
        [[27166, 200_000]]
      )
    }))

  it.live("a compaction that takes a while stays in progress until its summary arrives", () =>
    Effect.gen(function*() {
      const { event, summary } = yield* fixture
      const { client, conversation, fake } = yield* prompted
      yield* fake.emit(Fake.delta(conversation, event))
      const opened = yield* client.update(isCompactionUpdate("in_progress"))
      // Letta Cloud may announce the compaction before it summarizes: nothing ends it meanwhile.
      yield* Effect.sleep("150 millis")
      assert.deepStrictEqual(Arr.map(compactions(yield* client.updates), (u) => u.status), ["in_progress"])

      yield* fake.emit(Fake.delta(conversation, summary))
      const completed = yield* client.update(isCompactionUpdate("completed"))
      assert.strictEqual(completed.compactionId, opened.compactionId)
      yield* fake.emit(reply(conversation, "ui-msg-9"))
      assert.deepStrictEqual(turnShape(yield* finish(fake, client, conversation)), [
        "running",
        "compaction:in_progress",
        "compaction:completed",
        "agent_message_chunk",
        "idle"
      ])
    }))

  it.live("a compaction with no summary by the end of the turn is failed before the idle", () =>
    Effect.gen(function*() {
      const { event } = yield* fixture
      const { client, conversation, fake } = yield* prompted
      yield* fake.emit(Fake.delta(conversation, event))
      yield* fake.emit(reply(conversation, "ui-msg-9"))
      const updates = yield* finish(fake, client, conversation)

      assert.deepStrictEqual(turnShape(updates), [
        "running",
        "compaction:in_progress",
        "agent_message_chunk",
        "compaction:failed",
        "idle"
      ])
      const [opened, failed] = compactions(updates)
      assert.strictEqual(failed.compactionId, opened.compactionId)
      assert.strictEqual(failed.error, "The turn ended before Letta Code reported the result of the compaction.")
      assert.isUndefined(failed.summary)
      // The turn itself ended as Letta said.
      assert.strictEqual(Option.getOrThrow(Arr.findFirst(updates, idle)).stopReason, "end_turn")
    }))

  it.live("a compaction in progress when the turn is cancelled is cancelled before the idle", () =>
    Effect.gen(function*() {
      const { event, summary } = yield* fixture
      const { client, conversation, fake, sessionId } = yield* prompted
      yield* fake.emit(Fake.delta(conversation, event))
      yield* client.update(isCompactionUpdate("in_progress"))
      yield* client.notify("session/cancel", { sessionId })
      const updates = yield* ended(client)
      assert.strictEqual(Option.getOrThrow(Arr.findFirst(updates, idle)).stopReason, "cancelled")
      assert.deepStrictEqual(turnShape(updates), ["running", "compaction:in_progress", "compaction:cancelled", "idle"])
      const [opened, cancelled] = compactions(updates)
      assert.strictEqual(cancelled.compactionId, opened.compactionId)
      assert.isUndefined(cancelled.error)

      // The summary of the abandoned run arrives late: the turn is over, so it reports nothing.
      yield* fake.emit(Fake.delta(conversation, summary))
      yield* client.dispatched
      yield* Effect.sleep("50 millis")
      assert.strictEqual(compactions(yield* client.updates).length, 2)
    }))

  it.live("a summary Letta did not announce is one completed compaction", () =>
    Effect.gen(function*() {
      const { summary } = yield* fixture
      const { client, conversation, fake } = yield* prompted
      yield* fake.emit(Fake.delta(conversation, summary))
      const updates = yield* finish(fake, client, conversation)
      assert.deepStrictEqual(turnShape(updates), ["running", "compaction:completed", "idle"])
      assert.deepStrictEqual(compactions(updates)[0].summary, [{ type: "text", text: "<redacted>" }])
    }))

  it.live("a summary without text completes the compaction without a summary", () =>
    Effect.gen(function*() {
      const { event } = yield* fixture
      const { client, conversation, fake } = yield* prompted
      yield* fake.emit(Fake.delta(conversation, event))
      yield* fake.emit(Fake.delta(conversation, { message_type: "summary_message", id: "letta-msg-8", summary: "" }))
      const completed = Option.getOrThrow(Arr.last(compactions(yield* finish(fake, client, conversation))))
      assert.deepStrictEqual(completed, {
        sessionUpdate: "compaction_update",
        compactionId: completed.compactionId,
        status: "completed"
      })
    }))

  it.live("two compactions in one turn have different ids, and a second event opens nothing twice", () =>
    Effect.gen(function*() {
      const { event, summary } = yield* fixture
      const { client, conversation, fake } = yield* prompted
      yield* fake.emit(Fake.delta(conversation, event))
      // The same compaction announced again: still one.
      yield* fake.emit(Fake.delta(conversation, event))
      yield* fake.emit(Fake.delta(conversation, summary))
      yield* fake.emit(Fake.delta(conversation, event))
      yield* fake.emit(Fake.delta(conversation, summary))
      const updates = yield* finish(fake, client, conversation)
      assert.deepStrictEqual(turnShape(updates), [
        "running",
        "compaction:in_progress",
        "compaction:completed",
        "compaction:in_progress",
        "compaction:completed",
        "idle"
      ])
      const [a1, a2, b1, b2] = Arr.map(compactions(updates), (u) => u.compactionId as string)
      assert.strictEqual(a1, a2)
      assert.strictEqual(b1, b2)
      assert.notStrictEqual(a1, b1)
    }))

  it.live("a compaction in the next turn gets a new id", () =>
    Effect.gen(function*() {
      const { summary } = yield* fixture
      const { client, conversation, fake, sessionId } = yield* prompted
      yield* fake.emit(Fake.delta(conversation, summary))
      const from = (yield* finish(fake, client, conversation)).length
      yield* client.request("session/prompt", { sessionId, prompt: text("again") })
      yield* client.update(running, from)
      yield* fake.emit(Fake.delta(conversation, summary))
      const ids = Arr.map(compactions(yield* finish(fake, client, conversation, from)), (u) => u.compactionId as string)
      assert.strictEqual(ids.length, 2)
      assert.strictEqual(new Set(ids).size, 2)
    }))

  it.live("a compaction Letta reports while the session is idle reaches the client as nothing", () =>
    logged((lines) =>
      Effect.gen(function*() {
        const { event, summary } = yield* fixture
        const { client, conversation, fake } = yield* prompted
        const before = (yield* finish(fake, client, conversation)).length

        // Another controller's compaction, Letta's background work, or a turn's late frames.
        yield* fake.emit(Fake.delta(conversation, event))
        yield* fake.emit(Fake.delta(conversation, summary))
        yield* fake.emit(Fake.delta(conversation, { message_type: "slash_command_start", command_id: "compact" }))
        yield* fake.emit(
          Fake.delta(conversation, { message_type: "slash_command_end", command_id: "compact", success: true })
        )
        // A frame lacp does answer, to know the ones before it were handled. Its command list is one no
        // other device status of the session has, so a late first status is not taken for it.
        yield* fake.emit(Fake.deviceStatus(conversation, { supported_commands: ["doctor"], mod_commands: [] }))
        yield* client.update(
          (u) =>
            u.sessionUpdate === "available_commands_update" && u.availableCommands.length === 1 &&
            u.availableCommands[0].name === "doctor",
          before
        )
        yield* client.dispatched

        const after = (yield* client.updates).slice(before)
        // Letta's first device status of the session may still be on its way: only setup updates may show.
        assert.deepStrictEqual(Arr.filter(after, (u) => !ofSetup(u)), [])
        assert.deepStrictEqual(
          Arr.filter(lines, Str.includes("compaction")),
          [
            "Dropped a Letta compaction report (Started): no turn is running",
            "Dropped a Letta compaction report (Summarized): no turn is running",
            "Dropped a Letta compaction report (CommandStarted): no turn is running",
            "Dropped a Letta compaction report (CommandEnded): no turn is running"
          ]
        )
      })
    ))

  it.live("a compaction left open when Letta's turn ends is failed then, though background work keeps the turn open", () =>
    Effect.gen(function*() {
      const { event } = yield* fixture
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake, { backgroundGrace: Duration.millis(100) })
      yield* client.request("session/prompt", { sessionId, prompt: text("hello") })
      const conversation = yield* fake.conversation
      yield* fake.emit(Fake.delta(conversation, event))
      yield* fake.emit(Fake.subagents(conversation, [{ id: "worker", status: "running" }]))
      yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "local-run-4" }))
      // The client's turn waits for the worker, but the run that was compacting is over.
      yield* client.update(isCompactionUpdate("failed"))
      yield* client.dispatched
      assert.isFalse(Arr.some(yield* client.updates, idle))

      yield* fake.emit(Fake.subagents(conversation, []))
      assert.deepStrictEqual(turnShape(yield* ended(client)), [
        "running",
        "compaction:in_progress",
        "compaction:failed",
        "idle"
      ])
    }))

  it.live("a compaction reported before Letta acknowledges the prompt still follows the turn's running", () =>
    Effect.gen(function*() {
      const { event, summary } = yield* fixture
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      const gate = yield* fake.gate("input")
      const prompt = yield* client.request("session/prompt", { sessionId, prompt: text("hello") }).pipe(
        Effect.forkChild
      )
      yield* gate.entered
      const conversation = yield* fake.conversation
      yield* fake.emit(Fake.delta(conversation, event))
      yield* fake.emit(Fake.delta(conversation, summary))
      yield* client.update(isCompactionUpdate("completed"))
      yield* gate.open
      yield* Fiber.join(prompt)
      assert.deepStrictEqual(turnShape(yield* finish(fake, client, conversation)), [
        "running",
        "compaction:in_progress",
        "compaction:completed",
        "user_message",
        "idle"
      ])
    }))

  it.live("a compaction in a subagent's stream is not the session's", () =>
    Effect.gen(function*() {
      const { event, summary } = yield* fixture
      const { client, conversation, fake } = yield* prompted
      yield* fake.emit({ ...Fake.delta(conversation, event), subagent_id: "sub-1" })
      yield* fake.emit({ ...Fake.delta(conversation, summary), subagent_id: "sub-1" })
      assert.deepStrictEqual(compactions(yield* finish(fake, client, conversation)), [])
    }))

  it.live("/compact reports its compaction from the command's start to its answer", () =>
    Effect.gen(function*() {
      const { manual } = yield* fixture
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      // A first turn gives the session its conversation.
      yield* client.request("session/prompt", { sessionId, prompt: text("hello") })
      const conversation = yield* fake.conversation
      const from = (yield* finish(fake, client, conversation)).length

      // Letta sends the command's start and end as deltas, then answers the call.
      yield* fake.on("execute_command", () =>
        play(fake, conversation, manual).pipe(
          Effect.andThen(Effect.sleep("20 millis")),
          Effect.as({ success: true, output: "Compacted the conversation." })
        ))
      yield* client.request("session/prompt", { sessionId, prompt: text("/compact") })
      const updates = (yield* ended(client, from)).slice(from)

      assert.deepStrictEqual(turnShape(updates), [
        "running",
        "compaction:in_progress",
        "compaction:completed",
        "agent_message_chunk",
        "idle"
      ])
      const [opened, completed] = compactions(updates)
      assert.deepStrictEqual(opened, {
        sessionUpdate: "compaction_update",
        compactionId: opened.compactionId,
        status: "in_progress"
      })
      // The command's answer is not a summary of the conversation: it stays the agent's message.
      assert.deepStrictEqual(completed, {
        sessionUpdate: "compaction_update",
        compactionId: opened.compactionId,
        status: "completed"
      })
      const message = Option.getOrThrow(Arr.findFirst(updates, (u) => u.sessionUpdate === "agent_message_chunk"))
      assert.strictEqual(message.content.text, "Compacted the conversation.")
      assert.strictEqual(Option.getOrThrow(Arr.findFirst(updates, idle)).stopReason, "end_turn")
    }))

  it.live("a /compact that fails reports a failed compaction with Letta's error", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* fake.on("execute_command", () => ({ success: false, error: "Nothing to compact" }))
      yield* client.request("session/prompt", { sessionId, prompt: text("/compact") })
      const updates = yield* ended(client)

      assert.deepStrictEqual(turnShape(updates), [
        "running",
        "compaction:in_progress",
        "compaction:failed",
        "agent_message_chunk",
        "idle"
      ])
      const [opened, failed] = compactions(updates)
      assert.deepStrictEqual(failed, {
        sessionUpdate: "compaction_update",
        compactionId: opened.compactionId,
        status: "failed",
        error: "Nothing to compact"
      })
      assert.strictEqual(Option.getOrThrow(Arr.findFirst(updates, idle)).stopReason, "error")
    }))

  it.live("a cancelled /compact reports a cancelled compaction", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* fake.on("execute_command", () => Effect.never)
      yield* client.request("session/prompt", { sessionId, prompt: text("/compact") })
      yield* client.update(isCompactionUpdate("in_progress"))
      yield* client.notify("session/cancel", { sessionId })
      assert.deepStrictEqual(turnShape(yield* ended(client)), [
        "running",
        "compaction:in_progress",
        "compaction:cancelled",
        "idle"
      ])
    }))

  it.live("another slash command reports no compaction", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* client.request("session/prompt", { sessionId, prompt: text("/init") })
      assert.deepStrictEqual(compactions(yield* ended(client)), [])
    }))

  it.live("ACP v1 has no compaction update: a v1 client gets the turn as it would without the compaction", () =>
    Effect.gen(function*() {
      const { automatic } = yield* fixture
      const turn = (frames: ReadonlyArray<Captured>) =>
        Effect.gen(function*() {
          const fake = yield* Fake.make
          const { client, sessionId } = yield* setupV1(fake)
          const answer = yield* client.request("session/prompt", { sessionId, prompt: text("hello") }).pipe(
            Effect.forkChild
          )
          yield* fake.waitFor(isInput)
          yield* play(fake, yield* fake.conversation, frames)
          const response = yield* Fiber.join(answer)
          return { response, updates: Arr.filter(yield* client.updates, (u) => !ofSetup(u)) }
        })
      const without = Arr.filter(
        automatic,
        (f) => !(f.frame.type === "stream_delta" && isCompaction(f.frame.delta.message_type))
      )
      assert.strictEqual(automatic.length - without.length, 2)

      const compacted = yield* turn(automatic)
      const plain = yield* turn(without)
      assert.strictEqual(compacted.response.result.stopReason, "end_turn")
      assert.deepStrictEqual(compacted.updates, plain.updates)
      assert.deepStrictEqual(
        Arr.dedupe(Arr.map(compacted.updates, (u) => u.sessionUpdate as string)),
        ["user_message_chunk", "agent_message_chunk", "usage_update"]
      )
    }))

  it.live("ACP v1: /compact answers with the command's text, as before", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV1(fake)
      const response = yield* client.request("session/prompt", { sessionId, prompt: text("/compact") })
      assert.strictEqual(response.result.stopReason, "end_turn")
      const updates = Arr.filter(yield* client.updates, (u) => !ofSetup(u))
      assert.deepStrictEqual(Arr.map(updates, (u) => [u.sessionUpdate, u.content?.text]), [
        ["agent_message_chunk", "Compacted."]
      ])
    }))
})
