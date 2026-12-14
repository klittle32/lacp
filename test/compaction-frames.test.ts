/**
 * What Letta Code sends when it compacts a conversation, for issue #11.
 *
 * `fixtures/compaction-frames.json` was captured from Letta Code 0.34.98 on
 * the local backend (`npm run capture:frames`), with a scripted model whose
 * context window is 40,000 tokens and the default `sliding_window` mode. It
 * holds two exchanges of one conversation:
 *
 * 1. A prompt that crossed the compaction threshold. Letta Code summarized,
 *    then sent one `event_message` (`event_type: "compaction"`) and one
 *    `summary_message` together, and only then the model's reply. Nothing
 *    marks the start: both deltas arrive after the summary exists.
 * 2. A manual `/compact`. It is a `slash_command_start` and a
 *    `slash_command_end` around the `execute_command` reply, with no
 *    `event_message` and no `summary_message`.
 */
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, FileSystem, Option, Path, pipe, Schema } from "effect"
import { idle, setupV2, text } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

const Fixture = Schema.fromJsonString(Schema.Array(Schema.Struct({ direction: Schema.String, frame: Schema.Any })))

/** The two exchanges of the fixture: the prompt that compacted, and the `/compact` command. */
const exchanges = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = yield* path.fromFileUrl(new URL("./fixtures/compaction-frames.json", import.meta.url))
  const frames = yield* Schema.decodeEffect(Fixture)(yield* fs.readFileString(file))
  const command = Option.getOrThrow(Arr.findFirstIndex(frames, (f) => f.frame.type === "execute_command"))
  return { automatic: Arr.take(frames, command), manual: Arr.drop(frames, command) }
}).pipe(Effect.provide(NodeServices.layer))

/** The `message_type` of each stream delta, in order. */
const deltaTypes = (frames: ReadonlyArray<{ readonly frame: any }>) =>
  pipe(
    frames,
    Arr.filter((f) => f.frame.type === "stream_delta"),
    Arr.map((f): string => f.frame.delta.message_type)
  )

const delta = (frames: ReadonlyArray<{ readonly frame: any }>, messageType: string) =>
  pipe(
    Arr.findFirst(frames, (f) => f.frame.type === "stream_delta" && f.frame.delta.message_type === messageType),
    Option.getOrThrow
  ).frame.delta

describe("captured compaction frames", () => {
  it.effect("an automatic compaction is an event and a summary, sent together before the reply", () =>
    Effect.gen(function*() {
      const { automatic } = yield* exchanges
      assert.deepStrictEqual(deltaTypes(automatic), [
        "user_message",
        "event_message",
        "summary_message",
        "assistant_message",
        "usage_statistics",
        "stop_reason"
      ])

      const event = delta(automatic, "event_message")
      assert.strictEqual(event.event_type, "compaction")
      assert.deepStrictEqual(event.event_data, { trigger: "context_window_limit" })

      const summary = delta(automatic, "summary_message")
      assert.isString(summary.summary)
      assert.deepStrictEqual(summary.compaction_stats, {
        trigger: "context_window_limit",
        context_tokens_before: 12335,
        context_tokens_after: 6017,
        context_window: 40000,
        messages_count_before: 7,
        messages_count_after: 5,
        summary_source: "transcript"
      })

      // Both belong to the run of the prompt, and neither id is a stored message id (`ui-msg-N`).
      const reply = delta(automatic, "assistant_message")
      assert.strictEqual(event.run_id, reply.run_id)
      assert.strictEqual(summary.run_id, reply.run_id)
      assert.strictEqual(event.id, "letta-msg-7")
      assert.strictEqual(summary.id, "letta-msg-8")
      assert.strictEqual(reply.id, "ui-msg-9")

      // The usage that follows counts the whole request (system prompt and tools included), not only the messages.
      assert.strictEqual(delta(automatic, "usage_statistics").context_tokens, 27166)
    }))

  it.effect("a manual /compact is a slash command start and end, without an event or a summary", () =>
    Effect.gen(function*() {
      const { manual } = yield* exchanges
      assert.deepStrictEqual(Arr.map(manual, (f) => `${f.direction} ${f.frame.type}`), [
        "sent execute_command",
        "received stream_delta",
        "received stream_delta",
        "received execute_command_response"
      ])
      assert.deepStrictEqual(deltaTypes(manual), ["slash_command_start", "slash_command_end"])
      const end = delta(manual, "slash_command_end")
      assert.strictEqual(end.command_id, "compact")
      assert.isTrue(end.success)
      assert.isString(end.output)
    }))

  it.live("the turn of an automatic compaction replays through FakeLetta and ends", () =>
    Effect.gen(function*() {
      const { automatic } = yield* exchanges
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* client.request("session/prompt", { sessionId, prompt: text("hello") })
      const conversation = yield* fake.conversation
      // FakeLetta answers lacp's own commands, so the captured replies (frames with a `request_id`) stay out.
      for (const captured of automatic) {
        if (captured.direction === "received" && captured.frame.request_id === undefined) {
          yield* fake.emit(Fake.captured(conversation, captured.frame))
        }
      }
      const ended = yield* client.update(idle)
      assert.strictEqual(ended.stopReason, "end_turn")
      const updates = yield* client.updates
      assert.isTrue(Arr.some(updates, (u) => u.sessionUpdate === "agent_message_chunk" && u.messageId === "ui-msg-9"))
      const usage = Option.getOrThrow(Arr.findLast(updates, (u) => u.sessionUpdate === "usage_update"))
      assert.strictEqual(usage.used, 27166)
    }))
})
