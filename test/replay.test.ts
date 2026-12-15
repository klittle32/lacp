/**
 * History replay: what reaches the client, in which order, while a session's
 * history is replayed, and whether the replay reached the start of the
 * conversation. A session's live events are held for the replay and follow it.
 */
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Fiber, Option, pipe, Ref, Scheduler, String as Str } from "effect"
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
const isMarker = (u: any) => u.sessionUpdate === "replay_complete"
/** A chunk by its text, anything else by its kind. */
const label = (u: any): string => isChunk(u) ? u.content.text : u.sessionUpdate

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

/** Letta answers the input while replay holds the prompt echo and running state. */
const acceptingDuringReplay = Effect.fnUntraced(function*(
  disposition: "queued" | "started",
  frames: ReadonlyArray<"dequeue" | "echo" | "finish">
) {
  const fake = yield* Fake.make
  const client = yield* start(fake)
  yield* client.request("initialize", initializeHybrid)
  yield* client.request("session/resume", resume)
  yield* fake.on("input", () => ({ success: true, accepted: true, disposition }))
  const receipt = yield* fake.gate("input")
  const prompt = yield* client.agent.prompt(CONVERSATION, [{ type: "text", text: "next" }]).pipe(
    // Opening the receipt runs the prompt up to its next wait (the replay permit).
    Effect.provideService(Scheduler.PreventSchedulerYield, true),
    Effect.forkChild({ startImmediately: true })
  )
  yield* receipt.entered
  const input = (yield* fake.waitFor(isInput)) as any
  const id = input.payload.messages[0].client_message_id
  const replay = yield* fake.gate("conversation_messages_list")
  const resumed = yield* client.start("session/resume", resumeWithReplay)
  yield* replay.entered
  yield* receipt.open

  const events = {
    finish: Fake.turnFinished(CONVERSATION, "cancelled", { turn_id: "first" }),
    dequeue: { ...Fake.queue(CONVERSATION, []), removed: [{ client_message_id: id, disposition: "dequeued" }] },
    echo: Fake.delta(CONVERSATION, { message_type: "user_message", id: "u", otid: id, content: "next" })
  }
  for (const frame of frames) yield* fake.emit(events[frame])
  // The frame fiber can answer an unknown tool without emitting to ACP. Its reply
  // proves that all the frames above were processed while replay still held the gate.
  yield* fake.emit({
    type: "external_tool_call_request",
    runtime: Fake.runtime(CONVERSATION),
    request_id: "barrier",
    tool_call_id: "barrier",
    tool_name: "missing",
    input: {}
  })
  yield* fake.waitFor((c) => c.type === "external_tool_call_response").pipe(Effect.ensuring(replay.open))
  assert.isDefined((yield* resumed.response).result)
  const handle = yield* Fiber.join(prompt)
  return { fake, client, handle }
})

describe("prompt acceptance during replay", () => {
  for (const start of ["dequeue", "echo"] as const) {
    it.live(`ignores an earlier finish before the queued prompt's ${start}`, () =>
      Effect.gen(function*() {
        const { client, fake, handle } = yield* acceptingDuringReplay("queued", ["finish", start])
        const completion = yield* handle.completion.pipe(Effect.forkChild({ startImmediately: true }))
        assert.isUndefined(completion.pollUnsafe())
        assert.strictEqual(yield* client.agent.foreground(CONVERSATION), "running")
        yield* fake.emit(Fake.turnFinished(CONVERSATION, "end_turn", { turn_id: "next" }))
        assert.strictEqual((yield* Fiber.join(completion)).stopReason, "end_turn")
      }))
  }

  it.live("keeps a queued prompt's own finish across a second start signal", () =>
    Effect.gen(function*() {
      const { handle } = yield* acceptingDuringReplay("queued", ["dequeue", "finish", "echo"])
      assert.strictEqual((yield* handle.completion).stopReason, "cancelled")
    }))

  it.live("keeps a started prompt's finish without a separate start signal", () =>
    Effect.gen(function*() {
      const { handle } = yield* acceptingDuringReplay("started", ["finish"])
      assert.strictEqual((yield* handle.completion).stopReason, "cancelled")
    }))

  it.live("a terminal loop_error during replay leaves foreground idle; cancel clears", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", initializeHybrid)
      yield* client.request("session/resume", resume)
      yield* fake.on("input", () => ({ success: true, accepted: true, disposition: "started" }))
      const receipt = yield* fake.gate("input")
      const prompt = yield* client.agent.prompt(CONVERSATION, [{ type: "text", text: "next" }]).pipe(
        Effect.provideService(Scheduler.PreventSchedulerYield, true),
        Effect.forkChild({ startImmediately: true })
      )
      yield* receipt.entered
      const input = (yield* fake.waitFor(isInput)) as any
      const id = input.payload.messages[0].client_message_id as string
      const replay = yield* fake.gate("conversation_messages_list")
      const resumed = yield* client.start("session/resume", resumeWithReplay)
      yield* replay.entered
      // Terminal loop_error while Submitted: completeTurn waits on the live gate first.
      yield* fake.emit(Fake.delta(CONVERSATION, {
        message_type: "loop_error",
        message: "provider error",
        is_terminal: true,
        client_message_ids: [id]
      }))
      yield* fake.emit({
        type: "external_tool_call_request",
        runtime: Fake.runtime(CONVERSATION),
        request_id: "barrier",
        tool_call_id: "barrier",
        tool_name: "missing",
        input: {}
      })
      const barrier = fake.waitFor((c) => c.type === "external_tool_call_response").pipe(
        Effect.timeout("200 millis"),
        Effect.option
      )
      yield* Effect.sleep("20 millis")
      yield* receipt.open
      yield* Effect.sleep("20 millis")
      yield* replay.open
      yield* barrier
      assert.isDefined((yield* resumed.response).result)
      const handle = yield* Fiber.join(prompt)
      const completion = yield* handle.completion
      yield* client.dispatched
      assert.strictEqual(completion.stopReason, "error")
      assert.strictEqual(Option.getOrUndefined(completion.error)?.message, "provider error")
      assert.strictEqual(yield* client.agent.foreground(CONVERSATION), "idle")
      yield* client.notify("session/cancel", { sessionId: CONVERSATION })
      yield* client.dispatched
      assert.strictEqual(yield* client.agent.foreground(CONVERSATION), "idle")
    }))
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
      // Nothing of the v2 replay reaches a v1 client: no emptied message, no marker.
      assert.deepStrictEqual(
        Arr.filter(updates, (u) => isMarker(u) || Str.endsWith(u.sessionUpdate, "_message")),
        []
      )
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
      // Nothing live before the marker: it sits between the last of the history and the first live event.
      assert.deepStrictEqual(
        pipe(yield* settled(client), Arr.filter((u) => isChunk(u) || isMarker(u)), Arr.map(label)),
        ["History h1", "History h2", "replay_complete", "Live"]
      )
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
      // History first and whole, each message emptied before its chunk, then the marker, then the
      // held events in the order they were sent, then the resume's own snapshot of the state,
      // which by then is the state the client was told.
      assert.deepStrictEqual(after, [
        { sessionUpdate: "agent_message", messageId: "h1", content: [] },
        { sessionUpdate: "agent_message_chunk", messageId: "h1", content: { type: "text", text: "History h1" } },
        { sessionUpdate: "agent_message", messageId: "h2", content: [] },
        { sessionUpdate: "agent_message_chunk", messageId: "h2", content: { type: "text", text: "History h2" } },
        { sessionUpdate: "replay_complete" },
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
      // A replay that failed is never marked as complete.
      assert.deepStrictEqual(Arr.filter(yield* settled(client), isMarker), [])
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
      assert.deepStrictEqual(Arr.filter(yield* settled(client), isMarker), [])
    }))
})

describe("replay reports whether it reached the start of the conversation", () => {
  const load = (client: TestClient, replay = true) =>
    client.agent.loadSession({ sessionId: CONVERSATION, cwd: "/work", roots: [], replay, mcpServers: [] }).pipe(
      Effect.map((setup) => setup.history)
    )

  const opened = Effect.gen(function*() {
    const fake = yield* Fake.make
    const client = yield* start(fake)
    yield* client.request("initialize", initializeV1)
    return { fake, client }
  })

  it.live("keeps identical chunks on separate pages with advancing cursors", () =>
    Effect.gen(function*() {
      const { fake, client } = yield* opened
      let calls = 0
      yield* fake.on("conversation_messages_list", () => ({
        ...history([]),
        messages: [{ ...row("m1"), content: "ha" }],
        has_more: ++calls === 1,
        next_before: calls === 1 ? "c1" : null
      }))
      assert.deepStrictEqual(yield* load(client), Option.some({ complete: true }))
      assert.deepStrictEqual(chunkTexts(yield* settled(client)), ["ha", "ha"])
    }))

  for (const repeated of [false, true]) {
    it.live(`keeps separate chunks of the same message but skips page overlap (repeated: ${repeated})`, () =>
      Effect.gen(function*() {
        const { fake, client } = yield* opened
        let calls = 0
        yield* fake.on("conversation_messages_list", () =>
          ++calls === 1
            ? { ...history(["m2"]), has_more: true, next_before: "m2" }
            : {
              ...history([]),
              has_more: repeated,
              next_before: repeated ? "m2" : null,
              messages: [row("m2"), { ...row("m1"), content: "end" }, { ...row("m1"), content: "start" }]
            })
        assert.deepStrictEqual(yield* load(client), Option.some({ complete: !repeated }))
        assert.deepStrictEqual(chunkTexts(yield* settled(client)), ["start", "end", "History m2"])
      }))
  }

  for (const empty of [false, true]) {
    it.live(`stops at a repeated cursor without duplicating rows (empty page: ${empty})`, () =>
      Effect.gen(function*() {
        const { fake, client } = yield* opened
        let calls = 0
        yield* fake.on("conversation_messages_list", () => {
          calls++
          return {
            ...history(calls > 1 && empty ? [] : ["m1"]),
            has_more: calls < 4,
            next_before: "m1"
          }
        })
        assert.deepStrictEqual(yield* load(client), Option.some({ complete: false }))
        assert.strictEqual(calls, 2)
        assert.deepStrictEqual(chunkTexts(yield* settled(client)), ["History m1"])
      }))
  }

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
      const setup = yield* client.agent.loadSession({
        sessionId,
        cwd: "/work",
        roots: [],
        replay: true,
        mcpServers: []
      })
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

  for (const cursor of [null, "m1", "next"]) {
    it.live(`validates an empty lookahead at the cap (cursor: ${cursor})`, () =>
      Effect.gen(function*() {
        const { fake, client } = yield* opened
        const pages = paged(REPLAY_PAGE_CAP * PAGE_SIZE, { moreAtEnd: true })
        let advanced = false
        yield* fake.on("conversation_messages_list", (command: any) => {
          if (command.query.before === "m1") return { ...history([]), has_more: true, next_before: cursor }
          if (command.query.before === "next") {
            advanced = true
            return history(["older"])
          }
          return pages(command)
        })
        assert.deepStrictEqual(yield* load(client), Option.some({ complete: false }))
        assert.strictEqual(advanced, cursor === "next")
      }))
  }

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

/** A v2 client that presents notices, as Zed does: no quirk applies to its name. */
const initializeV2 = { protocolVersion: 2, info: { name: "some-editor", version: "1.0.0" }, capabilities: {} }

/**
 * A v2 `session/resume`: its response, and the updates the client had been
 * sent when the response arrived (without the session's commands, which
 * follow a setup a moment later).
 */
const resumed = (client: TestClient, params: unknown) =>
  Effect.gen(function*() {
    const from = (yield* settled(client)).length
    const response = yield* client.request("session/resume", params)
    const before = Arr.filter(
      (yield* client.updates).slice(from),
      (u) => u.sessionUpdate !== "available_commands_update"
    )
    return { response, before }
  })

const kinds = (updates: ReadonlyArray<any>) => Arr.map(updates, (u) => u.sessionUpdate as string)

describe("an ACP v2 replay ends with replay_complete", () => {
  it.live("marks an empty history: the marker, then what is not history, then the state, then the response", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV2)
      const { before, response } = yield* resumed(client, resumeWithReplay)
      assert.isDefined(response.result)
      assert.deepStrictEqual(before, [
        { sessionUpdate: "replay_complete" },
        { sessionUpdate: "session_info_update", title: "Earlier work" },
        { sessionUpdate: "state_update", state: "idle" }
      ])
    }))

  it.live("sends the state and no marker when no replay was asked for", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.on("conversation_messages_list", () => history(["h1"]))
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV2)
      const first = yield* resumed(client, resume)
      assert.deepStrictEqual(first.before, [
        { sessionUpdate: "session_info_update", title: "Earlier work" },
        { sessionUpdate: "state_update", state: "idle" }
      ])
      // The same for a session that is open, and for an explicit null.
      const again = yield* resumed(client, { ...resume, replayFrom: null })
      assert.deepStrictEqual(again.before, [{ sessionUpdate: "state_update", state: "idle" }])
      assert.deepStrictEqual(Arr.filter(yield* settled(client), isMarker), [])
      assert.deepStrictEqual(yield* pageRequests(fake), [])
    }))

  it.live("marks the replay of a session that has no conversation yet", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV2)
      const sessionId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId
      const replay = { sessionId, cwd: "/work", replayFrom: { type: "start" } }
      // Open on this connection, then opened anew: one marker each time.
      const open = yield* resumed(client, replay)
      assert.deepStrictEqual(open.before, [
        { sessionUpdate: "replay_complete" },
        { sessionUpdate: "state_update", state: "idle" }
      ])
      yield* client.request("session/close", { sessionId })
      const reopened = yield* resumed(client, replay)
      assert.deepStrictEqual(reopened.before, [
        { sessionUpdate: "replay_complete" },
        { sessionUpdate: "state_update", state: "idle" }
      ])
    }))

  it.live("sends one marker per resume, after the last message of a long history", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.on("conversation_messages_list", paged(250))
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV2)
      const { before } = yield* resumed(client, resumeWithReplay)
      // 250 messages, each emptied and then sent, and nothing else before the marker.
      assert.deepStrictEqual(kinds(before.slice(500)), ["replay_complete", "session_info_update", "state_update"])
      assert.deepStrictEqual(
        Arr.dedupe(kinds(before.slice(0, 500))),
        ["agent_message", "agent_message_chunk"]
      )
      assert.deepStrictEqual(before[498], { sessionUpdate: "agent_message", messageId: "m250", content: [] })
      assert.strictEqual(label(before[499]), "History m250")
    }))

  it.live("tells the client after the marker that a history past the cap was cut", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const cap = REPLAY_PAGE_CAP * PAGE_SIZE
      yield* fake.on("conversation_messages_list", paged(cap + 250))
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV2)
      const { before, response } = yield* resumed(client, resumeWithReplay)
      assert.isDefined(response.result)
      assert.strictEqual(chunkTexts(before).length, cap)
      assert.strictEqual(label(before[2 * cap - 1]), `History m${cap + 250}`)
      assert.deepStrictEqual(before.slice(2 * cap), [
        { sessionUpdate: "replay_complete" },
        {
          sessionUpdate: "notice",
          severity: "warning",
          title: "Older messages are not shown",
          description: `This conversation is longer than its replay: only its latest ${cap} messages were sent.`
        },
        { sessionUpdate: "session_info_update", title: "Earlier work" },
        { sessionUpdate: "state_update", state: "idle" }
      ])
    }))

  it.live("says nothing after the marker of a history that ends exactly at the cap", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const cap = REPLAY_PAGE_CAP * PAGE_SIZE
      yield* fake.on("conversation_messages_list", paged(cap))
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV2)
      const { before } = yield* resumed(client, resumeWithReplay)
      assert.deepStrictEqual(kinds(before.slice(2 * cap)), ["replay_complete", "session_info_update", "state_update"])
    }))

  it.live("tells T3 Code of a cut history with a finished tool call, after the same marker", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const cap = REPLAY_PAGE_CAP * PAGE_SIZE
      yield* fake.on("conversation_messages_list", paged(cap + 1))
      const client = yield* start(fake)
      yield* client.request("initialize", initializeHybrid)
      const { before } = yield* resumed(client, resumeWithReplay)
      const after = before.slice(2 * cap)
      assert.deepStrictEqual(kinds(after), [
        "replay_complete",
        "tool_call_update",
        "session_info_update",
        "state_update"
      ])
      assert.strictEqual(after[1].title, "Older messages are not shown")
      assert.strictEqual(after[1].status, "completed")
    }))

  it.live("sends no marker and no state for a replay that fails part way, and fails the request", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const all = paged(250)
      yield* fake.on(
        "conversation_messages_list",
        (command: any) =>
          command.query.before === undefined ? all(command) : { success: false, error: "history unavailable" }
      )
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV2)
      const { before, response } = yield* resumed(client, resumeWithReplay)
      assert.isDefined(response.error)
      assert.deepStrictEqual(before, [])
      assert.deepStrictEqual(yield* settled(client), [])
    }))

  it.live("marks the replay of a session whose turn is running, and then reports that it is running", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.on("conversation_messages_list", () => history(["h1"]))
      const client = yield* start(fake)
      yield* openWithTurn(fake, client)
      const { before, response } = yield* resumed(client, resumeWithReplay)
      assert.isDefined(response.result)
      assert.deepStrictEqual(before, [
        { sessionUpdate: "agent_message", messageId: "h1", content: [] },
        { sessionUpdate: "agent_message_chunk", messageId: "h1", content: { type: "text", text: "History h1" } },
        { sessionUpdate: "replay_complete" },
        { sessionUpdate: "state_update", state: "running" }
      ])
    }))
})

describe("an ACP v2 replay empties each message before its chunks", () => {
  /** Stored rows, oldest first, as `conversation_messages_list` returns them (newest first). */
  const stored = (rows: ReadonlyArray<Record<string, unknown>>) => () => ({
    success: true,
    has_more: false,
    next_before: null,
    messages: Arr.reverse(Arr.map(rows, (r) => ({ date: "", ...r })))
  })

  it.live("sends the emptied message, thought or user message with the id of the chunks that follow", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.on(
        "conversation_messages_list",
        stored([
          { message_type: "user_message", id: "row-1", otid: "prompt-1", content: "Question" },
          // A thought and the answer it led to share Letta's id, and an answer can span rows.
          { message_type: "reasoning_message", id: "step-1", reasoning: "Thinking" },
          { message_type: "assistant_message", id: "step-1", content: "Answer, " },
          { message_type: "assistant_message", id: "step-1", content: "continued" },
          { message_type: "user_message", id: "row-2", content: "Thanks" }
        ])
      )
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV2)
      const { before } = yield* resumed(client, resumeWithReplay)
      const text = (value: string) => ({ type: "text", text: value })
      assert.deepStrictEqual(before.slice(0, 10), [
        { sessionUpdate: "user_message", messageId: "prompt-1", content: [] },
        { sessionUpdate: "user_message_chunk", messageId: "prompt-1", content: text("Question") },
        { sessionUpdate: "agent_thought", messageId: "step-1", content: [] },
        { sessionUpdate: "agent_thought_chunk", messageId: "step-1", content: text("Thinking") },
        { sessionUpdate: "agent_message", messageId: "step-1", content: [] },
        { sessionUpdate: "agent_message_chunk", messageId: "step-1", content: text("Answer, ") },
        // The same message goes on: it is not emptied again.
        { sessionUpdate: "agent_message_chunk", messageId: "step-1", content: text("continued") },
        { sessionUpdate: "user_message", messageId: "row-2", content: [] },
        { sessionUpdate: "user_message_chunk", messageId: "row-2", content: text("Thanks") },
        { sessionUpdate: "replay_complete" }
      ])
    }))

  it.live("empties replayed user messages also when prompts are not echoed", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.on(
        "conversation_messages_list",
        stored([{ message_type: "user_message", id: "row-1", otid: "prompt-1", content: "Question" }])
      )
      const client = yield* start(fake, { echoPrompts: false })
      yield* client.request("initialize", initializeV2)
      const { before } = yield* resumed(client, resumeWithReplay)
      assert.deepStrictEqual(kinds(before.slice(0, 3)), ["user_message", "user_message_chunk", "replay_complete"])
    }))

  /**
   * A client's messages after applying updates as ACP v2 describes: a message
   * update with `content` replaces what the message holds, a chunk appends to it.
   */
  const reduce = (updates: ReadonlyArray<any>) => {
    const messages = new Map<string, { readonly kind: string; text: string }>()
    const entry = (kind: string, messageId: string) => {
      const key = `${kind}:${messageId}`
      const known = messages.get(key)
      if (known !== undefined) return known
      const created = { kind, text: "" }
      messages.set(key, created)
      return created
    }
    const textOf = (blocks: ReadonlyArray<any>) => Arr.join(Arr.map(blocks, (b) => b.text as string), "")
    for (const u of updates) {
      const kind = pipe(u.sessionUpdate as string, Str.replace("_chunk", ""))
      if (kind !== "user_message" && kind !== "agent_message" && kind !== "agent_thought") continue
      const message = entry(kind, u.messageId)
      if (Str.endsWith(u.sessionUpdate, "_chunk")) message.text += textOf([u.content])
      else if (u.content !== undefined) message.text = textOf(u.content ?? [])
    }
    return Arr.fromIterable(messages.values())
  }

  it.live("leaves each message once on a client that already held it, however often it is replayed", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", initializeV2)
      yield* client.request("session/resume", resume)
      // A live turn: the client holds its prompt and the answer, under the ids Letta stores them by.
      const prompted = yield* client.request("session/prompt", { sessionId: CONVERSATION, prompt: text("hello") })
      const promptId: string = prompted.result.messageId
      yield* fake.waitFor(isInput)
      yield* fake.emit(Fake.delta(CONVERSATION, { message_type: "reasoning_message", id: "a1", reasoning: "Hm" }))
      yield* fake.emit(Fake.delta(CONVERSATION, { message_type: "assistant_message", id: "a1", content: "Hi " }))
      yield* fake.emit(Fake.delta(CONVERSATION, { message_type: "assistant_message", id: "a1", content: "there" }))
      yield* fake.emit(Fake.turnFinished(CONVERSATION))
      // The end of the turn, not the idle state the resume reported.
      yield* client.update((u) => idle(u) && u.stopReason === "end_turn")
      const held = [
        { kind: "user_message", text: "hello" },
        { kind: "agent_thought", text: "Hm" },
        { kind: "agent_message", text: "Hi there" }
      ]
      assert.deepStrictEqual(reduce(yield* settled(client)), held)

      yield* fake.on(
        "conversation_messages_list",
        stored([
          { message_type: "user_message", id: "row-1", otid: promptId, content: "hello" },
          { message_type: "reasoning_message", id: "a1", reasoning: "Hm" },
          { message_type: "assistant_message", id: "a1", content: "Hi there" }
        ])
      )
      yield* client.request("session/resume", resumeWithReplay)
      yield* client.request("session/resume", resumeWithReplay)
      const all = yield* settled(client)
      assert.strictEqual(Arr.filter(all, isMarker).length, 2)
      assert.deepStrictEqual(reduce(all), held)
      // The emptying updates are what keeps it so: without them the same client holds each text three times.
      const withoutEmptying = Arr.filter(all, (u) => !(Arr.isArray(u.content) && u.content.length === 0))
      assert.deepStrictEqual(reduce(withoutEmptying), [
        { kind: "user_message", text: "hellohellohello" },
        { kind: "agent_thought", text: "HmHmHm" },
        { kind: "agent_message", text: "Hi thereHi thereHi there" }
      ])
    }))
})

describe("a v1 session/load is what it was", () => {
  it.live("sends a v1 client that presents notices a cut history as chunks and nothing more", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const cap = REPLAY_PAGE_CAP * PAGE_SIZE
      yield* fake.on("conversation_messages_list", paged(cap + 1))
      const client = yield* start(fake)
      yield* client.request("initialize", {
        ...initializeV1,
        clientCapabilities: { ...initializeV1.clientCapabilities, session: { notices: {} } }
      })
      const loaded = yield* client.request("session/load", { ...resume, mcpServers: [] })
      assert.isDefined(loaded.result)
      const updates = yield* settled(client)
      assert.deepStrictEqual(Arr.dedupe(kinds(updates.slice(0, cap))), ["agent_message_chunk"])
      assert.deepStrictEqual(updates[0], {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "History m2" },
        messageId: "m2"
      })
      assert.deepStrictEqual(updates[cap], { sessionUpdate: "session_info_update", title: "Earlier work" })
      assert.deepStrictEqual(
        Arr.filter(
          kinds(updates),
          (kind) => kind === "replay_complete" || kind === "notice" || Str.endsWith(kind, "_message")
        ),
        []
      )
    }))
})
