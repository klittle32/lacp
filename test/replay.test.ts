/**
 * History replay: what reaches the client, in which order, while a session's
 * history is replayed, and whether the replay reached the start of the
 * conversation. A session's live events are held for the replay and follow it.
 */
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Fiber, Option, pipe, Ref, String as Str } from "effect"
import { REPLAY_PAGE_CAP } from "../src/agent/Agent.ts"
import { PAGE_SIZE } from "../src/letta/History.ts"
import {
  idle,
  initializeHybrid,
  initializeV1,
  isInput,
  sent,
  start,
  type TestClient,
  text
} from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

const CONVERSATION = "conv-old"
const resume = { sessionId: CONVERSATION, cwd: "/work" }
const resumeWithReplay = { ...resume, replayFrom: { type: "start" } }

const row = (id: string) => ({ id, message_type: "assistant_message", content: `History ${id}`, date: "" })

/** One page of history, newest first, that is all of it. */
const history = (ids: ReadonlyArray<string>) => ({
  success: true,
  has_more: false,
  next_before: null,
  messages: Arr.map(ids, row)
})

/** Answers `conversation_messages_list` for a conversation of `total` messages (`m1` the oldest), a page at a time. */
const paged = (total: number, options: { readonly moreAtEnd?: boolean } = {}) => (command: any) => {
  const before: number = command.query.before === undefined ? total + 1 : Number(command.query.before.slice(1))
  const ids = pipe(
    Arr.range(1, PAGE_SIZE),
    Arr.map((offset) => before - offset),
    Arr.filter((n) => n >= 1)
  )
  const oldest = ids.at(-1) ?? 1
  // Some servers say "more" whenever a page is full, even when nothing is older.
  const more = oldest > 1 || (options.moreAtEnd === true && ids.length === PAGE_SIZE)
  return {
    success: true,
    has_more: more,
    next_before: more ? `m${oldest}` : null,
    messages: Arr.map(ids, (n) => row(`m${n}`))
  }
}

const say = (fake: Fake.FakeLetta, id: string, content: string) =>
  fake.emit(Fake.delta(CONVERSATION, { message_type: "assistant_message", id, otid: `o-${id}`, content }))

const isChunk = (u: any) => u.sessionUpdate === "agent_message_chunk"
const chunkTexts = (updates: ReadonlyArray<any>) =>
  pipe(updates, Arr.filter(isChunk), Arr.map((u) => u.content.text as string))
const saying = (content: string) => (u: any) => isChunk(u) && u.content.text === content

/**
 * The updates so far, once the test client has recorded everything the server
 * wrote before answering a request made now.
 */
const settled = (client: TestClient) => client.dispatched.pipe(Effect.andThen(client.updates))

/**
 * The settled updates from index `from` on, without the session's commands:
 * those follow a session's setup a moment later, whatever else is going on.
 */
const since = (client: TestClient, from: number) =>
  settled(client).pipe(
    Effect.map((updates) => Arr.filter(updates.slice(from), (u) => u.sessionUpdate !== "available_commands_update"))
  )

/** The messages of the `conversation_messages_list` requests sent so far. */
const pageRequests = (fake: Fake.FakeLetta) => sent(fake, "conversation_messages_list")

/** An open session on the stored conversation with a turn running, which has said "Before". */
const openWithTurn = (fake: Fake.FakeLetta, client: TestClient) =>
  Effect.gen(function*() {
    yield* client.request("initialize", initializeHybrid)
    yield* client.request("session/resume", resume)
    yield* client.request("session/prompt", { sessionId: CONVERSATION, prompt: text("hello") })
    yield* fake.waitFor(isInput)
    yield* say(fake, "a1", "Before")
    yield* client.update(saying("Before"))
    return (yield* settled(client)).length
  })

describe("replay holds the session's live events", () => {
  it.live("replays an empty history as nothing, and the session then runs as usual", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV1)
      const loaded = yield* client.request("session/load", { ...resume, mcpServers: [] })
      assert.isDefined(loaded.result)
      assert.deepStrictEqual(chunkTexts(yield* settled(client)), [])

      const prompted = yield* client.start("session/prompt", { sessionId: CONVERSATION, prompt: text("hello") })
      yield* fake.waitFor(isInput)
      yield* say(fake, "a1", "Live")
      yield* fake.emit(Fake.turnFinished(CONVERSATION))
      assert.strictEqual((yield* prompted.response).result.stopReason, "end_turn")
      assert.deepStrictEqual(chunkTexts(yield* settled(client)), ["Live"])
    }))

  it.live("sends a v1 session/load the same updates as before: history oldest first, then the title", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.on("conversation_messages_list", () => history(["h2", "h1"]))
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV1)
      yield* client.request("session/load", { ...resume, mcpServers: [] })
      const updates = yield* settled(client)
      assert.deepStrictEqual(updates.slice(0, 3), [
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "History h1" }, messageId: "h1" },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "History h2" }, messageId: "h2" },
        { sessionUpdate: "session_info_update", title: "Earlier work" }
      ])
      // What follows is the session's setup (commands, options), as for any v1 session.
      assert.deepStrictEqual(
        Arr.filter(
          updates.slice(3),
          (u) => Str.endsWith(u.sessionUpdate, "_chunk") || Str.startsWith(u.sessionUpdate, "tool")
        ),
        []
      )
    }))

  it.live("holds what Letta sends a session that is still opening until its history is out", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.on("conversation_messages_list", () => history(["h2", "h1"]))
      const replaying = yield* fake.gate("conversation_messages_list")
      const client = yield* start(fake)
      yield* client.request("initialize", initializeHybrid)
      const resumed = yield* client.start("session/resume", resumeWithReplay)
      yield* replaying.entered
      // The runtime has started: Letta may already be running a turn of its own in it.
      yield* say(fake, "a1", "Live")
      yield* Effect.sleep("50 millis")
      assert.deepStrictEqual(yield* settled(client), [])

      yield* replaying.open
      assert.isDefined((yield* resumed.response).result)
      yield* client.update(saying("Live"))
      assert.deepStrictEqual(chunkTexts(yield* settled(client)), ["History h1", "History h2", "Live"])
    }))

  it.live("holds a running turn's events, whichever fiber sends them, while an open session is replayed", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.on("conversation_messages_list", () => history(["h2", "h1"]))
      const client = yield* start(fake)
      const from = yield* openWithTurn(fake, client)

      const replaying = yield* fake.gate("conversation_messages_list")
      const resumed = yield* client.start("session/resume", resumeWithReplay)
      yield* replaying.entered
      // The frame fiber's output, then the end of the turn from a cancellation's fiber.
      yield* say(fake, "a2", "During")
      yield* client.notify("session/cancel", { sessionId: CONVERSATION })
      yield* fake.waitFor((c) => c.type === "abort_message")
      yield* Effect.sleep("50 millis")
      assert.deepStrictEqual(yield* since(client, from), [])

      yield* replaying.open
      assert.isDefined((yield* resumed.response).result)
      const after = yield* since(client, from)
      // History first and whole, then the held events in the order they were sent, then the
      // resume's own snapshot of the state, which by then is the state the client was told.
      assert.deepStrictEqual(after, [
        { sessionUpdate: "agent_message_chunk", messageId: "h1", content: { type: "text", text: "History h1" } },
        { sessionUpdate: "agent_message_chunk", messageId: "h2", content: { type: "text", text: "History h2" } },
        { sessionUpdate: "agent_message_chunk", messageId: "o-a2", content: { type: "text", text: "During" } },
        { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" },
        { sessionUpdate: "state_update", state: "idle" }
      ])
    }))

  it.live("asks for a permission that arrives during a replay only after the history", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.on("conversation_messages_list", () => history(["h1"]))
      const client = yield* start(fake)
      yield* openWithTurn(fake, client)

      const replaying = yield* fake.gate("conversation_messages_list")
      const resumed = yield* client.start("session/resume", resumeWithReplay)
      yield* replaying.entered
      yield* fake.emit({
        type: "control_request",
        runtime: Fake.runtime(CONVERSATION),
        request_id: "perm-1",
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" }, tool_call_id: "tc-1" }
      })
      yield* Effect.sleep("50 millis")
      assert.deepStrictEqual(yield* client.agentRequests, [])

      const asked = yield* client.next((m) => m.method === "session/request_permission").pipe(Effect.forkChild)
      yield* replaying.open
      assert.isDefined((yield* resumed.response).result)
      yield* Fiber.join(asked)
      // The client's answer reaches Letta as usual.
      const answer =
        (yield* fake.waitFor((c: any) => c.type === "input" && c.payload.kind === "approval_response")) as any
      assert.strictEqual(answer.payload.request_id, "perm-1")
      assert.strictEqual(answer.payload.decision.behavior, "allow")
    }))

  it.live("delivers the held events of a replay that failed, and leaves the turn running", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.on("conversation_messages_list", () => ({ success: false, error: "history unavailable" }))
      const client = yield* start(fake)
      const from = yield* openWithTurn(fake, client)

      const replaying = yield* fake.gate("conversation_messages_list")
      const resumed = yield* client.start("session/resume", resumeWithReplay)
      yield* replaying.entered
      yield* say(fake, "a2", "During")
      yield* Effect.sleep("50 millis")
      assert.deepStrictEqual(yield* since(client, from), [])

      yield* replaying.open
      assert.isDefined((yield* resumed.response).error)
      yield* client.update(saying("During"), from)
      // The turn is still the session's, and ends as usual.
      yield* say(fake, "a3", "After")
      yield* fake.emit(Fake.turnFinished(CONVERSATION))
      const ended = yield* client.update(idle, from)
      assert.strictEqual(ended.stopReason, "end_turn")
      assert.deepStrictEqual(chunkTexts(yield* since(client, from)), ["During", "After"])
      assert.strictEqual(yield* fake.runtimes, 1)

      assert.isDefined(
        (yield* client.request("session/prompt", { sessionId: CONVERSATION, prompt: text("again") })).result
      )
    }))

  it.live("delivers the held events of a replay that was cancelled", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      const from = yield* openWithTurn(fake, client)

      const replaying = yield* fake.gate("conversation_messages_list")
      const stuck = yield* client.start("session/resume", resumeWithReplay)
      yield* replaying.entered
      yield* say(fake, "a2", "During")
      yield* client.notify("$/cancel_request", { requestId: stuck.id })
      assert.isDefined((yield* stuck.response).error)
      yield* client.update(saying("During"), from)
      yield* fake.emit(Fake.turnFinished(CONVERSATION))
      yield* client.update(idle, from)
    }))
})

describe("replay reports whether it reached the start of the conversation", () => {
  const load = (client: TestClient, replay = true) =>
    client.agent.loadSession({ sessionId: CONVERSATION, cwd: "/work", replay, mcpServers: [] }).pipe(
      Effect.map((setup) => setup.history)
    )

  const opened = Effect.gen(function*() {
    const fake = yield* Fake.make
    const client = yield* start(fake)
    yield* client.request("initialize", initializeV1)
    return { fake, client }
  })

  it.live("reports an empty history as complete, and no history when none was asked for", () =>
    Effect.gen(function*() {
      const { client } = yield* opened
      assert.deepStrictEqual(yield* load(client, false), Option.none())
      // The session is open now: replaying it again reports the same as opening it did.
      assert.deepStrictEqual(yield* load(client), Option.some({ complete: true }))
      yield* client.request("session/close", { sessionId: CONVERSATION })
      assert.deepStrictEqual(yield* load(client), Option.some({ complete: true }))
      assert.deepStrictEqual(chunkTexts(yield* settled(client)), [])
    }))

  it.live("reports a session that has no conversation yet as complete", () =>
    Effect.gen(function*() {
      const { client } = yield* opened
      const sessionId = (yield* client.request("session/new", { cwd: "/work", mcpServers: [] })).result.sessionId
      const setup = yield* client.agent.loadSession({ sessionId, cwd: "/work", replay: true, mcpServers: [] })
      assert.deepStrictEqual(setup.history, Option.some({ complete: true }))
    }))

  it.live("replays only the latest messages of a history past the cap, and reports it as cut", () =>
    Effect.gen(function*() {
      const { client, fake } = yield* opened
      const cap = REPLAY_PAGE_CAP * PAGE_SIZE
      yield* fake.on("conversation_messages_list", paged(cap + 250))
      assert.deepStrictEqual(yield* load(client), Option.some({ complete: false }))
      const replayed = chunkTexts(yield* settled(client))
      // The latest `cap` messages, oldest first: m251 to m1250.
      assert.strictEqual(replayed.length, cap)
      assert.strictEqual(replayed[0], "History m251")
      assert.strictEqual(replayed.at(-1), `History m${cap + 250}`)
      // One page past the cap is read, only to learn whether anything is older.
      assert.strictEqual((yield* pageRequests(fake)).length, REPLAY_PAGE_CAP + 1)
      // The same on the wire: history, then the title.
      assert.deepStrictEqual(
        Arr.map((yield* settled(client)).slice(cap, cap + 1), (u) => u.sessionUpdate),
        ["session_info_update"]
      )
    }))

  it.live("reports a history of exactly the cap as complete", () =>
    Effect.gen(function*() {
      const { client, fake } = yield* opened
      const cap = REPLAY_PAGE_CAP * PAGE_SIZE
      yield* fake.on("conversation_messages_list", paged(cap))
      assert.deepStrictEqual(yield* load(client), Option.some({ complete: true }))
      assert.strictEqual(chunkTexts(yield* settled(client)).length, cap)
      assert.strictEqual((yield* pageRequests(fake)).length, REPLAY_PAGE_CAP)
    }))

  it.live("reports a history of exactly the cap as complete when Letta offers one more, empty page", () =>
    Effect.gen(function*() {
      const { client, fake } = yield* opened
      const cap = REPLAY_PAGE_CAP * PAGE_SIZE
      yield* fake.on("conversation_messages_list", paged(cap, { moreAtEnd: true }))
      assert.deepStrictEqual(yield* load(client), Option.some({ complete: true }))
      assert.strictEqual(chunkTexts(yield* settled(client)).length, cap)
    }))

  it.live("reports one message past the cap as cut", () =>
    Effect.gen(function*() {
      const { client, fake } = yield* opened
      const cap = REPLAY_PAGE_CAP * PAGE_SIZE
      yield* fake.on("conversation_messages_list", paged(cap + 1))
      assert.deepStrictEqual(yield* load(client), Option.some({ complete: false }))
      const replayed = chunkTexts(yield* settled(client))
      assert.strictEqual(replayed.length, cap)
      assert.strictEqual(replayed[0], "History m2")
    }))

  it.live("replays a history that fails part way as nothing", () =>
    Effect.gen(function*() {
      const { client, fake } = yield* opened
      const all = paged(250)
      yield* fake.on(
        "conversation_messages_list",
        (command: any) =>
          command.query.before === undefined ? all(command) : { success: false, error: "history unavailable" }
      )
      const failed = yield* Effect.exit(load(client))
      assert.strictEqual(failed._tag, "Failure")
      assert.deepStrictEqual(yield* settled(client), [])
      assert.strictEqual((yield* Ref.get(fake.commands)).length > 0, true)
    }))
})
