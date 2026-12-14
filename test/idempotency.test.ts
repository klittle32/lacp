/**
 * `idempotencyKey` on a v2 `session/prompt`: a key lacp has accepted for a
 * session inserts no second message. Every attempt gets the first one's
 * answer, and an attempt that failed leaves its key unused.
 */
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, FileSystem, Option, Ref, Schedule, Schema, String as Str } from "effect"
import { LettaAppServer } from "../src/letta/AppServer.ts"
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

const REQUEST_CANCELLED = -32800
const INVALID_PARAMS = -32602

/** The prompts Letta received, in order: their text and the id lacp gave them. */
const inputs = (fake: Fake.FakeLetta) =>
  Ref.get(fake.commands).pipe(
    Effect.map((all) =>
      Arr.map(Arr.filter(all, isInput) as Array<any>, (c) => ({
        content: c.payload.messages[0].content as string,
        id: c.payload.messages[0].client_message_id as string
      }))
    )
  )

const contents = (fake: Fake.FakeLetta) => inputs(fake).pipe(Effect.map(Arr.map((input) => input.content)))

/** A prompt sent and dispatched: by the time this returns, the server has it. */
const send = (client: TestClient, sessionId: string, value: string, idempotencyKey?: unknown) =>
  client.start("session/prompt", {
    sessionId,
    prompt: text(value),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey })
  }).pipe(Effect.tap(() => client.dispatched))

const prompt = (client: TestClient, sessionId: string, value: string, idempotencyKey?: unknown) =>
  send(client, sessionId, value, idempotencyKey).pipe(Effect.flatMap((request) => request.response))

/** The response if it comes soon, for prompts that must stay unanswered. */
const soon = (response: Effect.Effect<Message>) => response.pipe(Effect.timeoutOption("100 millis"))

/** Waits until the client's recorded updates hold a turn's end at or after index `from`. */
const ended = (client: TestClient, from: number) =>
  client.updates.pipe(
    Effect.repeat({ until: (all) => Arr.some(all.slice(from), idle), schedule: Schedule.spaced("5 millis") }),
    Effect.asVoid
  )

/** Has Letta end the running turn, and waits for the client to be told. */
const endTurn = (fake: Fake.FakeLetta, client: TestClient, conversation?: string) =>
  Effect.gen(function*() {
    const from = (yield* client.updates).length
    yield* fake.emit(Fake.turnFinished(conversation ?? (yield* fake.conversation)))
    yield* ended(client, from)
  })

const userMessages = (client: TestClient) =>
  client.updates.pipe(Effect.map((all) => Arr.filter(all, (u) => u.sessionUpdate === "user_message")))

const runnings = (client: TestClient) =>
  client.updates.pipe(
    Effect.map((all) => Arr.filter(all, (u) => u.sessionUpdate === "state_update" && u.state === "running"))
  )

describe("idempotencyKey (ACP v2)", () => {
  it.live("the same key after the turn ended gets the same messageId and no second turn", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      const first = yield* prompt(client, sessionId, "hello", "key-1")
      const messageId = first.result.messageId as string
      yield* endTurn(fake, client)

      const retry = yield* prompt(client, sessionId, "hello", "key-1")
      assert.deepStrictEqual(retry.result, { messageId })
      // Letta got the prompt once, under the id the client was told.
      assert.deepStrictEqual(yield* inputs(fake), [{ content: "hello", id: messageId }])
      assert.strictEqual((yield* userMessages(client)).length, 1)
      assert.strictEqual((yield* runnings(client)).length, 1)
    }))

  it.live("the message id is a UUIDv5 of the session and the key, and the key is never sent back", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* startWith(LettaAppServer.layerConnection(fake.connection, fake.cli), {
        config: { agentId: Option.some(Fake.AGENT_ID) },
        host: { home: "/nonexistent-home", cwd: "/work" }
      })
      yield* client.request("initialize", initializeHybrid)
      // A session opened on a conversation id, so the test knows the session id.
      yield* client.request("session/resume", { sessionId: "conv-1", cwd: "/work" })
      const receipt = yield* prompt(client, "conv-1", "hello", "ключ 🔑")
      // uuid5(uuid5(lacp's namespace, "conv-1"), "ключ 🔑")
      assert.strictEqual(receipt.result.messageId, "67730222-0301-55d9-bf9c-718331356c2a")
      yield* endTurn(fake, client, "conv-1")
      const written = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))([
        receipt,
        yield* client.updates,
        yield* Ref.get(fake.commands)
      ])
      assert.isTrue(Str.includes(written, "hello"))
      assert.isFalse(Str.includes(written, "ключ"))
    }))

  it.live("the same key while the first turn runs gets the same messageId at once", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      const first = yield* prompt(client, sessionId, "hello", "key-1")
      // The turn is running: an unkeyed prompt would be held, the retry is answered.
      const retry = yield* prompt(client, sessionId, "hello", "key-1")
      assert.deepStrictEqual(retry.result, first.result)
      assert.deepStrictEqual(yield* contents(fake), ["hello"])

      // The turn is still the first attempt's, and ends once.
      yield* endTurn(fake, client)
      assert.strictEqual(Arr.filter(yield* client.updates, idle).length, 1)
    }))

  it.live("the same key while the first prompt is held gets the first prompt's answer; one prompt is held", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* prompt(client, sessionId, "first")
      const held = yield* send(client, sessionId, "follow-up", "key-1")
      const retry = yield* send(client, sessionId, "follow-up", "key-1")
      assert.isTrue(Option.isNone(yield* soon(held.response)))
      assert.isTrue(Option.isNone(yield* soon(retry.response)))

      yield* endTurn(fake, client)
      const receipt = yield* held.response
      assert.isString(receipt.result.messageId)
      assert.deepStrictEqual((yield* retry.response).result, receipt.result)
      assert.deepStrictEqual(yield* contents(fake), ["first", "follow-up"])

      // Nothing else was waiting: after the follow-up's turn the session is free.
      yield* endTurn(fake, client)
      assert.isString((yield* prompt(client, sessionId, "next")).result.messageId)
      assert.deepStrictEqual(yield* contents(fake), ["first", "follow-up", "next"])
    }))

  it.live("a key whose first prompt failed can be used again", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* fake.on("input", () => ({ success: true, accepted: false, error: "busy" }))
      const failed = yield* prompt(client, sessionId, "hello", "key-1")
      assert.isDefined(failed.error)

      yield* fake.on("input", () => ({ success: true, accepted: true, disposition: "started" }))
      const retry = yield* prompt(client, sessionId, "hello", "key-1")
      assert.isString(retry.result.messageId)
      // Both attempts went to Letta, and the second one's turn runs.
      assert.deepStrictEqual(yield* contents(fake), ["hello", "hello"])
      assert.strictEqual((yield* userMessages(client)).length, 1)
      yield* endTurn(fake, client)
    }))

  it.live("a key whose first prompt was cancelled while held can be used again", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* prompt(client, sessionId, "first")
      const held = yield* send(client, sessionId, "follow-up", "key-1")
      const retry = yield* send(client, sessionId, "follow-up", "key-1")

      yield* client.notify("session/cancel", { sessionId })
      // Both attempts get the first one's answer.
      assert.strictEqual((yield* held.response).error?.code, REQUEST_CANCELLED)
      assert.strictEqual((yield* retry.response).error?.code, REQUEST_CANCELLED)
      assert.deepStrictEqual(yield* contents(fake), ["first"])

      // The error left the key unused.
      const again = yield* prompt(client, sessionId, "follow-up", "key-1")
      assert.isString(again.result.messageId)
      assert.deepStrictEqual(yield* contents(fake), ["first", "follow-up"])
    }))

  it.live("a retry waiting for a held first prompt that its client withdraws is answered with -32800", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* prompt(client, sessionId, "first")
      const held = yield* send(client, sessionId, "follow-up", "key-1")
      const retry = yield* send(client, sessionId, "follow-up", "key-1")

      yield* client.notify("$/cancel_request", { requestId: held.id })
      assert.strictEqual((yield* held.response).error?.code, REQUEST_CANCELLED)
      assert.strictEqual((yield* retry.response).error?.code, REQUEST_CANCELLED)

      yield* endTurn(fake, client)
      assert.isString((yield* prompt(client, sessionId, "follow-up", "key-1")).result.messageId)
      assert.deepStrictEqual(yield* contents(fake), ["first", "follow-up"])
    }))

  it.live("the same key with different content is answered as a retry", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      const first = yield* prompt(client, sessionId, "hello", "key-1")
      const other = yield* prompt(client, sessionId, "something else", "key-1")
      assert.deepStrictEqual(other.result, first.result)
      assert.deepStrictEqual(yield* contents(fake), ["hello"])
    }))

  it.live("different keys run two turns", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      const first = yield* prompt(client, sessionId, "one", "key-1")
      yield* endTurn(fake, client)
      const second = yield* prompt(client, sessionId, "two", "key-2")
      assert.notStrictEqual(second.result.messageId, first.result.messageId)
      assert.deepStrictEqual(yield* contents(fake), ["one", "two"])
      assert.strictEqual((yield* userMessages(client)).length, 2)
    }))

  it.live("without a key, or with a null one, every prompt is a new one", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      const first = yield* prompt(client, sessionId, "same")
      yield* endTurn(fake, client)
      const second = yield* prompt(client, sessionId, "same")
      yield* endTurn(fake, client)
      const third = yield* prompt(client, sessionId, "same", null)
      yield* endTurn(fake, client)
      const fourth = yield* prompt(client, sessionId, "same", null)
      const ids = Arr.map([first, second, third, fourth], (m) => m.result.messageId as string)
      assert.strictEqual(Arr.dedupe(ids).length, 4)
      assert.deepStrictEqual(yield* contents(fake), ["same", "same", "same", "same"])
    }))

  it.live("the same key in two sessions is two prompts", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      const other = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
      const first = yield* prompt(client, sessionId, "hello", "key-1")
      const second = yield* prompt(client, other, "hello", "key-1")
      assert.isString(second.result.messageId)
      assert.notStrictEqual(second.result.messageId, first.result.messageId)
      assert.deepStrictEqual(yield* contents(fake), ["hello", "hello"])
    }))

  it.live("a key that is not 1 to 255 characters is invalid params, not an absent key", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      for (const key of ["", Str.repeat(256)("k"), 7, { key: "k" }]) {
        assert.strictEqual((yield* prompt(client, sessionId, "hello", key)).error?.code, INVALID_PARAMS)
      }
      assert.deepStrictEqual(yield* contents(fake), [])
      // 255 characters, also ones outside the basic plane, are a key.
      assert.isString((yield* prompt(client, sessionId, "hello", Str.repeat(255)("🔑"))).result.messageId)
    }))

  it.live("a key covers a slash command: it runs once", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      // The first prompt gives the session its conversation and Letta's commands.
      yield* prompt(client, sessionId, "hello")
      yield* endTurn(fake, client)

      const from = (yield* client.updates).length
      const first = yield* prompt(client, sessionId, "/compact", "key-1")
      yield* ended(client, from)
      const retry = yield* prompt(client, sessionId, "/compact", "key-1")
      assert.deepStrictEqual(retry.result, first.result)
      assert.strictEqual((yield* sent(fake, "execute_command")).length, 1)
      assert.deepStrictEqual(yield* contents(fake), ["hello"])
    }))

  it.live("a duplicate receipt from Letta is answered as a retry and leaves the session free", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* prompt(client, sessionId, "hello")
      yield* endTurn(fake, client)
      const before = (yield* client.updates).length

      // What Letta Code answers when it already has the `client_message_id`: no frame follows.
      yield* fake.on("input", () => ({
        success: true,
        accepted: true,
        disposition: "started",
        duplicate_owner_live: false
      }))
      const duplicate = yield* prompt(client, sessionId, "again", "key-1")
      assert.isString(duplicate.result.messageId)
      // No turn began: nothing was inserted, so nothing is echoed and nothing runs.
      assert.deepStrictEqual(
        Arr.filter(
          (yield* client.updates).slice(before),
          (u) => u.sessionUpdate === "user_message" || u.sessionUpdate === "state_update"
        ),
        []
      )
      assert.strictEqual(yield* client.agent.foreground(sessionId), "idle")

      // lacp now knows the key itself, and does not ask Letta again.
      assert.deepStrictEqual((yield* prompt(client, sessionId, "again", "key-1")).result, duplicate.result)
      assert.deepStrictEqual(yield* contents(fake), ["hello", "again"])

      // The turn lock was given back: the next prompt runs.
      yield* fake.on("input", () => ({ success: true, accepted: true, disposition: "started" }))
      assert.isString((yield* prompt(client, sessionId, "next")).result.messageId)
      yield* endTurn(fake, client)
      assert.deepStrictEqual(yield* contents(fake), ["hello", "again", "next"])
    }))

  it.live("a duplicate receipt whose first turn is still running in Letta does not hang either", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake)
      yield* fake.on("input", () => ({
        success: true,
        accepted: true,
        disposition: "started",
        duplicate_owner_live: true
      }))
      assert.isString((yield* prompt(client, sessionId, "hello", "key-1")).result.messageId)
      assert.strictEqual(yield* client.agent.foreground(sessionId), "idle")
      yield* fake.on("input", () => ({ success: true, accepted: true, disposition: "started" }))
      assert.isString((yield* prompt(client, sessionId, "next")).result.messageId)
    }))

  it.live("a key is still known to a later lacp on the same home", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "lacp-keys-" })
      const fake = yield* Fake.make
      const serve = startWith(LettaAppServer.layerConnection(fake.connection, fake.cli), {
        config: { agentId: Option.some(Fake.AGENT_ID) },
        host: { home, cwd: "/work" }
      })

      const before = yield* serve
      yield* before.request("initialize", initializeHybrid)
      const sessionId = (yield* before.request("session/new", { cwd: "/work" })).result.sessionId as string
      const first = yield* prompt(before, sessionId, "hello", "key-1")
      // A slash command's message is not stored, so its key is not kept past the session.
      yield* endTurn(fake, before)
      const from = (yield* before.updates).length
      yield* prompt(before, sessionId, "/compact", "key-command")
      yield* ended(before, from)

      const after = yield* serve
      yield* after.request("initialize", initializeHybrid)
      assert.isUndefined((yield* after.request("session/resume", { sessionId, cwd: "/work" })).error)
      const retry = yield* prompt(after, sessionId, "hello", "key-1")
      assert.deepStrictEqual(retry.result, first.result)
      assert.deepStrictEqual(yield* contents(fake), ["hello"])
      assert.deepStrictEqual(yield* userMessages(after), [])

      // A key the record does not have is a new prompt.
      const other = yield* prompt(after, sessionId, "more", "key-2")
      assert.notStrictEqual(other.result.messageId, first.result.messageId)
      assert.deepStrictEqual(yield* contents(fake), ["hello", "more"])
      yield* endTurn(fake, after)
      yield* prompt(after, sessionId, "/compact", "key-command")
      assert.strictEqual((yield* sent(fake, "execute_command")).length, 2)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

describe("idempotencyKey (ACP v1)", () => {
  it.live("v1 has no idempotency key: the field is ignored and every prompt runs", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV1(fake)
      for (const attempt of [1, 2]) {
        const request = yield* send(client, sessionId, "hello", "key-1")
        yield* inputs(fake).pipe(
          Effect.repeat({ until: (all) => all.length === attempt, schedule: Schedule.spaced("5 millis") })
        )
        yield* fake.emit(Fake.turnFinished(yield* fake.conversation))
        assert.deepStrictEqual((yield* request.response).result, { stopReason: "end_turn" })
      }
      const all = yield* inputs(fake)
      assert.deepStrictEqual(Arr.map(all, (input) => input.content), ["hello", "hello"])
      assert.notStrictEqual(all[0]?.id, all[1]?.id)
    }))

  it.live("a duplicate receipt from Letta ends a v1 prompt instead of leaving it unanswered", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV1(fake)
      yield* fake.on("input", () => ({
        success: true,
        accepted: true,
        disposition: "started",
        duplicate_owner_live: false
      }))
      assert.deepStrictEqual((yield* prompt(client, sessionId, "hello")).result, { stopReason: "end_turn" })
    }))
})
