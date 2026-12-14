/**
 * Turn diagnostics: every prompt gets one lifecycle (a summary on the line
 * that reports its end, and an `Agent.turn` span), and that lifecycle is
 * closed whichever way the prompt ends.
 *
 * The assertions read structured data: log annotations, and span attributes
 * and events.
 */
import { assert, describe, it } from "@effect/vitest"
import {
  Array as Arr,
  Deferred,
  Duration,
  Effect,
  Option,
  pipe,
  Record as Rec,
  Ref,
  Schedule,
  String as Str,
  type Tracer
} from "effect"
import * as TurnTrace from "../src/agent/TurnTrace.ts"
import { LettaAppServer } from "../src/letta/AppServer.ts"
import { LettaDisconnected } from "../src/letta/Errors.ts"
import { idle, initializeHybrid, isInput, setupV2, startWith, text, unanswered } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"
import { type Observed, observed } from "./helpers/Observed.ts"

/** The lines that report the end of a turn, each with the turn's summary as annotations. */
const ends = (seen: Observed) =>
  Arr.filter(seen.lines, (line) => line.level === "Info" && Str.startsWith(line.message, "The turn ended"))

/** The spans of prompts' whole lives. */
const turnSpans = (seen: Observed) => Arr.filter(seen.spans, (span) => span.name === "Agent.turn")

const attributes = (span: Tracer.NativeSpan): Record<string, unknown> => Rec.fromEntries(span.attributes)

/** Whether any log line (message or annotation) or any span attribute holds `text`. */
const mentions = (seen: Observed, text: string) => {
  const holds = (value: unknown) => Str.includes(String(value), text)
  return Arr.some(seen.lines, (line) => holds(line.message) || Arr.some(Rec.values(line.annotations), holds)) ||
    Arr.some(seen.spans, (span) => Arr.some(Arr.fromIterable(span.attributes.values()), holds))
}

/** Waits until the server has got as far as `reached` says, however busy the machine is. */
const reaches = (seen: Observed, reached: (seen: Observed) => boolean) =>
  Effect.sync(() => reached(seen)).pipe(
    Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("5 millis") }),
    Effect.asVoid
  )

/** Every prompt's diagnostics are closed: its span has ended. */
const assertClosed = (seen: Observed) => {
  for (const span of turnSpans(seen)) assert.strictEqual(span.status._tag, "Ended")
}

const say = (fake: Fake.FakeLetta, conversation: string, content: string, run: string) =>
  fake.emit(Fake.delta(conversation, { message_type: "assistant_message", id: `a-${run}`, content, run_id: run }))

const prompt = (client: Effect.Success<ReturnType<typeof setupV2>>["client"], sessionId: string, value: string) =>
  client.request("session/prompt", { sessionId, prompt: text(value) })

const approvalRequest = (conversation: string, id: string, toolCallId: string) => ({
  type: "control_request",
  request_id: id,
  runtime: Fake.runtime(conversation),
  request: {
    subtype: "can_use_tool",
    tool_name: "Bash",
    input: { command: "cat /etc/top-secret", description: "Read it" },
    tool_call_id: toolCallId,
    permission_suggestions: [],
    blocked_path: null
  }
})

/** A background subagent's report, as Letta Code writes it. */
const REPORT = "<task-notification>\n<task-id>task_1</task-id>\n<status>completed</status>\n" +
  "<summary>Agent \"List directory\" completed</summary>\n" +
  "<result>subagent_type=general-purpose subagent_id=worker subagent_status=success\n\na.txt</result>\n" +
  "</task-notification>\nFull transcript available at: /tmp/task_1.log"

describe("turn diagnostics", () => {
  it.live("a normal turn: one summary and one ended span", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV2(fake)
        const receipt = yield* prompt(client, sessionId, "the secret plan")
        const conversation = yield* fake.conversation
        yield* say(fake, conversation, "On it", "run-1")
        yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-1" }))
        yield* client.update(idle)

        const [end, ...more] = ends(seen)
        assert.lengthOf(more, 0)
        assert.include(end?.annotations, {
          session: sessionId,
          turn: receipt.result.messageId,
          outcome: "end_turn",
          ended_by: "letta",
          runs: "run-1",
          conversation
        })
        // A first prompt waits for Letta to create the session's conversation, and for nothing else.
        // The line names that wait only when it was long enough to matter.
        assert.match(String(end?.annotations["waits"]), /^(setup [^,]+|undefined)$/)
        for (const key of ["elapsed", "accepted", "first_output"]) assert.isString(end?.annotations[key], key)

        const [span, ...others] = turnSpans(seen)
        assert.lengthOf(others, 0)
        assert.isDefined(span)
        if (span === undefined) return
        assert.include(attributes(span), {
          session: sessionId,
          turn: receipt.result.messageId,
          conversation,
          outcome: "end_turn",
          ended_by: "letta",
          disposition: "started",
          runs: "run-1",
          "wait.setup.count": 1
        })
        assert.deepStrictEqual(Arr.map(span.events, ([name]) => name), [
          "submitted",
          "accepted",
          "started",
          "first_output"
        ])
        // The prompt's acceptance is a span of its own, which ended before the turn's.
        assert.isTrue(Arr.some(seen.spans, (s) => s.name === "Agent.prompt" && s.status._tag === "Ended"))

        assertClosed(seen)
        // Nothing the diagnostics write holds the prompt.
        assert.isFalse(mentions(seen, "secret"))
      })
    ))

  it.live("an approval and a tool call are waits of the turn, without the tool's input", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV2(fake)
        yield* client.setPermissionPolicy(unanswered)
        yield* prompt(client, sessionId, "read the file")
        const conversation = yield* fake.conversation
        yield* fake.emit(approvalRequest(conversation, "perm-1", "sh"))
        // The approval's time counts from before the client is asked.
        const asked = yield* client.agentRequests.pipe(
          Effect.map(Arr.findFirst((m) => m.method === "session/request_permission")),
          Effect.repeat({ until: Option.isSome, schedule: Schedule.spaced("5 millis") }),
          Effect.flatMap(Effect.fromOption),
          Effect.orDie
        )
        yield* Effect.sleep("30 millis")
        yield* client.respond(asked.id, {
          outcome: {
            outcome: "selected",
            optionId: asked.params.options.find((o: any) => o.kind === "allow_once").optionId
          }
        })
        yield* fake.waitFor((c: any) => c.type === "input" && c.payload.kind === "approval_response")
        yield* fake.emit(
          Fake.delta(conversation, { message_type: "client_tool_start", tool_call_id: "sh", tool_name: "Bash" })
        )
        // The tool's time counts from the moment lacp saw it run.
        yield* client.update((u) => u.sessionUpdate === "tool_call_update" && u.status === "in_progress")
        yield* Effect.sleep("20 millis")
        yield* fake.emit(Fake.delta(conversation, {
          message_type: "tool_return_message",
          id: "tool-return-sh",
          tool_call_id: "sh",
          status: "success",
          tool_return: "the top secret contents\n"
        }))
        yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-1" }))
        yield* client.update(idle)

        const [span] = turnSpans(seen)
        assert.isDefined(span)
        if (span === undefined) return
        const attrs = attributes(span)
        assert.include(attrs, { outcome: "end_turn", "wait.approval.count": 1, "wait.tool.count": 1 })
        assert.isAtLeast(Number(attrs["wait.approval.ms"]), 25)
        assert.isAtLeast(Number(attrs["wait.tool.ms"]), 15)
        const [end] = ends(seen)
        assert.match(String(end?.annotations["waits"]), /^(setup \S.*, )?approval \S.*, tool \S/)
        // The steps in between are logged at debug, with the tool's name and never its input or output.
        const steps = Arr.map(seen.lines, (line) => line.message)
        assert.include(steps, "Waiting for the client to approve Bash")
        assert.isTrue(Arr.some(steps, (step) => Str.startsWith(step, "The tool call Bash ended: completed after ")))
        assert.isFalse(mentions(seen, "top secret"))
        assert.isFalse(mentions(seen, "top-secret"))
        assertClosed(seen)
      })
    ))

  it.live("a turn held for a background worker: the hold is a wait of the turn", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV2(fake, { backgroundGrace: Duration.millis(200) })
        yield* prompt(client, sessionId, "spawn a worker")
        const conversation = yield* fake.conversation
        yield* say(fake, conversation, "Worker started", "run-1")
        yield* fake.emit(Fake.subagents(conversation, [{ id: "worker", status: "running" }]))
        yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-1" }))
        yield* reaches(
          seen,
          (seen) =>
            Arr.some(
              seen.lines,
              (line) => line.message === "Keeping the turn open until its background work reports back"
            )
        )
        yield* Effect.sleep("40 millis")
        // Held: Letta's turn is over, the client's is not, and its diagnostics are still open.
        assert.lengthOf(ends(seen), 0)
        assert.deepStrictEqual(Arr.map(turnSpans(seen), (span) => span.status._tag), ["Started"])

        // The worker reports back: Letta runs a follow-up turn of its own with the report.
        yield* fake.emit(Fake.queue(conversation, ["task_notification"]))
        yield* fake.emit(Fake.delta(conversation, { message_type: "user_message", id: "u-2", content: REPORT }))
        yield* fake.emit(Fake.queue(conversation, []))
        yield* say(fake, conversation, "Here is the listing", "run-2")
        yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-2" }))
        yield* client.update(idle)

        const [span] = turnSpans(seen)
        assert.isDefined(span)
        if (span === undefined) return
        const attrs = attributes(span)
        assert.include(attrs, {
          outcome: "end_turn",
          ended_by: "letta",
          runs: "run-1,run-2",
          "wait.background.count": 1
        })
        assert.isAtLeast(Number(attrs["wait.background.ms"]), 35)
        assert.match(String(ends(seen)[0]?.annotations["waits"]), /background \S/)
        assertClosed(seen)
      })
    ))

  it.live("a held turn nothing follows ends by its grace period", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV2(fake, { backgroundGrace: Duration.millis(50) })
        yield* prompt(client, sessionId, "spawn a worker")
        const conversation = yield* fake.conversation
        yield* fake.emit(Fake.subagents(conversation, [{ id: "worker", status: "running" }]))
        yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-1" }))
        yield* fake.emit(Fake.subagents(conversation, []))
        yield* client.update(idle)
        assert.include(ends(seen)[0]?.annotations, { outcome: "end_turn", ended_by: "background_grace" })
        assertClosed(seen)
      })
    ))

  it.live("a cancelled turn ends as cancelled, by Letta's acknowledgement", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV2(fake)
        yield* prompt(client, sessionId, "long task")
        const conversation = yield* fake.conversation
        yield* say(fake, conversation, "Working", "run-1")
        yield* client.notify("session/cancel", { sessionId })
        const ended = yield* client.update(idle)
        assert.strictEqual(ended.stopReason, "cancelled")

        assert.include(ends(seen)[0]?.annotations, { outcome: "cancelled", ended_by: "cancel_acknowledged" })
        const [span] = turnSpans(seen)
        assert.include(span === undefined ? {} : attributes(span), {
          outcome: "cancelled",
          ended_by: "cancel_acknowledged"
        })
        assertClosed(seen)
      })
    ))

  it.live("a turn Letta never ends after a cancel ends by the cancel's grace period", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        yield* fake.on("abort_message", () => ({ success: true, aborted: false }))
        const { client, sessionId } = yield* setupV2(fake, { cancelGrace: Duration.millis(50) })
        yield* prompt(client, sessionId, "long task")
        yield* client.notify("session/cancel", { sessionId })
        yield* client.update(idle)
        assert.include(ends(seen)[0]?.annotations, { outcome: "cancelled", ended_by: "cancel_grace" })
        assertClosed(seen)
      })
    ))

  it.live("a lost connection ends the turn as an error", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const dropped = yield* Deferred.make<never, LettaDisconnected>()
        const client = yield* startWith(
          LettaAppServer.layerConnection({ ...fake.connection, closed: Deferred.await(dropped) }, fake.cli),
          { config: { agentId: Option.some(Fake.AGENT_ID) }, host: { home: "/nonexistent-home", cwd: "/work" } }
        )
        yield* client.request("initialize", initializeHybrid)
        const sessionId = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId as string
        yield* prompt(client, sessionId, "hello")
        const conversation = yield* fake.conversation
        yield* say(fake, conversation, "Working", "run-1")
        yield* Deferred.fail(dropped, new LettaDisconnected({ message: "The connection was lost" }))
        const ended = yield* client.update(idle)
        assert.strictEqual(ended.stopReason, "error")

        const [end] = ends(seen)
        assert.strictEqual(end?.message, "The turn ended: error (The connection was lost)")
        assert.include(end?.annotations, { outcome: "error", ended_by: "connection_lost", runs: "run-1" })
        assertClosed(seen)
      })
    ))

  it.live("a prompt Letta does not take ends as rejected, and its failed call is a span of its own", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV2(fake)
        yield* fake.on("input", () => ({ success: false, error: "The model is not available" }))
        const answer = yield* prompt(client, sessionId, "hello")
        assert.isDefined(answer.error)

        assert.lengthOf(ends(seen), 0)
        const [span] = turnSpans(seen)
        assert.include(span === undefined ? {} : attributes(span), { outcome: "rejected", ended_by: "not_accepted" })
        // The call is a span of its own, with the command's type and how it went.
        const calls = pipe(
          seen.spans,
          Arr.filter((s) => s.name === "LettaAppServer.call"),
          Arr.map(attributes),
          Arr.filter((attrs) => attrs["command"] === "input")
        )
        assert.deepStrictEqual(calls, [{ command: "input", outcome: "failed" }])
        assertClosed(seen)
      })
    ))

  it.live("a prompt held behind a turn waits for it, and a cancel closes its diagnostics", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV2(fake)
        yield* prompt(client, sessionId, "first")
        const second = yield* client.start("session/prompt", { sessionId, prompt: text("second") })
        yield* reaches(seen, (seen) => turnSpans(seen).length === 2)
        yield* Effect.sleep("30 millis")

        yield* client.notify("session/cancel", { sessionId })
        assert.strictEqual((yield* second.response).error?.code, -32800)
        yield* client.update(idle)
        yield* client.dispatched

        const held = pipe(
          turnSpans(seen),
          Arr.map(attributes),
          Arr.findFirst((attrs) => attrs["outcome"] === "rejected")
        )
        assert.isTrue(Option.isSome(held))
        if (Option.isNone(held)) return
        assert.include(held.value, { ended_by: "not_sent", "wait.previous_turn.count": 1 })
        assert.isAtLeast(Number(held.value["wait.previous_turn.ms"]), 25)
        // Letta got the first prompt only.
        assert.lengthOf(Arr.filter(yield* Ref.get(fake.commands), isInput), 1)
        assertClosed(seen)
      })
    ))

  it.live("a prompt Letta queues waits in its queue until Letta starts it", () =>
    observed((seen) =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV2(fake)
        yield* fake.on("input", () => ({ success: true, accepted: true, disposition: "queued" }))
        const receipt = yield* prompt(client, sessionId, "queued")
        const conversation = yield* fake.conversation
        yield* Effect.sleep("30 millis")
        yield* fake.emit({
          ...Fake.queue(conversation, []),
          removed: [{ client_message_id: receipt.result.messageId, disposition: "dequeued" }]
        })
        yield* say(fake, conversation, "Now", "run-1")
        yield* fake.emit(Fake.turnFinished(conversation, "end_turn", { run_id: "run-1" }))
        yield* client.update(idle)

        const [span] = turnSpans(seen)
        const attrs = span === undefined ? {} : attributes(span)
        assert.include(attrs, { disposition: "queued", "wait.letta_queue.count": 1 })
        assert.isAtLeast(Number(attrs["wait.letta_queue.ms"]), 25)
        // A wait this long is on the summary line too.
        assert.match(String(ends(seen)[0]?.annotations["waits"]), /letta_queue \S/)
        const steps = Arr.map(seen.lines, (line) => line.message)
        assert.includeMembers(steps, ["Letta queued the prompt", "Letta started the queued prompt"])
        assertClosed(seen)
      })
    ))

  it.live("a turn still open when lacp stops is closed as abandoned", () =>
    observed((seen) =>
      Effect.gen(function*() {
        yield* Effect.scoped(Effect.gen(function*() {
          const fake = yield* Fake.make
          const { client, sessionId } = yield* setupV2(fake)
          yield* prompt(client, sessionId, "never answered")
          assert.deepStrictEqual(Arr.map(turnSpans(seen), (span) => span.status._tag), ["Started"])
        }))
        const [span] = turnSpans(seen)
        assert.include(span === undefined ? {} : attributes(span), { outcome: "abandoned", ended_by: "session_closed" })
        assert.isTrue(
          Arr.some(seen.lines, (line) =>
            line.message === "The turn was still open when its session closed" &&
            line.annotations["outcome"] === "abandoned")
        )
        assertClosed(seen)
      })
    ))
})

describe("the summary on the turn's last line", () => {
  const summary = (waits: ReadonlyArray<TurnTrace.WaitTotal>): TurnTrace.Summary => ({
    sessionId: "session",
    messageId: Option.some("message"),
    conversationId: Option.some("conv-1"),
    outcome: "end_turn",
    endedBy: "letta",
    total: 1500,
    steps: { submitted: 0, accepted: 4, started: 5, first_output: 20 },
    disposition: Option.some("queued"),
    waits,
    runs: ["run-1", "run-2"]
  })

  it("names what the turn waited for, without the waits too short to matter", () => {
    assert.deepStrictEqual(
      TurnTrace.annotations(summary([
        { kind: "letta_queue", count: 1, millis: 1 },
        { kind: "approval", count: 1, millis: TurnTrace.SHORTEST_WAIT_SHOWN },
        { kind: "tool", count: 3, millis: 5000 },
        { kind: "compaction", count: 1, millis: TurnTrace.SHORTEST_WAIT_SHOWN - 1 }
      ])),
      {
        outcome: "end_turn",
        ended_by: "letta",
        accepted: "4ms",
        first_output: "20ms",
        waits: "approval 10ms, tool 5s x3",
        runs: "run-1,run-2",
        conversation: "conv-1"
      }
    )
  })

  it("has no waits when every one of them was too short to matter", () => {
    const annotations = TurnTrace.annotations(summary([{ kind: "letta_queue", count: 1, millis: 2 }]))
    assert.notProperty(annotations, "waits")
  })
})
