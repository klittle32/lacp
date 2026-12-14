/**
 * Prompts lacp is still holding when their session is cancelled or closed:
 * received, waiting for the session's turn (or its conversation), not yet
 * sent to Letta. ACP v2 has them answered with `-32800`; v1 keeps them on a
 * cancel.
 */
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Option, Ref } from "effect"
import { idle, isInput, type Message, setupV1, setupV2, type TestClient, text } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

const REQUEST_CANCELLED = -32800

/** The texts of the prompts Letta received, in order. */
const prompts = (fake: Fake.FakeLetta) =>
  Ref.get(fake.commands).pipe(
    Effect.map((all) => Arr.map(Arr.filter(all, isInput) as Array<any>, (c) => c.payload.messages[0].content))
  )

/** A prompt sent and dispatched: by the time this returns, the server has it. */
const send = (client: TestClient, sessionId: string, value: string) =>
  client.start("session/prompt", { sessionId, prompt: text(value) }).pipe(Effect.tap(() => client.dispatched))

/** A prompt sent and inserted: Letta has it, so a turn is running. */
const insert = (fake: Fake.FakeLetta, client: TestClient, sessionId: string, value: string) =>
  send(client, sessionId, value).pipe(
    Effect.tap(() => fake.waitFor((c: any) => isInput(c) && c.payload.messages[0].content === value))
  )

/** The response if it comes soon, for prompts that must stay unanswered. */
const soon = (response: Effect.Effect<Message>) => response.pipe(Effect.timeoutOption("100 millis"))

const idles = (client: TestClient) => client.updates.pipe(Effect.map((all) => Arr.filter(all, idle)))

describe("held prompts (ACP v2)", () => {
  it.live("session/cancel answers a held prompt with -32800 and never sends it to Letta", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      const first = yield* insert(fake, client, sessionId, "first")
      assert.isString((yield* first.response).result.messageId)
      const held = yield* send(client, sessionId, "follow-up")
      assert.isTrue(Option.isNone(yield* soon(held.response)))

      yield* client.notify("session/cancel", { sessionId })
      assert.strictEqual((yield* held.response).error?.code, REQUEST_CANCELLED)
      // The inserted prompt's turn ended as cancelled, once.
      assert.deepStrictEqual(Arr.map(yield* idles(client), (u) => u.stopReason), ["cancelled"])
      assert.deepStrictEqual(yield* prompts(fake), ["first"])
    }))

  it.live("session/cancel answers every held prompt with -32800", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* insert(fake, client, sessionId, "first")
      const held = yield* Effect.forEach(["second", "third", "fourth"], (value) => send(client, sessionId, value))

      yield* client.notify("session/cancel", { sessionId })
      const answers = yield* Effect.forEach(held, (request) => request.response)
      assert.deepStrictEqual(Arr.map(answers, (m) => m.error?.code), [
        REQUEST_CANCELLED,
        REQUEST_CANCELLED,
        REQUEST_CANCELLED
      ])
      assert.deepStrictEqual(yield* prompts(fake), ["first"])

      // The session is not left locked: the next prompt runs.
      const next = yield* send(client, sessionId, "next")
      assert.isString((yield* next.response).result.messageId)
      assert.deepStrictEqual(yield* prompts(fake), ["first", "next"])
    }))

  it.live("a prompt that arrives after the cancel runs, after the cancelled turn's idle", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      // Letta takes its time to acknowledge the abort, so the cancellation is still in progress.
      const abort = yield* fake.gate("abort_message")
      const { client, sessionId } = yield* setupV2(fake)
      yield* insert(fake, client, sessionId, "first")
      const held = yield* send(client, sessionId, "held")
      yield* client.notify("session/cancel", { sessionId })
      yield* abort.entered
      const later = yield* send(client, sessionId, "later")
      // Neither is answered while the cancelled turn has not ended.
      assert.isTrue(Option.isNone(yield* soon(held.response)))
      assert.isTrue(Option.isNone(yield* soon(later.response)))
      assert.deepStrictEqual(yield* idles(client), [])

      yield* abort.open
      assert.strictEqual((yield* held.response).error?.code, REQUEST_CANCELLED)
      const messageId = (yield* later.response).result.messageId as string
      assert.deepStrictEqual(yield* prompts(fake), ["first", "later"])

      // The cancelled turn's idle comes before anything of the new turn.
      const updates = yield* client.updates
      const cancelled = Arr.findFirstIndex(updates, (u) => idle(u) && u.stopReason === "cancelled")
      const echoed = Arr.findFirstIndex(
        updates,
        (u) => u.sessionUpdate === "user_message" && u.messageId === messageId
      )
      const running = Arr.findLastIndex(updates, (u) => u.sessionUpdate === "state_update" && u.state === "running")
      assert.isTrue(Option.isSome(cancelled) && Option.isSome(echoed) && Option.isSome(running))
      assert.isBelow(Option.getOrThrow(cancelled), Option.getOrThrow(echoed))
      assert.isBelow(Option.getOrThrow(cancelled), Option.getOrThrow(running))

      // The new turn is a turn like any other.
      yield* fake.emit(Fake.turnFinished(yield* fake.conversation))
      const ended = yield* client.update((u) => idle(u) && u.stopReason !== "cancelled")
      assert.strictEqual(ended.stopReason, "end_turn")
    }))

  it.live("session/cancel while idle changes nothing for the next prompt", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* client.notify("session/cancel", { sessionId })
      yield* client.dispatched
      assert.deepStrictEqual(yield* idles(client), [])

      const next = yield* send(client, sessionId, "hello")
      assert.isString((yield* next.response).result.messageId)
      assert.deepStrictEqual(yield* prompts(fake), ["hello"])
    }))

  it.live("session/cancel while a conversation is being created covers the prompts waiting for it", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const creating = yield* fake.gate("runtime_start")
      const { client, sessionId } = yield* setupV2(fake)
      // No turn is running: the first prompt holds the turn lock while Letta creates its conversation.
      const first = yield* send(client, sessionId, "first")
      yield* creating.entered
      const second = yield* send(client, sessionId, "second")
      yield* client.notify("session/cancel", { sessionId })
      const later = yield* send(client, sessionId, "later")
      yield* creating.open

      assert.strictEqual((yield* first.response).error?.code, REQUEST_CANCELLED)
      assert.strictEqual((yield* second.response).error?.code, REQUEST_CANCELLED)
      assert.isString((yield* later.response).result.messageId)
      assert.deepStrictEqual(yield* prompts(fake), ["later"])
      // Nothing was running, so there is no turn to report as cancelled.
      assert.deepStrictEqual(yield* idles(client), [])
    }))

  it.live("session/close answers a held prompt with -32800 and never sends it to Letta", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* insert(fake, client, sessionId, "first")
      const held = yield* Effect.forEach(["second", "third"], (value) => send(client, sessionId, value))

      assert.deepStrictEqual((yield* client.request("session/close", { sessionId })).result, {})
      const answers = yield* Effect.forEach(held, (request) => request.response)
      assert.deepStrictEqual(Arr.map(answers, (m) => m.error?.code), [REQUEST_CANCELLED, REQUEST_CANCELLED])
      assert.deepStrictEqual(Arr.map(yield* idles(client), (u) => u.stopReason), ["cancelled"])
      assert.deepStrictEqual(yield* prompts(fake), ["first"])
    }))
})

describe("held prompts (ACP v1)", () => {
  it.live("session/cancel ends the running turn only: a prompt queued behind it still runs", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV1(fake)
      const first = yield* insert(fake, client, sessionId, "first")
      const queued = yield* send(client, sessionId, "queued")

      yield* client.notify("session/cancel", { sessionId })
      assert.deepStrictEqual((yield* first.response).result, { stopReason: "cancelled" })
      yield* fake.waitFor((c: any) => isInput(c) && c.payload.messages[0].content === "queued")
      yield* fake.emit(Fake.turnFinished(yield* fake.conversation))
      assert.deepStrictEqual((yield* queued.response).result, { stopReason: "end_turn" })
      assert.deepStrictEqual(yield* prompts(fake), ["first", "queued"])
    }))

  it.live("session/close answers a held prompt with -32800: it can no longer run", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV1(fake)
      const first = yield* insert(fake, client, sessionId, "first")
      const held = yield* send(client, sessionId, "held")

      assert.deepStrictEqual((yield* client.request("session/close", { sessionId })).result, {})
      assert.deepStrictEqual((yield* first.response).result, { stopReason: "cancelled" })
      assert.strictEqual((yield* held.response).error?.code, REQUEST_CANCELLED)
      assert.deepStrictEqual(yield* prompts(fake), ["first"])
    }))
})
