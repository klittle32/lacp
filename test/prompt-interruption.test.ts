/**
 * A prompt whose request is cancelled, or whose session is cancelled or
 * closed, while lacp is still working on it: waiting for the session, for its
 * conversation, or for Letta's receipt of the `input`.
 *
 * The receipt is the hard one. Letta has been sent the prompt and may run it,
 * so lacp finishes inserting it and then cancels its turn. The session must
 * end idle whichever way it goes, and the next prompt must run.
 *
 * Every window is held open with a gate on the fake Letta, never with a sleep.
 */
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Deferred, Effect, Option, pipe, Record as Rec, Ref, Schedule, String as Str } from "effect"
import { LettaAppServer } from "../src/letta/AppServer.ts"
import { LettaDisconnected } from "../src/letta/Errors.ts"
import {
  idle,
  initializeHybrid,
  isInput,
  type Message,
  sent,
  setupV1,
  setupV2,
  startWith,
  type TestClient,
  text
} from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"
import { type Observed, observed } from "./helpers/Observed.ts"

const REQUEST_CANCELLED = -32800

/** The texts of the prompts Letta received, in order. */
const prompts = (fake: Fake.FakeLetta) =>
  Ref.get(fake.commands).pipe(
    Effect.map((all) => Arr.map(Arr.filter(all, isInput) as Array<any>, (c) => c.payload.messages[0].content))
  )

/** A prompt sent and dispatched: by the time this returns, the server has it. */
const send = (client: TestClient, sessionId: string, value: string, idempotencyKey?: string) =>
  client.start("session/prompt", {
    sessionId,
    prompt: text(value),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey })
  }).pipe(Effect.tap(() => client.dispatched))

/** The response if it comes soon, for requests that must stay unanswered. */
const soon = (response: Effect.Effect<Message>) => response.pipe(Effect.timeoutOption("100 millis"))

/** Waits until the session is idle, as the agent core sees it. */
const settles = (client: TestClient, sessionId: string) =>
  client.agent.foreground(sessionId).pipe(
    Effect.repeat({ until: (state) => state === "idle", schedule: Schedule.spaced("5 millis") }),
    Effect.asVoid
  )

/** The session's `state_update`s and `user_message`s, in the order the client got them. */
const lifecycle = (client: TestClient) =>
  client.updates.pipe(Effect.map((all) =>
    pipe(
      all,
      Arr.filter((u) => u.sessionUpdate === "state_update" || u.sessionUpdate === "user_message"),
      Arr.map((u) => u.sessionUpdate === "user_message" ? "user_message" : `${u.state}:${u.stopReason ?? ""}`)
    )
  ))

const chunks = (client: TestClient) =>
  client.updates.pipe(
    Effect.map((all) =>
      pipe(all, Arr.filter((u) => u.sessionUpdate === "agent_message_chunk"), Arr.map((u) => u.content.text as string))
    )
  )

const say = (fake: Fake.FakeLetta, conversation: string, content: string, run: string) =>
  fake.emit(Fake.delta(conversation, { message_type: "assistant_message", id: `a-${run}`, content, run_id: run }))

/** The outcome and cause of the end of every prompt's diagnostics, in the order the prompts arrived. */
const traces = (seen: Observed) =>
  pipe(
    seen.spans,
    Arr.filter((span) => span.name === "Agent.turn"),
    Arr.map((span) => {
      const attributes: Record<string, unknown> = Rec.fromEntries(span.attributes)
      return { status: span.status._tag, outcome: attributes["outcome"], endedBy: attributes["ended_by"] }
    })
  )

/** How many times the end of a turn was logged. */
const endings = (seen: Observed) =>
  Arr.filter(seen.lines, (line) => line.level === "Info" && Str.startsWith(line.message, "The turn ended")).length

/** Runs a prompt to its end: the session takes prompts again. */
const runsV1 = (fake: Fake.FakeLetta, client: TestClient, sessionId: string, value: string) =>
  Effect.gen(function*() {
    const next = yield* send(client, sessionId, value)
    yield* fake.waitFor((c: any) => isInput(c) && c.payload.messages[0].content === value)
    yield* fake.emit(Fake.turnFinished(yield* fake.conversation))
    assert.deepStrictEqual((yield* next.response).result, { stopReason: "end_turn" })
  })

const runsV2 = (fake: Fake.FakeLetta, client: TestClient, sessionId: string, value: string) =>
  Effect.gen(function*() {
    const from = (yield* client.updates).length
    const next = yield* send(client, sessionId, value)
    assert.isString((yield* next.response).result.messageId)
    yield* fake.emit(Fake.turnFinished(yield* fake.conversation))
    assert.strictEqual((yield* client.update(idle, from)).stopReason, "end_turn")
  })

describe("a v1 prompt interrupted while it is inserted", () => {
  it.live("$/cancel_request during the input call cancels the turn Letta took, and the session ends idle", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV1(fake)
        const receipt = yield* fake.gate("input")
        const prompt = yield* send(client, sessionId, "first")
        yield* receipt.entered
        yield* client.notify("$/cancel_request", { requestId: prompt.id })
        // Letta is not told to stop a prompt it has not acknowledged.
        yield* client.dispatched
        assert.lengthOf(yield* sent(fake, "abort_message"), 0)

        yield* receipt.open
        yield* fake.off("input")
        assert.strictEqual((yield* prompt.response).error?.code, REQUEST_CANCELLED)
        // The turn Letta accepted is cancelled like any accepted turn.
        yield* fake.waitFor((c) => c.type === "abort_message")
        yield* settles(client, sessionId)

        // Letta's late end of the aborted turn changes nothing.
        const conversation = yield* fake.conversation
        yield* fake.emit(Fake.turnFinished(conversation, "cancelled"))
        yield* client.dispatched
        assert.strictEqual(yield* client.agent.foreground(sessionId), "idle")
        assert.deepStrictEqual(yield* chunks(client), [])

        yield* runsV1(fake, client, sessionId, "second")
        assert.deepStrictEqual(yield* prompts(fake), ["first", "second"])
        assert.lengthOf(yield* sent(fake, "abort_message"), 1)
        assert.deepStrictEqual(traces(seen), [
          { status: "Ended", outcome: "cancelled", endedBy: "cancel_acknowledged" },
          { status: "Ended", outcome: "end_turn", endedBy: "letta" }
        ])
        assert.strictEqual(endings(seen), 2)
      })
    ))

  it.live("the issue's sequence: Letta runs the turn after the cancel, and the session still ends idle", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      // Letta does not stop on the abort, so the turn's output and end still arrive.
      yield* fake.on("abort_message", () => ({ success: true, aborted: false }))
      const { client, sessionId } = yield* setupV1(fake)
      const receipt = yield* fake.gate("input")
      const prompt = yield* send(client, sessionId, "first")
      yield* receipt.entered
      yield* client.notify("$/cancel_request", { requestId: prompt.id })
      yield* client.dispatched
      yield* receipt.open
      assert.strictEqual((yield* prompt.response).error?.code, REQUEST_CANCELLED)
      yield* fake.waitFor((c) => c.type === "abort_message")

      const conversation = yield* fake.conversation
      yield* say(fake, conversation, "Working", "run-1")
      yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-1" }))
      yield* settles(client, sessionId)
      yield* fake.off("input")
      yield* runsV1(fake, client, sessionId, "second")
    }))

  it.live("$/cancel_request during an input call Letta refuses leaves no turn", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV1(fake)
        yield* fake.on("input", () => ({ success: true, accepted: false, error: "busy" }))
        const receipt = yield* fake.gate("input")
        const prompt = yield* send(client, sessionId, "first")
        yield* receipt.entered
        yield* client.notify("$/cancel_request", { requestId: prompt.id })
        yield* client.dispatched
        yield* receipt.open
        yield* fake.off("input")
        assert.strictEqual((yield* prompt.response).error?.code, REQUEST_CANCELLED)

        yield* runsV1(fake, client, sessionId, "second")
        // Nothing was accepted, so nothing was aborted.
        assert.lengthOf(yield* sent(fake, "abort_message"), 0)
        assert.deepStrictEqual(traces(seen), [
          { status: "Ended", outcome: "rejected", endedBy: "not_accepted" },
          { status: "Ended", outcome: "end_turn", endedBy: "letta" }
        ])
      })
    ))

  it.live("session/cancel during the input call ends the prompt as cancelled once Letta took it", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV1(fake)
      const receipt = yield* fake.gate("input")
      const prompt = yield* send(client, sessionId, "first")
      yield* receipt.entered
      // A prompt queued behind it is kept, as on any v1 cancel.
      const held = yield* send(client, sessionId, "held")
      yield* client.notify("session/cancel", { sessionId })
      yield* client.dispatched
      assert.isTrue(Option.isNone(yield* soon(prompt.response)))
      assert.lengthOf(yield* sent(fake, "abort_message"), 0)

      yield* receipt.open
      yield* fake.off("input")
      assert.deepStrictEqual((yield* prompt.response).result, { stopReason: "cancelled" })
      assert.lengthOf(yield* sent(fake, "abort_message"), 1)

      yield* fake.waitFor((c: any) => isInput(c) && c.payload.messages[0].content === "held")
      yield* fake.emit(Fake.turnFinished(yield* fake.conversation))
      assert.deepStrictEqual((yield* held.response).result, { stopReason: "end_turn" })
      yield* settles(client, sessionId)
    }))

  it.live("$/cancel_request while the conversation is created withdraws the prompt: Letta never gets it", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV1(fake)
        const creating = yield* fake.gate("runtime_start")
        const prompt = yield* send(client, sessionId, "first")
        yield* creating.entered
        yield* client.notify("$/cancel_request", { requestId: prompt.id })
        assert.strictEqual((yield* prompt.response).error?.code, REQUEST_CANCELLED)
        yield* creating.open
        yield* fake.off("runtime_start")

        yield* runsV1(fake, client, sessionId, "second")
        assert.deepStrictEqual(yield* prompts(fake), ["second"])
        assert.lengthOf(yield* sent(fake, "abort_message"), 0)
        assert.deepStrictEqual(traces(seen), [
          { status: "Ended", outcome: "rejected", endedBy: "not_sent" },
          { status: "Ended", outcome: "end_turn", endedBy: "letta" }
        ])
      })
    ))

  it.live("$/cancel_request of a prompt held behind a turn withdraws it and leaves the turn alone", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV1(fake)
      const first = yield* send(client, sessionId, "first")
      yield* fake.waitFor(isInput)
      const held = yield* send(client, sessionId, "held")
      yield* client.notify("$/cancel_request", { requestId: held.id })
      assert.strictEqual((yield* held.response).error?.code, REQUEST_CANCELLED)

      yield* fake.emit(Fake.turnFinished(yield* fake.conversation))
      assert.deepStrictEqual((yield* first.response).result, { stopReason: "end_turn" })
      yield* runsV1(fake, client, sessionId, "second")
      assert.deepStrictEqual(yield* prompts(fake), ["first", "second"])
      assert.lengthOf(yield* sent(fake, "abort_message"), 0)
    }))

  it.live("$/cancel_request of a running prompt cancels its own turn only", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV1(fake)
      const first = yield* send(client, sessionId, "first")
      yield* fake.waitFor(isInput)
      yield* fake.emit(Fake.turnFinished(yield* fake.conversation))
      assert.deepStrictEqual((yield* first.response).result, { stopReason: "end_turn" })

      const second = yield* send(client, sessionId, "second")
      yield* fake.waitFor((c: any) => isInput(c) && c.payload.messages[0].content === "second")
      yield* client.notify("$/cancel_request", { requestId: second.id })
      assert.strictEqual((yield* second.response).error?.code, REQUEST_CANCELLED)
      yield* fake.waitFor((c) => c.type === "abort_message")
      yield* settles(client, sessionId)
      yield* runsV1(fake, client, sessionId, "third")
      assert.lengthOf(yield* sent(fake, "abort_message"), 1)
    }))
})

describe("a v2 prompt interrupted while it is inserted", () => {
  it.live("session/cancel during the input call: a receipt, then the turn ends cancelled, once", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV2(fake)
        const receipt = yield* fake.gate("input")
        const prompt = yield* send(client, sessionId, "first")
        yield* receipt.entered
        const held = yield* send(client, sessionId, "held")
        yield* client.notify("session/cancel", { sessionId })
        yield* client.dispatched
        // Nothing is said of a turn Letta has not acknowledged.
        assert.deepStrictEqual(yield* lifecycle(client), [])
        assert.lengthOf(yield* sent(fake, "abort_message"), 0)

        yield* receipt.open
        yield* fake.off("input")
        // The prompt was inserted, so it is answered with its receipt, never an error.
        assert.isString((yield* prompt.response).result.messageId)
        assert.strictEqual((yield* client.update(idle)).stopReason, "cancelled")
        // The prompt held behind it is covered by the cancel.
        assert.strictEqual((yield* held.response).error?.code, REQUEST_CANCELLED)

        // Letta's late end of the aborted turn changes nothing.
        yield* fake.emit(Fake.turnFinished(yield* fake.conversation, "cancelled"))
        yield* client.dispatched
        assert.deepStrictEqual(yield* lifecycle(client), ["user_message", "running:", "idle:cancelled"])
        assert.deepStrictEqual(yield* chunks(client), [])
        assert.lengthOf(yield* sent(fake, "abort_message"), 1)

        yield* runsV2(fake, client, sessionId, "second")
        assert.deepStrictEqual(yield* prompts(fake), ["first", "second"])
        assert.deepStrictEqual(traces(seen), [
          { status: "Ended", outcome: "cancelled", endedBy: "cancel_acknowledged" },
          { status: "Ended", outcome: "rejected", endedBy: "not_sent" },
          { status: "Ended", outcome: "end_turn", endedBy: "letta" }
        ])
        assert.strictEqual(endings(seen), 2)
      })
    ))

  it.live("session/cancel during an input call Letta refuses: the prompt fails and no turn is reported", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* fake.on("input", () => ({ success: true, accepted: false, error: "busy" }))
      const receipt = yield* fake.gate("input")
      const prompt = yield* send(client, sessionId, "first")
      yield* receipt.entered
      yield* client.notify("session/cancel", { sessionId })
      yield* client.dispatched
      yield* receipt.open
      yield* fake.off("input")
      assert.isDefined((yield* prompt.response).error)
      assert.deepStrictEqual(yield* lifecycle(client), [])
      assert.lengthOf(yield* sent(fake, "abort_message"), 0)
      yield* runsV2(fake, client, sessionId, "second")
    }))

  it.live("$/cancel_request during the input call cancels the turn Letta took and keeps its key", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV2(fake)
        const receipt = yield* fake.gate("input")
        const prompt = yield* send(client, sessionId, "first", "key-1")
        yield* receipt.entered
        // A prompt held behind it is another request: this cancel is not of it.
        const held = yield* send(client, sessionId, "held")
        yield* client.notify("$/cancel_request", { requestId: prompt.id })
        yield* client.dispatched
        assert.deepStrictEqual(yield* lifecycle(client), [])

        yield* receipt.open
        yield* fake.off("input")
        assert.strictEqual((yield* prompt.response).error?.code, REQUEST_CANCELLED)
        assert.strictEqual((yield* client.update(idle)).stopReason, "cancelled")
        assert.lengthOf(yield* sent(fake, "abort_message"), 1)

        // The held prompt runs once the cancelled turn has ended.
        assert.isString((yield* held.response).result.messageId)
        const from = (yield* client.updates).length
        yield* fake.emit(Fake.turnFinished(yield* fake.conversation))
        yield* client.update(idle, from)
        yield* client.dispatched
        assert.deepStrictEqual(yield* lifecycle(client), [
          "user_message",
          "running:",
          "idle:cancelled",
          "user_message",
          "running:",
          "idle:end_turn"
        ])

        // Letta took the prompt, so its key is used: a retry is answered with its id and runs nothing.
        const retry = yield* send(client, sessionId, "first", "key-1")
        assert.isString((yield* retry.response).result.messageId)
        assert.deepStrictEqual(yield* prompts(fake), ["first", "held"])
        assert.deepStrictEqual(traces(seen), [
          { status: "Ended", outcome: "cancelled", endedBy: "cancel_acknowledged" },
          { status: "Ended", outcome: "end_turn", endedBy: "letta" }
        ])
      })
    ))

  it.live("$/cancel_request while the conversation is created withdraws the prompt and leaves its key unused", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      const creating = yield* fake.gate("runtime_start")
      const prompt = yield* send(client, sessionId, "first", "key-1")
      yield* creating.entered
      yield* client.notify("$/cancel_request", { requestId: prompt.id })
      assert.strictEqual((yield* prompt.response).error?.code, REQUEST_CANCELLED)
      yield* creating.open
      yield* fake.off("runtime_start")
      yield* client.dispatched
      assert.deepStrictEqual(yield* prompts(fake), [])
      assert.deepStrictEqual(yield* lifecycle(client), [])

      // The key was never used: the same key runs the prompt.
      const retry = yield* send(client, sessionId, "first", "key-1")
      assert.isString((yield* retry.response).result.messageId)
      assert.deepStrictEqual(yield* prompts(fake), ["first"])
      yield* fake.emit(Fake.turnFinished(yield* fake.conversation))
      yield* client.update(idle)
      yield* client.dispatched
      assert.deepStrictEqual(yield* lifecycle(client), ["user_message", "running:", "idle:end_turn"])
    }))

  it.live("session/close during the input call ends the turn once and reports nothing after it", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      const receipt = yield* fake.gate("input")
      const prompt = yield* send(client, sessionId, "first")
      yield* receipt.entered
      const closing = yield* client.start("session/close", { sessionId })
      yield* client.dispatched
      yield* receipt.open
      assert.isString((yield* prompt.response).result.messageId)
      assert.isUndefined((yield* closing.response).error)
      yield* client.dispatched
      assert.deepStrictEqual(yield* lifecycle(client), ["user_message", "running:", "idle:cancelled"])
    }))

  it.live("a connection lost during the input call ends the turn once: a late receipt reports no new turn", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dropped = yield* Deferred.make<never, LettaDisconnected>()
      const client = yield* startWith(
        LettaAppServer.layerConnection({ ...fake.connection, closed: Deferred.await(dropped) }, fake.cli),
        { config: { agentId: Option.some(Fake.AGENT_ID) }, host: { home: "/nonexistent-home", cwd: "/work" } }
      )
      yield* client.request("initialize", initializeHybrid)
      const sessionId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
      const receipt = yield* fake.gate("input")
      const prompt = yield* send(client, sessionId, "first")
      yield* receipt.entered
      yield* Deferred.fail(dropped, new LettaDisconnected({ message: "The connection was lost" }))
      assert.strictEqual((yield* client.update(idle)).stopReason, "error")

      yield* receipt.open
      yield* fake.off("input")
      assert.isString((yield* prompt.response).result.messageId)
      yield* client.dispatched
      assert.deepStrictEqual(yield* lifecycle(client), ["idle:error"])
      assert.strictEqual(yield* client.agent.foreground(sessionId), "idle")
      yield* runsV2(fake, client, sessionId, "second")
    }))

  it.live("session/cancel covers a prompt that is still waiting for the session to finish a replay", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* runsV2(fake, client, sessionId, "first")

      const replaying = yield* fake.gate("conversation_messages_list")
      const resuming = yield* client.start("session/resume", {
        sessionId,
        cwd: "/work",
        replayFrom: { type: "start" }
      })
      yield* replaying.entered
      const waiting = yield* send(client, sessionId, "waiting")
      yield* client.notify("session/cancel", { sessionId })
      const later = yield* send(client, sessionId, "later")
      yield* replaying.open
      assert.isUndefined((yield* resuming.response).error)

      assert.strictEqual((yield* waiting.response).error?.code, REQUEST_CANCELLED)
      assert.isString((yield* later.response).result.messageId)
      assert.deepStrictEqual(yield* prompts(fake), ["first", "later"])
    }))
})
