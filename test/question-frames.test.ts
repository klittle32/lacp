/**
 * What Letta Code sends when its model asks the user a question, and what it
 * takes as the answer, for issue #10.
 *
 * `fixtures/question-frames.json` was captured from Letta Code 0.34.98 on the
 * local backend (`npm run capture:frames`), driven by lacp with a scripted
 * model and a client that answers `elicitation/create`. It holds two
 * exchanges of one conversation, each from the prompt to the end of the turn
 * Letta ran for the answer:
 *
 * 1. One question with one choice; the client chose an option.
 * 2. Two questions in one call (one choice, several choices); the client
 *    typed its own words.
 *
 * What the frames show:
 *
 * - The tool is `AskUserQuestion`. Letta offers it only because the prompt
 *   carries `client_toolset.include`.
 * - Letta runs it without asking: `approval_classification_end` lists the
 *   call as auto-allowed, and there is no `control_request`.
 * - It does not wait. The tool returns a receipt (`type: "ask_user_question"`,
 *   `version: 2`, the tool call's id, the questions), and the turn goes on.
 * - The answer is a second `input`: a user message. Sent while the turn is
 *   still running, Letta queues it and runs a turn of its own for it.
 */
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Option, pipe, Record as Rec, Schema } from "effect"
import { idle, setupV2, text } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"
import * as Q from "./helpers/QuestionFrames.ts"

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Any))

/** The `message_type` of each stream delta, in order. */
const deltaTypes = (frames: ReadonlyArray<Q.CapturedFrame>) =>
  pipe(
    frames,
    Arr.filter((f) => f.frame.type === "stream_delta"),
    Arr.map((f): string => f.frame.delta.message_type)
  )

const delta = (frames: ReadonlyArray<Q.CapturedFrame>, messageType: string) =>
  Option.getOrThrow(Arr.findFirst(frames, (f) => Q.isDelta(f, messageType))).frame.delta

const LIBRARY: Q.AskedQuestion = {
  question: "Which library should we use?",
  header: "Library",
  options: [
    { label: "Effect", description: "Typed effects" },
    { label: "Plain promises", description: "No dependency" }
  ]
}

describe("captured question frames", () => {
  it.effect("a question is an auto-allowed tool call that returns a receipt, and the turn goes on", () =>
    Effect.gen(function*() {
      const { single } = yield* Q.exchanges
      assert.deepStrictEqual(deltaTypes(single), [
        "user_message",
        "approval_request_message",
        "usage_statistics",
        "stop_reason",
        "approval_classification_end",
        "client_tool_start",
        "client_tool_end",
        "tool_return_message",
        // The model's next step, with the receipt as the tool's result.
        "assistant_message",
        "usage_statistics",
        "stop_reason",
        // The turn Letta runs for the answer.
        "user_message",
        "assistant_message",
        "usage_statistics",
        "stop_reason"
      ])
      // Letta never asks the client about this tool call.
      assert.isFalse(Arr.some(single, (f) => f.frame.type === "control_request"))

      const call = delta(single, "approval_request_message").tool_call
      assert.strictEqual(call.name, "AskUserQuestion")
      const classified = delta(single, "approval_classification_end")
      assert.deepStrictEqual(classified.auto_allowed_tool_call_ids, [call.tool_call_id])
      assert.deepStrictEqual(classified.user_input_tool_call_ids, [])
      assert.strictEqual(delta(single, "client_tool_start").tool_name, "AskUserQuestion")
      assert.strictEqual(delta(single, "client_tool_end").status, "success")

      const returned = delta(single, "tool_return_message")
      assert.strictEqual(returned.status, "success")
      assert.strictEqual(returned.tool_call_id, call.tool_call_id)
      const receipt = yield* decodeJson(returned.tool_return)
      assert.strictEqual(receipt.type, "ask_user_question")
      assert.strictEqual(receipt.version, 2)
      assert.strictEqual(receipt.toolCallId, call.tool_call_id)
      assert.deepStrictEqual(Arr.map(receipt.questions as Array<any>, (q) => Rec.keys(q)), [
        ["question", "header", "options"]
      ])
      assert.deepStrictEqual(Rec.keys(receipt.questions[0].options[0]), ["label", "description"])
    }))

  it.effect("the tool is offered because the prompt asks for it, and the answer is a queued message", () =>
    Effect.gen(function*() {
      const { single } = yield* Q.exchanges
      const [prompt, answer] = Arr.filter(single, Q.isSentInput)
      for (const sent of [prompt, answer]) {
        assert.strictEqual(sent?.frame.payload.kind, "create_message")
        assert.strictEqual(sent?.frame.payload.exclude_interactive_tools, false)
        assert.deepStrictEqual(sent?.frame.payload.client_toolset, { include: ["AskUserQuestion"] })
      }
      const answerId: string = answer?.frame.payload.messages[0].client_message_id
      assert.strictEqual(answer?.frame.payload.messages[0].role, "user")

      // Letta queues every message. The answer arrived during the first turn and got a turn of its own afterwards.
      const accepted = Arr.filter(single, (f) => f.frame.type === "input_accepted")
      assert.deepStrictEqual(Arr.map(accepted, (f) => f.frame.disposition), ["queued", "queued"])
      const ends = Arr.filter(single, (f) => f.frame.type === "turn_finished")
      assert.deepStrictEqual(Arr.map(ends, (f) => f.frame.stop_reason), ["end_turn", "end_turn"])
      assert.notStrictEqual(ends[0]?.frame.run_id, ends[1]?.frame.run_id)

      // The answer's turn starts with its echo, which carries the id lacp gave the message.
      const echoes = Arr.filter(single, (f) => Q.isDelta(f, "user_message"))
      assert.strictEqual(echoes[1]?.frame.delta.otid, answerId)
      assert.isTrue(
        single.indexOf(Option.getOrThrow(Arr.get(echoes, 1))) > single.indexOf(Option.getOrThrow(Arr.get(ends, 0)))
      )
    }))

  it.effect("several questions travel in one call and one receipt", () =>
    Effect.gen(function*() {
      const { two } = yield* Q.exchanges
      assert.strictEqual(Arr.filter(two, (f) => Q.isDelta(f, "tool_return_message")).length, 1)
      const receipt = yield* decodeJson(delta(two, "tool_return_message").tool_return)
      assert.deepStrictEqual(Arr.map(receipt.questions as Array<any>, (q) => Rec.keys(q)), [
        ["question", "header", "options"],
        ["question", "header", "multiSelect", "options"]
      ])
      assert.isTrue(receipt.questions[1].multiSelect)
    }))

  it.live("the exchange replays through FakeLetta: one form, one answer, one end", () =>
    Effect.gen(function*() {
      const { single } = yield* Q.exchanges
      const frames = yield* Q.withQuestions(single, [LIBRARY])
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* client.setPermissionPolicy(() => ({ action: "accept", content: { q1: "Effect" } }))
      yield* client.request("session/prompt", { sessionId, prompt: text("hello") })
      const conversation = yield* fake.conversation

      const sentAnswer = Option.getOrThrow(Arr.get(Arr.filter(frames, Q.isSentInput), 1))
      const capturedId: string = sentAnswer.frame.payload.messages[0].client_message_id
      const at = frames.indexOf(sentAnswer)
      // FakeLetta answers lacp's own commands, so the captured replies (frames with a `request_id`) stay out.
      const replay = (part: ReadonlyArray<Q.CapturedFrame>, rename: (frame: unknown) => unknown) =>
        Effect.forEach(
          Arr.filter(part, (f) => f.direction === "received" && f.frame.request_id === undefined),
          (f) => fake.emit(Fake.captured(conversation, rename(f.frame))),
          { discard: true }
        )

      // Up to where lacp sent its answer in the capture: the form is asked, and the answer goes out.
      yield* replay(Arr.take(frames, at), (frame) => frame)
      const answer: any = yield* fake.waitFor(Q.isAnswer)
      const reply = yield* Q.replyIn(answer)
      assert.strictEqual(reply.status, "answered")
      assert.deepStrictEqual(reply.answers, { [LIBRARY.question]: "Effect" })
      assert.strictEqual(reply.toolCallId, delta(single, "client_tool_start").tool_call_id)

      // The rest is Letta's: the end of the first turn, then the turn of the answer under lacp's own message id.
      const ownId: string = answer.payload.messages[0].client_message_id
      yield* replay(Arr.drop(frames, at), (frame) => Q.renamed(frame, capturedId, ownId))
      const ended = yield* client.update(idle)
      assert.strictEqual(ended.stopReason, "end_turn")
      yield* client.dispatched

      const updates = yield* client.updates
      const states = pipe(
        Arr.filter(updates, (u) => u.sessionUpdate === "state_update"),
        Arr.map((u): string => u.state)
      )
      // The answer came while Letta's turn ran, so the session never waited for the user.
      assert.deepStrictEqual(states, ["running", "idle"])
      assert.strictEqual(Arr.filter(yield* client.agentRequests, (m) => m.method === "elicitation/create").length, 1)
      assert.strictEqual((yield* Q.answersSent(fake)).length, 1)
      // Neither the prompt's echo nor the answer's is shown as a second user message.
      assert.strictEqual(Arr.filter(updates, (u) => u.sessionUpdate === "user_message").length, 1)
    }))
})
