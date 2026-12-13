/**
 * Letta frames and stream deltas lacp drops are logged at debug: once per type
 * per session, by type and top-level key names, and never with a value.
 */
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Logger, pipe, References, String as Str } from "effect"
import { idle, setupV2, text } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

interface Line {
  readonly level: string
  readonly message: string
  readonly annotations: Readonly<Record<string, unknown>>
}

/** Runs `body` with every log line at debug and above collected in `lines` instead of printed. */
const logged = <A, E, R>(body: (lines: ReadonlyArray<Line>) => Effect.Effect<A, E, R>) => {
  const lines: Array<Line> = []
  const collect = Logger.make<unknown, void>(({ fiber, logLevel, message }) => {
    lines.push({
      level: logLevel,
      message: pipe(
        Arr.isArray(message) ? message : [message],
        Arr.map((part) => String(part)),
        Arr.join(" ")
      ),
      annotations: fiber.getRef(References.CurrentLogAnnotations)
    })
  })
  return body(lines).pipe(
    Effect.provide(Logger.layer([collect])),
    Effect.provideService(References.MinimumLogLevel, "Debug")
  )
}

/** The lines about dropped frames and deltas. */
const dropped = (lines: ReadonlyArray<Line>) =>
  Arr.filter(lines, (line) => Str.startsWith(line.message, "Dropped a Letta"))

const envelope = (conversation: string) => ({ runtime: Fake.runtime(conversation), event_seq: 5 })

/** Prompts, lets `during` emit frames, then ends the turn: by then the frame fiber has handled them all. */
const turn = (during: (fake: Fake.FakeLetta, conversation: string) => Effect.Effect<void>) =>
  Effect.gen(function*() {
    const fake = yield* Fake.make
    const { client, sessionId } = yield* setupV2(fake)
    yield* client.request("session/prompt", { sessionId, prompt: text("hello") })
    const conversation = yield* fake.conversation
    yield* during(fake, conversation)
    yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-1" }))
    yield* client.update(idle)
    return sessionId
  })

describe("unrecognized Letta frames", () => {
  it.live("logs an unknown frame type and an unknown delta message_type once each, without values", () =>
    logged((lines) =>
      Effect.gen(function*() {
        const sessionId = yield* turn((fake, conversation) =>
          Effect.gen(function*() {
            const sync = { type: "update_memory_sync", ...envelope(conversation), note: "the secret plan" }
            const mystery = Fake.delta(conversation, { message_type: "mystery_message", id: "m-1", body: "hunter2" })
            yield* fake.emit(sync)
            yield* fake.emit(mystery)
            yield* fake.emit(sync)
            yield* fake.emit(mystery)
            yield* fake.emit({ type: "update_billing", ...envelope(conversation), plan: "the secret plan" })
          })
        )

        const noted = dropped(lines)
        assert.deepStrictEqual(Arr.map(noted, (line) => line.message), [
          "Dropped a Letta frame of the unrecognized type \"update_memory_sync\" (keys: event_seq, note, runtime, type)",
          "Dropped a Letta delta of the unrecognized message_type \"mystery_message\" (keys: body, id, message_type)",
          "Dropped a Letta frame of the unrecognized type \"update_billing\" (keys: event_seq, plan, runtime, type)"
        ])
        assert.isTrue(Arr.every(noted, (line) => line.level === "Debug" && line.annotations["session"] === sessionId))
        assert.isFalse(
          Arr.some(lines, (line) => Str.includes(line.message, "secret plan") || Str.includes(line.message, "hunter2"))
        )
      })
    ))

  it.live("says when a frame or delta of a known type did not decode", () =>
    logged((lines) =>
      Effect.gen(function*() {
        yield* turn((fake, conversation) =>
          Effect.gen(function*() {
            // A `turn_finished` without its stop reason, and an assistant message without its id.
            yield* fake.emit({ type: "turn_finished", ...envelope(conversation), error: "the secret plan" })
            yield* fake.emit(Fake.delta(conversation, { message_type: "assistant_message", content: "hunter2" }))
            yield* fake.emit(Fake.delta(conversation, { content: "hunter2" }))
          })
        )

        assert.deepStrictEqual(Arr.map(dropped(lines), (line) => line.message), [
          "Dropped a Letta frame of the known type \"turn_finished\" that did not decode " +
          "(keys: error, event_seq, runtime, type)",
          "Dropped a Letta delta of the known message_type \"assistant_message\" that did not decode " +
          "(keys: content, message_type)",
          "Dropped a Letta delta without a message_type (keys: content)"
        ])
        assert.isFalse(
          Arr.some(lines, (line) => Str.includes(line.message, "secret plan") || Str.includes(line.message, "hunter2"))
        )
      })
    ))

  it.live("logs nothing for the frames and deltas lacp knows", () =>
    logged((lines) =>
      Effect.gen(function*() {
        yield* turn((fake, conversation) =>
          Effect.gen(function*() {
            yield* fake.emit(Fake.deviceStatus(conversation))
            yield* fake.emit(Fake.subagents(conversation, []))
            yield* fake.emit(Fake.queue(conversation, []))
            yield* fake.emit(
              Fake.delta(conversation, { message_type: "assistant_message", id: "a-1", content: "Hi", run_id: "run-1" })
            )
            yield* fake.emit(Fake.delta(conversation, { message_type: "usage_statistics", total_tokens: 10 }))
          })
        )
        assert.isAbove(lines.length, 0)
        assert.deepStrictEqual(dropped(lines), [])
      })
    ))
})
