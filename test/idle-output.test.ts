/**
 * What Letta sends while the session has no turn (issue #34).
 *
 * The rule: a `running` (or `requires_action`) lacp sends is always followed
 * by an `idle`. Output that belongs to a run of Letta's own opens `running`,
 * and that run's `turn_finished` closes it. A command's result belongs to no
 * run and nothing follows it, so outside a turn it is dropped.
 */
import { assert, describe, it } from "@effect/vitest"
import {
  Array as Arr,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Logger,
  Option,
  pipe,
  References,
  String as Str
} from "effect"
import type { LacpConfigShape } from "../src/Config.ts"
import { LettaAppServer } from "../src/letta/AppServer.ts"
import { LettaDisconnected } from "../src/letta/Errors.ts"
import {
  idle,
  initializeHybrid,
  isInput,
  setupV1,
  setupV2,
  startWith,
  type TestClient,
  text
} from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

/** Updates about the session's setup, which Letta's device status can cause at any time. */
const ofSetup = (u: any) =>
  u.sessionUpdate === "available_commands_update" || u.sessionUpdate === "config_option_update" ||
  u.sessionUpdate === "current_mode_update"

/** The kind of each update that is not about the session's setup; a state update is its state. */
const kinds = (updates: ReadonlyArray<any>) =>
  pipe(
    updates,
    Arr.filter((u) => !ofSetup(u)),
    Arr.map((u): string => u.sessionUpdate === "state_update" ? u.state : u.sessionUpdate)
  )

/** Whether every `running` or `requires_action` among `states` has an `idle` after it. */
const closed = (states: ReadonlyArray<string>) =>
  pipe(
    Arr.filter(states, (kind) => kind === "running" || kind === "requires_action" || kind === "idle"),
    Arr.last,
    Option.match({ onNone: () => true, onSome: (last) => last === "idle" })
  )

/**
 * Returns once lacp has handled every frame emitted so far. Frames are handled
 * in order, so it sends one more, which lacp answers with an update no other
 * frame of the session causes: a command list of the mod command `marker` alone. A late first
 * device status of the session has other commands and is not taken for it.
 */
const handled = (fake: Fake.FakeLetta, client: TestClient, conversation: string, marker: string, from: number) =>
  Effect.gen(function*() {
    yield* fake.emit(Fake.deviceStatus(conversation, {
      supported_commands: [],
      mod_commands: [{ id: marker, description: "A marker" }]
    }))
    yield* client.update(
      (u) =>
        u.sessionUpdate === "available_commands_update" && u.availableCommands.length === 1 &&
        u.availableCommands[0].name === marker,
      from
    )
    // The recorded updates trail the messages by a step; a round trip lets them catch up.
    yield* client.dispatched
  })

/** A v2 session whose first turn has ended: it has a conversation and no turn. */
const idleV2 = (config: Partial<LacpConfigShape> = {}) =>
  Effect.gen(function*() {
    const fake = yield* Fake.make
    const { client, sessionId } = yield* setupV2(fake, config)
    yield* client.request("session/prompt", { sessionId, prompt: text("hello") })
    const conversation = yield* fake.conversation
    yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-0" }))
    yield* client.update(idle)
    yield* client.dispatched
    const before = (yield* client.updates).length
    return { fake, client, sessionId, conversation, before }
  })

/** A v1 session whose first prompt has been answered. */
const idleV1 = Effect.gen(function*() {
  const fake = yield* Fake.make
  const { client, sessionId } = yield* setupV1(fake)
  const prompt = yield* client.request("session/prompt", { sessionId, prompt: text("hello") }).pipe(Effect.forkChild)
  const first = yield* fake.waitFor(isInput)
  const conversation = yield* fake.conversation
  yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-0" }))
  assert.deepStrictEqual((yield* Fiber.join(prompt)).result, { stopReason: "end_turn" })
  yield* client.dispatched
  const before = (yield* client.updates).length
  /** Sends the session's next prompt and returns once Letta has acknowledged it. */
  const promptAgain = Effect.gen(function*() {
    const next = yield* client.request("session/prompt", { sessionId, prompt: text("again") }).pipe(Effect.forkChild)
    yield* fake.waitFor((c) => isInput(c) && c !== first)
    // A v1 client is sent nothing when Letta acknowledges the prompt: ask the core whether its turn runs.
    while ((yield* client.agent.foreground(sessionId)) !== "running") yield* Effect.sleep("2 millis")
    return next
  })
  return { fake, client, sessionId, conversation, before, promptAgain }
})

/** What the client was sent since `before`, once lacp has handled the frames emitted so far. */
const since = (
  session: {
    readonly fake: Fake.FakeLetta
    readonly client: TestClient
    readonly conversation: string
    readonly before: number
  },
  marker: string
) =>
  handled(session.fake, session.client, session.conversation, marker, session.before).pipe(
    Effect.andThen(session.client.updates),
    Effect.map((updates) => updates.slice(session.before))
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

const RUN = "run-9"

const commandEnd = (messageType: "slash_command_end" | "command_end", commandId = "doctor") => ({
  message_type: messageType,
  command_id: commandId,
  input: `/${commandId}`,
  output: "All checks passed.",
  success: true
})

const approval = (conversation: string) => ({
  type: "control_request",
  request_id: "perm-call-7",
  runtime: Fake.runtime(conversation),
  request: {
    subtype: "can_use_tool",
    tool_name: "Bash",
    input: { command: "ls" },
    tool_call_id: "call-7",
    permission_suggestions: [],
    blocked_path: null,
    diffs: []
  }
})

/** Output of a run Letta started on its own: each opens `running`, and the run's end closes it. */
const OPENING: ReadonlyArray<{
  readonly name: string
  readonly frame: (conversation: string) => Record<string, unknown>
  readonly sent: ReadonlyArray<string>
}> = [
  {
    name: "assistant_message",
    frame: (c) => Fake.delta(c, { message_type: "assistant_message", id: "a9", content: "Report", run_id: RUN }),
    sent: ["running", "agent_message_chunk", "idle"]
  },
  {
    name: "reasoning_message",
    frame: (c) => Fake.delta(c, { message_type: "reasoning_message", id: "r9", reasoning: "Hm", run_id: RUN }),
    sent: ["running", "agent_thought_chunk", "idle"]
  },
  {
    name: "tool_call_message",
    frame: (c) =>
      Fake.delta(c, {
        message_type: "tool_call_message",
        id: "t9",
        run_id: RUN,
        tool_call: { tool_call_id: "call-9", name: "Read", arguments: "{\"file_path\":\"/work/a.ts\"}" }
      }),
    sent: ["running", "tool_call_update", "tool_call_update", "idle"]
  },
  {
    name: "tool_return_message",
    frame: (c) =>
      Fake.delta(c, {
        message_type: "tool_return_message",
        id: "tr9",
        run_id: RUN,
        tool_call_id: "call-9",
        tool_return: "ok",
        status: "success"
      }),
    sent: ["running", "tool_call_update", "idle"]
  },
  {
    name: "user_message of another controller",
    frame: (c) =>
      Fake.delta(c, { message_type: "user_message", id: "u9", otid: "elsewhere-1", content: "From elsewhere" }),
    sent: ["running", "user_message_chunk", "idle"]
  },
  {
    name: "control_request",
    frame: approval,
    sent: ["tool_call_update", "requires_action", "tool_call_update", "idle"]
  }
]

/** Deltas of no run that tell the client something: none of them opens `running`. */
const NOTICES: ReadonlyArray<{
  readonly name: string
  readonly delta: Record<string, unknown>
  readonly sent: ReadonlyArray<string>
}> = [
  {
    name: "retry",
    delta: { message_type: "retry", message: "Overloaded", attempt: 1, max_attempts: 3 },
    sent: ["tool_call_update"]
  },
  {
    name: "event_message (retry)",
    delta: { message_type: "event_message", event_type: "retry", event_data: { message: "Overloaded", attempt: 1 } },
    sent: ["tool_call_update"]
  },
  {
    name: "error_message",
    delta: { message_type: "error_message", message: "Rate limited" },
    sent: ["tool_call_update"]
  },
  {
    name: "loop_error",
    delta: { message_type: "loop_error", message: "The loop failed", is_terminal: true },
    sent: ["tool_call_update"]
  },
  {
    name: "usage_statistics",
    delta: { message_type: "usage_statistics", context_tokens: 1234 },
    sent: ["usage_update"]
  }
]

/** Deltas of no run that are dropped outside a turn. */
const DROPPED: ReadonlyArray<{ readonly name: string; readonly delta: Record<string, unknown> }> = [
  { name: "slash_command_end with output", delta: commandEnd("slash_command_end") },
  { name: "command_end with output", delta: commandEnd("command_end") },
  { name: "slash_command_end of /compact with output", delta: commandEnd("slash_command_end", "compact") },
  { name: "slash_command_end without output", delta: { message_type: "slash_command_end", command_id: "doctor" } },
  { name: "slash_command_start", delta: { message_type: "slash_command_start", command_id: "doctor" } },
  { name: "summary_message", delta: { message_type: "summary_message", id: "s9", summary: "Earlier work" } },
  { name: "event_message (compaction)", delta: { message_type: "event_message", event_type: "compaction" } }
]

describe("output while the session is idle", () => {
  it.live("a command result that arrives while idle is dropped: no running, no message (#34)", () =>
    logged((lines) =>
      Effect.gen(function*() {
        const session = yield* idleV2()
        // A command another controller ran. Letta sends its end and no `turn_finished`: a command is not a turn.
        yield* session.fake.emit(
          Fake.delta(session.conversation, { message_type: "slash_command_start", command_id: "doctor" })
        )
        yield* session.fake.emit(Fake.delta(session.conversation, commandEnd("slash_command_end")))
        const after = yield* since(session, "marker-command")
        assert.deepStrictEqual(Arr.filter(after, (u) => !ofSetup(u)), [])
        assert.strictEqual(yield* session.client.agent.foreground(session.sessionId), "idle")
        assert.deepStrictEqual(
          Arr.filter(lines, Str.includes("Dropped the result")),
          ["Dropped the result of Letta's /doctor command: the session is idle"]
        )
      })
    ))

  it.live("the late result of a command whose turn was cancelled is dropped", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      yield* fake.on("execute_command", () => Effect.never)
      const { client, sessionId } = yield* setupV2(fake, { cancelGrace: Duration.millis(50) })
      yield* client.request("session/prompt", { sessionId, prompt: text("hello") })
      const conversation = yield* fake.conversation
      yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-0" }))
      const first = (yield* client.update(idle).pipe(Effect.andThen(client.dispatched), Effect.andThen(client.updates)))
        .length

      yield* client.request("session/prompt", { sessionId, prompt: text("/compact") })
      yield* fake.waitFor((c) => c.type === "execute_command")
      yield* client.notify("session/cancel", { sessionId })
      const ended = yield* client.update(idle, first)
      assert.strictEqual(ended.stopReason, "cancelled")
      yield* client.dispatched
      const before = (yield* client.updates).length

      // Letta finishes the command anyway and reports its end.
      yield* fake.emit(Fake.delta(conversation, commandEnd("slash_command_end", "compact")))
      const after = yield* since({ fake, client, conversation, before }, "marker-late")
      assert.deepStrictEqual(Arr.filter(after, (u) => !ofSetup(u)), [])
      assert.strictEqual(yield* client.agent.foreground(sessionId), "idle")
    }))

  for (const row of DROPPED) {
    it.live(`${row.name} while idle reaches the client as nothing`, () =>
      Effect.gen(function*() {
        const session = yield* idleV2()
        yield* session.fake.emit(Fake.delta(session.conversation, row.delta))
        assert.deepStrictEqual(kinds(yield* since(session, "marker-dropped")), [])
        assert.strictEqual(yield* session.client.agent.foreground(session.sessionId), "idle")
      }))
  }

  for (const row of NOTICES) {
    it.live(`${row.name} while idle is reported without a running`, () =>
      Effect.gen(function*() {
        const session = yield* idleV2()
        yield* session.fake.emit(Fake.delta(session.conversation, row.delta))
        assert.deepStrictEqual(kinds(yield* since(session, "marker-notice")), row.sent)
        assert.strictEqual(yield* session.client.agent.foreground(session.sessionId), "idle")
      }))
  }

  for (const row of OPENING) {
    it.live(`${row.name} while idle opens work that the end of Letta's run closes with an idle`, () =>
      Effect.gen(function*() {
        const session = yield* idleV2()
        yield* session.fake.emit(row.frame(session.conversation))
        yield* session.fake.emit(Fake.turnFinished(session.conversation, "end_turn", { run_id: RUN }))
        const ended = yield* session.client.update(idle, session.before)
        assert.strictEqual(ended.stopReason, "end_turn")
        const sent = kinds(yield* since(session, "marker-opening"))
        assert.deepStrictEqual(sent, row.sent)
        assert.isTrue(closed(sent))
      }))
  }

  it.live("a command result during work Letta started on its own is part of that work", () =>
    Effect.gen(function*() {
      const session = yield* idleV2()
      const { conversation, fake } = session
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "assistant_message", id: "a9", content: "Working", run_id: RUN })
      )
      yield* fake.emit(Fake.delta(conversation, commandEnd("slash_command_end")))
      yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: RUN }))
      yield* session.client.update(idle, session.before)
      assert.deepStrictEqual(
        kinds(yield* since(session, "marker-during")),
        ["running", "agent_message_chunk", "agent_message_chunk", "idle"]
      )
    }))

  it.live("a command result inside a prompt's turn is delivered between its running and its idle", () =>
    Effect.gen(function*() {
      const session = yield* idleV2()
      const { client, conversation, fake, sessionId } = session
      yield* client.request("session/prompt", { sessionId, prompt: text("again") })
      yield* fake.emit(Fake.delta(conversation, commandEnd("slash_command_end")))
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "assistant_message", id: "a2", content: "Done", run_id: "run-1" })
      )
      yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-1" }))
      yield* client.update(idle, session.before)
      const after = yield* since(session, "marker-inside")
      assert.deepStrictEqual(kinds(after), [
        "user_message",
        "running",
        "agent_message_chunk",
        "agent_message_chunk",
        "idle"
      ])
      assert.deepStrictEqual(
        pipe(after, Arr.filter((u) => u.sessionUpdate === "agent_message_chunk"), Arr.map((u) => u.content.text)),
        ["All checks passed.", "Done"]
      )
    }))

  it.live("a command result that arrives before Letta acknowledged a prompt is dropped, and the turn is whole", () =>
    Effect.gen(function*() {
      const session = yield* idleV2()
      const { client, conversation, fake, sessionId } = session
      const input = yield* fake.gate("input")
      const prompt = yield* client.request("session/prompt", { sessionId, prompt: text("again") }).pipe(
        Effect.forkChild
      )
      yield* input.entered
      yield* fake.emit(Fake.delta(conversation, commandEnd("slash_command_end")))
      assert.deepStrictEqual(kinds(yield* since(session, "marker-submitted")), [])
      yield* input.open
      yield* Fiber.join(prompt)
      yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-1" }))
      yield* client.update(idle, session.before)
      assert.deepStrictEqual(kinds(yield* since(session, "marker-accepted")), ["user_message", "running", "idle"])
    }))

  it.live("work of Letta's own that ran while a prompt Letta then refused was on its way ends with its idle", () =>
    Effect.gen(function*() {
      const session = yield* idleV2()
      const { client, conversation, fake, sessionId } = session
      yield* fake.on("input", () => ({ success: true, accepted: false, error: "Not now" }))
      const input = yield* fake.gate("input")
      const prompt = yield* client.request("session/prompt", { sessionId, prompt: text("again") }).pipe(
        Effect.forkChild
      )
      yield* input.entered
      // A run of Letta's own streams and ends before Letta answers the prompt.
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "assistant_message", id: "a9", content: "Report", run_id: RUN })
      )
      yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: RUN }))
      assert.deepStrictEqual(kinds(yield* since(session, "marker-on-its-way")), ["running", "agent_message_chunk"])
      yield* input.open
      assert.isDefined((yield* Fiber.join(prompt)).error)
      yield* client.update(idle, session.before)
      assert.deepStrictEqual(
        kinds(yield* since(session, "marker-refused")),
        ["running", "agent_message_chunk", "idle"]
      )
      assert.strictEqual(yield* client.agent.foreground(sessionId), "idle")
    }))

  it.live("a subagent's report after its turn was let go is a run of Letta's own, from running to idle", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const { client, sessionId } = yield* setupV2(fake, { backgroundGrace: Duration.millis(50) })
      yield* client.request("session/prompt", { sessionId, prompt: text("spawn a worker") })
      const conversation = yield* fake.conversation
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "assistant_message", id: "a1", content: "Started", run_id: "run-1" })
      )
      yield* fake.emit(Fake.subagents(conversation, [{ id: "worker", status: "running" }]))
      yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-1" }))
      // The worker is done and no follow-up starts within the grace period: the turn ends.
      yield* fake.emit(Fake.subagents(conversation, [{ id: "worker", status: "completed" }]))
      yield* client.update(idle)
      yield* client.dispatched
      const before = (yield* client.updates).length

      // The follow-up turn comes after all.
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "reasoning_message", id: "r2", reasoning: "Done", run_id: "run-2" })
      )
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "assistant_message", id: "a2", content: "Listing", run_id: "run-2" })
      )
      yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-2" }))
      yield* client.update(idle, before)
      assert.deepStrictEqual(
        kinds(yield* since({ fake, client, conversation, before }, "marker-follow-up")),
        ["running", "agent_thought_chunk", "agent_message_chunk", "idle"]
      )
    }))

  it.live("work Letta started on its own ends with an idle when the connection drops", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const dropped = yield* Deferred.make<never, LettaDisconnected>()
      const client = yield* startWith(
        LettaAppServer.layerConnection({ ...fake.connection, closed: Deferred.await(dropped) }, fake.cli),
        { config: { agentId: Option.some(Fake.AGENT_ID) }, host: { home: "/nonexistent-home", cwd: "/work" } }
      )
      yield* client.request("initialize", initializeHybrid)
      const sessionId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
      yield* client.request("session/prompt", { sessionId, prompt: text("hello") })
      const conversation = yield* fake.conversation
      yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-0" }))
      yield* client.update(idle)
      yield* client.dispatched
      const before = (yield* client.updates).length

      const working = (u: any) => u.sessionUpdate === "agent_message_chunk" && u.content.text === "Working"
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "assistant_message", id: "a9", content: "Working", run_id: RUN })
      )
      yield* client.update(working, before)
      yield* Deferred.fail(dropped, new LettaDisconnected({ message: "The connection was lost" }))
      const ended = yield* client.update(idle, before)
      assert.strictEqual(ended.stopReason, "error")
      yield* client.dispatched
      assert.deepStrictEqual(kinds((yield* client.updates).slice(before)), ["running", "agent_message_chunk", "idle"])
    }))
})

describe("output while a v1 session has no prompt", () => {
  for (const row of DROPPED) {
    it.live(`${row.name} outside a prompt reaches a v1 client as nothing`, () =>
      Effect.gen(function*() {
        const session = yield* idleV1
        yield* session.fake.emit(Fake.delta(session.conversation, row.delta))
        assert.deepStrictEqual(kinds(yield* since(session, "marker-v1-dropped")), [])
      }))
  }

  it.live("output of a run Letta started on its own still reaches a v1 client, and the next prompt is its own", () =>
    Effect.gen(function*() {
      const session = yield* idleV1
      const { conversation, fake } = session
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "assistant_message", id: "a9", content: "Report", run_id: RUN })
      )
      yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: RUN }))
      assert.deepStrictEqual(kinds(yield* since(session, "marker-v1-run")), ["agent_message_chunk"])

      // The run's end left nothing behind: the next prompt is answered by its own turn's end.
      const prompt = yield* session.promptAgain
      yield* fake.emit(
        Fake.delta(conversation, { message_type: "assistant_message", id: "a2", content: "Done", run_id: "run-1" })
      )
      assert.isUndefined(prompt.pollUnsafe())
      yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-1" }))
      assert.deepStrictEqual((yield* Fiber.join(prompt)).result, { stopReason: "end_turn" })
    }))

  it.live("a command result inside a v1 prompt is still delivered before its answer", () =>
    Effect.gen(function*() {
      const session = yield* idleV1
      const { client, conversation, fake } = session
      const prompt = yield* session.promptAgain
      yield* fake.emit(Fake.delta(conversation, commandEnd("slash_command_end")))
      yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-1" }))
      assert.deepStrictEqual((yield* Fiber.join(prompt)).result, { stopReason: "end_turn" })
      yield* client.dispatched
      assert.deepStrictEqual(
        pipe(
          (yield* client.updates).slice(session.before),
          Arr.filter((u) => u.sessionUpdate === "agent_message_chunk"),
          Arr.map((u) => u.content.text)
        ),
        ["All checks passed."]
      )
    }))
})
