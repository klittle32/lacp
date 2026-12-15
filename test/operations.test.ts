/**
 * A session's in-flight MCP tool calls and approval requests, addressed by
 * Letta's request id: interrupting one, a repeated id, the end of a turn and
 * the session closing.
 *
 * No ACP method interrupts one operation yet, so most tests drive a session's
 * frame fiber (`Frames.consume`) directly and call the interrupt functions on
 * the session.
 */
import { NodePath, NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Path, Ref, Schema, Scope } from "effect"
import { FetchHttpClient } from "effect/http"
import { AcpClient } from "../src/agent/Client.ts"
import * as Frames from "../src/agent/Frames.ts"
import * as Operations from "../src/agent/Operations.ts"
import { type Attachment, makeSession, type Session } from "../src/agent/Session.ts"
import * as Turn from "../src/agent/Turn.ts"
import * as TurnTrace from "../src/agent/TurnTrace.ts"
import type { PermissionDecision, SessionEvent } from "../src/domain/Events.ts"
import * as Bridge from "../src/mcp/Bridge.ts"
import type { McpServerConfig } from "../src/mcp/Config.ts"
import { initializeHybrid, sent, start, text } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

const { cwd, fixture } = Effect.runSync(
  Effect.gen(function*() {
    const path = yield* Path.Path
    const file = yield* path.fromFileUrl(new URL("./fixtures/mcp-hold-server.mjs", import.meta.url))
    return { fixture: file, cwd: path.dirname(file) }
  }).pipe(Effect.provide(NodePath.layer))
)

const holdServer: McpServerConfig = { _tag: "Stdio", name: "hold", command: process.execPath, args: [fixture], env: {} }

const TestLayer = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)

const CONVERSATION = "conv-operations"
const Keys = Schema.fromJsonString(Schema.Array(Schema.String))

const callRequest = (conversation: string, id: string, tool: string, input: Record<string, unknown>) => ({
  type: "external_tool_call_request",
  request_id: id,
  runtime: Fake.runtime(conversation),
  tool_call_id: `call-${id}`,
  tool_name: `mcp__hold__${tool}`,
  input
})

const approvalRequest = (id: string, toolCallId: string) => ({
  type: "control_request",
  request_id: id,
  runtime: Fake.runtime(CONVERSATION),
  request: {
    subtype: "can_use_tool",
    tool_name: "Bash",
    input: { command: "npm test", description: "Run tests" },
    tool_call_id: toolCallId,
    permission_suggestions: [],
    blocked_path: null
  }
})

/** Letta's results for the tool call `id`. */
const results = (fake: Fake.FakeLetta, id: string) =>
  sent(fake, "external_tool_call_response").pipe(Effect.map((all) => Arr.filter(all, (c) => c.request_id === id)))

const isResult = (id: string) => (c: any) => c.type === "external_tool_call_response" && c.request_id === id

/** Letta's answers to the approval `id`. */
const answers = (fake: Fake.FakeLetta, id: string) =>
  sent(fake, "input").pipe(
    Effect.map((all) => Arr.filter(all, (c) => c.payload.kind === "approval_response" && c.payload.request_id === id))
  )

const isAnswer = (id: string) => (c: any) =>
  c.type === "input" && c.payload.kind === "approval_response" && c.payload.request_id === id

/** Waits until `check` holds. */
const until = <E>(check: Effect.Effect<boolean, E>): Effect.Effect<void, E> =>
  Effect.flatMap(check, (ok) => ok ? Effect.void : Effect.sleep("5 millis").pipe(Effect.andThen(until(check))))

/** Long enough for an answer that should not come to have come. */
const settle = Effect.sleep("50 millis")

/** The client's side of one `session/request_permission`. */
interface Ask {
  readonly answer: Deferred.Deferred<PermissionDecision>
  cancelled: boolean
}

/**
 * A session on the hold server and a fake Letta, with its frame fiber
 * running and a turn in progress. The client keeps each permission request
 * pending until the test answers it.
 */
const setup = Effect.gen(function*() {
  const fake = yield* Fake.make
  const scope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
  const events = yield* Ref.make<ReadonlyArray<SessionEvent>>([])
  /** Permission requests by tool call, in the order they were made. */
  const asks = new Map<string, Array<Ask>>()
  const client = AcpClient.of({
    select: () => Effect.void,
    release: () => Effect.void,
    profile: Effect.succeedNone,
    emit: (_sessionId, event) => Ref.update(events, (all) => [...all, event]),
    requestPermission: (_sessionId, request) =>
      Effect.gen(function*() {
        const ask: Ask = { answer: yield* Deferred.make<PermissionDecision>(), cancelled: false }
        asks.set(request.toolCall.toolCallId, [...(asks.get(request.toolCall.toolCallId) ?? []), ask])
        return yield* Deferred.await(ask.answer).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              ask.cancelled = true
            })
          )
        )
      }),
    askQuestions: () => Effect.succeed({ _tag: "Declined" })
  })
  const deps: Frames.Deps = {
    config: { waitForBackground: false, backgroundGrace: Duration.millis(10) },
    client,
    uuid: Effect.succeed("00000000-0000-4000-8000-000000000000"),
    asksQuestions: Effect.succeed(false)
  }
  const mcp = yield* Bridge.connectAll([holdServer], {
    roots: [cwd],
    clientInfo: { name: "lacp-test", version: "0.0.0" }
  }).pipe(Scope.provide(scope))
  const session: Session = yield* makeSession({
    id: "session-operations",
    agentId: Fake.AGENT_ID,
    cwd,
    roots: [],
    toldRoots: Option.none(),
    scope,
    mcp,
    mcpServers: [holdServer],
    settings: {
      mode: Option.none(),
      model: Option.none(),
      effort: Option.none(),
      contextWindow: Option.none(),
      models: []
    },
    commands: [],
    path: yield* Path.Path
  })
  const attachment: Attachment = {
    generation: 1,
    scope: yield* Scope.fork(scope),
    connection: fake.connection,
    runtime: Fake.runtime(CONVERSATION)
  }
  session.attachment = Option.some(attachment)
  const subscription = yield* Scope.provide(fake.connection.subscribe, attachment.scope)
  yield* Frames.consume(deps, session, attachment, subscription).pipe(Effect.forkIn(attachment.scope))
  session.turn = Option.some({
    clientMessageId: "message-1",
    done: yield* Deferred.make<Turn.TurnResult>(),
    runs: new Set(),
    preexisting: new Set(),
    phase: Turn.Phase.Running(),
    error: Option.none(),
    began: 0,
    trace: yield* TurnTrace.begin(session.id),
    streamed: false,
    cancelRequested: false
  })
  session.foreground = "running"

  /** Starts a held tool call and waits until it is in flight. */
  const hold = (id: string, key = id) =>
    fake.emit(callRequest(CONVERSATION, id, "hold", { key })).pipe(
      Effect.andThen(until(Operations.has(session.mcpCalls, id)))
    )
  /** Lets the held call `key` finish. */
  const release = (key: string) => fake.emit(callRequest(CONVERSATION, `release-${key}`, "release", { key }))
  /** The held calls the MCP server was told to cancel. */
  const cancelled = (probe: string) =>
    Effect.gen(function*() {
      yield* fake.emit(callRequest(CONVERSATION, probe, "cancelled", {}))
      const response = (yield* fake.waitFor(isResult(probe))) as any
      return yield* Schema.decodeUnknownEffect(Keys)(response.result.content[0].text)
    })
  /** Sends an approval request and waits until the client has (`count` of) it. */
  const ask = (id: string, toolCallId: string, count = 1) =>
    fake.emit(approvalRequest(id, toolCallId)).pipe(
      Effect.andThen(until(Effect.sync(() => (asks.get(toolCallId)?.length ?? 0) >= count))),
      Effect.map(() => asks.get(toolCallId)?.[count - 1] as Ask)
    )
  const states = Ref.get(events).pipe(
    Effect.map((all) => Arr.flatMap(all, (event) => event._tag === "State" ? [event.state] : []))
  )
  const usage = Ref.get(events).pipe(
    Effect.map((all) => Arr.flatMap(all, (event) => event._tag === "Usage" ? [event.used] : []))
  )
  return { fake, scope, session, deps, hold, release, cancelled, ask, states, usage }
})

const allowOnce: PermissionDecision = { _tag: "Selected", optionId: "allow" }

describe("operations by request id", () => {
  it.effect("withdrawal cancels a replacement waiting on the old form's finalizer", () =>
    Effect.gen(function*() {
      const operations = yield* Operations.make
      const cleaning = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const old = Effect.never.pipe(
        Effect.onInterrupt(() => Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(release))))
      )
      yield* Operations.run(operations, "form", old, { onDone: () => Effect.void, onStopped: () => Effect.void })
      const events: Array<string> = []
      const record = (event: string) =>
        Effect.sync(() => {
          events.push(event)
        })
      const replacement = yield* Operations.run(operations, "form", record("asked"), {
        onDone: () => record("answered"),
        onStopped: record
      }).pipe(Effect.forkChild)
      yield* Deferred.await(cleaning)
      const clearing = yield* Operations.clear(operations).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.joinAll([clearing, replacement])
      assert.deepStrictEqual(events, ["cleared"])
      assert.isFalse(yield* Operations.has(operations, "form"))
    }).pipe(Effect.scoped))

  it.live("interrupts one MCP call while another finishes normally", () =>
    Effect.gen(function*() {
      const { cancelled, fake, hold, release, session } = yield* setup
      yield* hold("a")
      yield* hold("b")

      yield* Frames.interruptMcpCall(session, "a")
      // Letta has the interrupted call's result by the time the interrupt returns.
      assert.deepStrictEqual(Arr.map(yield* results(fake, "a"), (c) => c.result), [{
        content: [{ type: "text", text: "The tool call was interrupted." }],
        is_error: true
      }])
      assert.isFalse(yield* Operations.has(session.mcpCalls, "a"))
      assert.isTrue(yield* Operations.has(session.mcpCalls, "b"))

      yield* release("b")
      const finished = (yield* fake.waitFor(isResult("b"))) as any
      assert.deepStrictEqual(finished.result, { content: [{ type: "text", text: "released b" }] })

      // The MCP server was told to cancel the interrupted call only.
      assert.deepStrictEqual(yield* cancelled("probe"), ["a"])
      yield* settle
      assert.strictEqual((yield* results(fake, "a")).length, 1)
      assert.strictEqual((yield* results(fake, "b")).length, 1)
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("answers Letta once when a call's completion races its interruption", () =>
    Effect.gen(function*() {
      const { fake, hold, release, session } = yield* setup
      const ids = Arr.makeBy(10, (i) => `race-${i}`)
      for (const [index, id] of ids.entries()) {
        yield* hold(id)
        if (index % 2 === 0) {
          // The release and the interrupt start together.
          yield* Effect.all([release(id), Frames.interruptMcpCall(session, id)], { concurrency: "unbounded" })
        } else {
          // The server has answered the call by the time it answers the release.
          yield* release(id)
          yield* fake.waitFor(isResult(`release-${id}`))
          yield* Frames.interruptMcpCall(session, id)
        }
        yield* fake.waitFor(isResult(id))
      }
      yield* settle
      for (const id of ids) assert.strictEqual((yield* results(fake, id)).length, 1, id)

      // A finished id and an unknown id are no-ops.
      const before = (yield* Ref.get(fake.commands)).length
      yield* Frames.interruptMcpCall(session, "race-0")
      yield* Frames.interruptMcpCall(session, "never-seen")
      yield* Frames.interruptApproval(session, "never-seen")
      yield* settle
      assert.strictEqual((yield* Ref.get(fake.commands)).length, before)
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("a repeated MCP request id replaces the call in flight, and Letta gets one result", () =>
    Effect.gen(function*() {
      const { cancelled, fake, hold, release, session } = yield* setup
      yield* hold("dup", "first")
      yield* fake.emit(callRequest(CONVERSATION, "dup", "hold", { key: "second" }))
      // The server is told to cancel the first call once the second has replaced it.
      yield* until(Effect.map(cancelled("probe-1"), (keys) => keys.length > 0))
      assert.deepStrictEqual(yield* cancelled("probe-2"), ["first"])
      assert.isTrue(yield* Operations.has(session.mcpCalls, "dup"))
      assert.strictEqual((yield* results(fake, "dup")).length, 0)

      yield* release("second")
      yield* fake.waitFor(isResult("dup"))
      yield* settle
      assert.deepStrictEqual(Arr.map(yield* results(fake, "dup"), (c) => c.result), [{
        content: [{ type: "text", text: "released second" }]
      }])
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("interrupts one approval while another still waits", () =>
    Effect.gen(function*() {
      const { ask, fake, session, states } = yield* setup
      const first = yield* ask("perm-1", "tool-1")
      const second = yield* ask("perm-2", "tool-2")
      assert.strictEqual(session.approvals, 2)
      assert.strictEqual(session.foreground, "requires_action")

      yield* Frames.interruptApproval(session, "perm-1")
      // Letta is told the tool call is denied, and the client's request is cancelled.
      assert.deepStrictEqual(Arr.map(yield* answers(fake, "perm-1"), (c) => c.payload.decision), [{
        behavior: "deny",
        message: "The approval request was cancelled."
      }])
      assert.isTrue(first.cancelled)
      assert.isFalse(second.cancelled)
      assert.strictEqual(session.approvals, 1)
      assert.strictEqual(session.foreground, "requires_action")
      assert.strictEqual((yield* answers(fake, "perm-2")).length, 0)

      // The other approval is answered as usual, and the turn runs on.
      yield* Deferred.succeed(second.answer, allowOnce)
      const answered = (yield* fake.waitFor(isAnswer("perm-2"))) as any
      assert.deepStrictEqual(answered.payload.decision, { behavior: "allow" })
      yield* until(Effect.sync(() => session.foreground === "running"))
      assert.strictEqual(session.approvals, 0)
      assert.deepStrictEqual(yield* states, ["requires_action", "running"])

      // An answered id is a no-op.
      yield* Frames.interruptApproval(session, "perm-2")
      yield* settle
      assert.strictEqual((yield* answers(fake, "perm-1")).length, 1)
      assert.strictEqual((yield* answers(fake, "perm-2")).length, 1)
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("interrupting the only approval lets the turn run on", () =>
    Effect.gen(function*() {
      const { ask, fake, session, states } = yield* setup
      yield* ask("perm-1", "tool-1")
      yield* Frames.interruptApproval(session, "perm-1")
      assert.strictEqual((yield* answers(fake, "perm-1")).length, 1)
      assert.strictEqual(session.approvals, 0)
      assert.deepStrictEqual(yield* states, ["requires_action", "running"])
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("a repeated approval request id replaces the request, and the count stays right", () =>
    Effect.gen(function*() {
      const { ask, fake, session } = yield* setup
      const first = yield* ask("perm-dup", "tool-dup")
      const second = yield* ask("perm-dup", "tool-dup", 2)
      assert.isTrue(first.cancelled)
      assert.isFalse(second.cancelled)
      assert.strictEqual(session.approvals, 1)
      assert.strictEqual(session.foreground, "requires_action")
      // The replaced request tells Letta nothing: its replacement answers.
      yield* settle
      assert.strictEqual((yield* answers(fake, "perm-dup")).length, 0)

      yield* Deferred.succeed(second.answer, allowOnce)
      yield* fake.waitFor(isAnswer("perm-dup"))
      yield* until(Effect.sync(() => session.foreground === "running"))
      assert.strictEqual(session.approvals, 0)
      assert.deepStrictEqual(Arr.map(yield* answers(fake, "perm-dup"), (c) => c.payload.decision), [{
        behavior: "allow"
      }])
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("clears old echo IDs before handing the lock to a waiting turn", () =>
    Effect.gen(function*() {
      const { session, deps } = yield* setup
      const turn = Option.getOrThrow(session.turn)
      session.ownMessages.add("old-answer")
      const cleaning = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      yield* Operations.run(
        session.questions,
        "form",
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        {
          onDone: () => Effect.void,
          onStopped: () => Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(resume)))
        }
      )
      yield* Deferred.await(started)
      const next = yield* Deferred.await(turn.done).pipe(
        Effect.andThen(Effect.sync(() => {
          session.ownMessages.add("next-prompt")
        })),
        Effect.forkChild
      )
      const finish = yield* Frames.completeTurn(
        deps,
        session,
        { stopReason: "end_turn", error: Option.none() },
        "letta"
      ).pipe(Effect.forkChild)
      yield* Deferred.await(cleaning)
      assert.isFalse(yield* Deferred.isDone(turn.done))
      yield* Deferred.succeed(resume, undefined)
      yield* Fiber.joinAll([finish, next])
      assert.deepStrictEqual([...session.ownMessages], ["next-prompt"])
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("Letta's end of a turn that lacp is already ending reports nothing more", () =>
    Effect.gen(function*() {
      const { session, deps, fake, cancelled, states, usage } = yield* setup
      session.settings.contextWindow = Option.some(200_000)
      const started = yield* Deferred.make<void>()
      const cleaning = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      yield* Operations.run(
        session.questions,
        "form",
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        {
          onDone: () => Effect.void,
          onStopped: () => Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(resume)))
        }
      )
      yield* Deferred.await(started)
      const finish = yield* Frames.completeTurn(
        deps,
        session,
        { stopReason: "cancelled", error: Option.none() },
        "cancel_acknowledged"
      ).pipe(Effect.forkChild)
      yield* Deferred.await(cleaning)
      yield* fake.emit(Fake.turnFinished(CONVERSATION, "cancelled", { usage: { context_tokens: 1234 } }))
      // Letta's frames are handled in order: a later call's answer means the end was handled.
      yield* cancelled("after-end")
      yield* Deferred.succeed(resume, undefined)
      yield* Fiber.join(finish)
      assert.deepStrictEqual(yield* usage, [])
      assert.deepStrictEqual(yield* states, ["idle"])
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("a cancellation racing idle behind replay cannot finish the same turn twice", () =>
    Effect.gen(function*() {
      const { session, deps, states, ask } = yield* setup
      const approval = yield* ask("perm-1", "tool-1")
      const turn = Option.getOrThrow(session.turn)
      const entered = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const gated = {
        ...deps,
        client: AcpClient.of({
          ...deps.client,
          emit: (id, event) =>
            event._tag === "State" && event.state === "idle"
              ? Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(resume)),
                Effect.andThen(deps.client.emit(id, event))
              )
              : deps.client.emit(id, event)
        })
      }
      const ended = { stopReason: "end_turn", error: Option.none() } as const
      const cancel = Frames.completeTurn(
        deps,
        session,
        { stopReason: "cancelled", error: Option.none() },
        "cancel_acknowledged"
      )
      const finish = yield* Frames.completeTurn(gated, session, ended, "letta").pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      yield* cancel
      assert.isFalse(yield* Deferred.isDone(turn.done))
      yield* Deferred.succeed(resume, undefined)
      assert.deepStrictEqual(yield* Deferred.await(turn.done), ended)
      assert.isTrue(approval.cancelled)
      yield* Fiber.join(finish)
      yield* cancel
      assert.deepStrictEqual(yield* states, ["requires_action", "idle"])
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("Letta's status while an ended turn cleans up cannot report running after its idle", () =>
    Effect.gen(function*() {
      const { session, deps, fake, cancelled, states } = yield* setup
      const started = yield* Deferred.make<void>()
      const cleaning = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      yield* Operations.run(
        session.questions,
        "form",
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        {
          onDone: () => Effect.void,
          onStopped: () => Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Deferred.await(resume)))
        }
      )
      yield* Deferred.await(started)
      const finish = yield* Frames.completeTurn(
        deps,
        session,
        { stopReason: "end_turn", error: Option.none() },
        "letta"
      ).pipe(Effect.forkChild)
      yield* Deferred.await(cleaning)
      assert.deepStrictEqual(yield* states, ["idle"])
      yield* fake.emit({
        type: "update_loop_status",
        runtime: Fake.runtime(CONVERSATION),
        loop_status: { status: "PROCESSING_API_RESPONSE", active_run_ids: ["run-1"] }
      })
      // Letta's frames are handled in order: a later call's answer means the status was handled.
      yield* cancelled("after-status")
      yield* Deferred.succeed(resume, undefined)
      yield* Fiber.join(finish)
      assert.deepStrictEqual(yield* states, ["idle"])
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("the end of a turn clears its approvals and leaves its MCP calls running", () =>
    Effect.gen(function*() {
      const { ask, deps, fake, hold, release, session, states } = yield* setup
      const first = yield* ask("perm-1", "tool-1")
      const second = yield* ask("perm-2", "tool-2")
      yield* hold("kept")

      yield* Frames.completeTurn(deps, session, { stopReason: "cancelled", error: Option.none() }, "cancel")
      assert.isTrue(first.cancelled)
      assert.isTrue(second.cancelled)
      assert.strictEqual(session.approvals, 0)
      assert.strictEqual(session.foreground, "idle")
      assert.deepStrictEqual(yield* states, ["requires_action", "idle"])
      assert.isFalse(yield* Operations.has(session.permissions, "perm-1"))
      assert.isFalse(yield* Operations.has(session.permissions, "perm-2"))

      // The tool call outlives the turn, as before.
      yield* release("kept")
      const finished = (yield* fake.waitFor(isResult("kept"))) as any
      assert.deepStrictEqual(finished.result, { content: [{ type: "text", text: "released kept" }] })
      // Letta's turn is over: it is told nothing about the approvals.
      yield* settle
      assert.strictEqual((yield* answers(fake, "perm-1")).length, 0)
      assert.strictEqual((yield* answers(fake, "perm-2")).length, 0)
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("closing the session ends its operations: calls answer Letta, approvals stay Letta's", () =>
    Effect.gen(function*() {
      const { ask, fake, hold, scope, session } = yield* setup
      yield* hold("open-1")
      yield* hold("open-2")
      const pending = yield* ask("perm-1", "tool-1")

      yield* Scope.close(scope, Exit.void)
      for (const id of ["open-1", "open-2"]) {
        assert.deepStrictEqual(Arr.map(yield* results(fake, id), (c) => c.result), [{
          content: [{ type: "text", text: "The session was closed before the tool call finished." }],
          is_error: true
        }])
      }
      assert.isTrue(pending.cancelled)
      assert.strictEqual(session.approvals, 0)
      yield* settle
      assert.strictEqual((yield* answers(fake, "perm-1")).length, 0)
      assert.strictEqual((yield* results(fake, "open-1")).length, 1)
    }).pipe(Effect.scoped, Effect.provide(TestLayer)))

  it.live("session/close answers Letta for a tool call still in flight", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* start(fake)
      yield* client.request("initialize", initializeHybrid)
      const created = yield* client.request("session/new", {
        cwd,
        mcpServers: [{ type: "stdio", name: "hold", command: process.execPath, args: [fixture], env: [] }]
      })
      const sessionId = created.result.sessionId as string
      yield* client.request("session/prompt", { sessionId, prompt: text("hold on") }).pipe(Effect.forkChild)
      yield* fake.waitFor((c) => c.type === "input")
      const conversation = yield* fake.conversation

      yield* fake.emit(callRequest(conversation, "held", "hold", { key: "held" }))
      // Frames are handled in order, so the held call is in flight once a later call is answered.
      yield* fake.emit(callRequest(conversation, "probe", "cancelled", {}))
      yield* fake.waitFor(isResult("probe"))

      const closed = yield* client.request("session/close", { sessionId })
      assert.isDefined(closed.result)
      assert.deepStrictEqual(Arr.map(yield* results(fake, "held"), (c) => c.result), [{
        content: [{ type: "text", text: "The session was closed before the tool call finished." }],
        is_error: true
      }])
    }).pipe(Effect.scoped))
})
