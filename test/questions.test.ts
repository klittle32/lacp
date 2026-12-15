/**
 * Letta's questions to the user as ACP elicitation forms (issue #10).
 *
 * The frames come from a real Letta Code (`fixtures/question-frames.json`,
 * through `helpers/QuestionFrames.ts`): a question is a tool call that
 * returns a receipt at once, and its answer is a user message lacp sends,
 * for which Letta runs a turn.
 *
 * Every wait is for something only the test's own step causes: the form of
 * its tool call, the answer message for its tool call, or a state update at
 * or after an index the test took.
 */
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import {
  Array as Arr,
  Effect,
  Fiber,
  FileSystem,
  Option,
  pipe,
  Record as Rec,
  Ref,
  Scheduler,
  String as Str
} from "effect"
import { LettaAppServer } from "../src/letta/AppServer.ts"
import * as Questions from "../src/letta/Questions.ts"
import {
  allowOnce,
  idle,
  initializeHybrid,
  isInput,
  type Message,
  type PermissionPolicy,
  sent,
  setupV1,
  setupV2,
  start,
  startWith,
  type TestClient,
  text,
  unanswered
} from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"
import * as Q from "./helpers/QuestionFrames.ts"

const LIBRARY: Q.AskedQuestion = {
  question: "Which library should we use?",
  header: "Library",
  options: [
    { label: "Effect", description: "Typed effects" },
    { label: "Plain promises", description: "No dependency" }
  ]
}

const FEATURES: Q.AskedQuestion = {
  question: "Which features do you want?",
  header: "Features",
  multiSelect: true,
  options: [
    { label: "Logging", description: "Structured logs" },
    { label: "Metrics", description: "Counters" },
    { label: "Tracing", description: "Spans" }
  ]
}

const RUN = "local-run-1"

/** Waits until `check` finds something. */
const until = <A>(check: Effect.Effect<Option.Option<A>>): Effect.Effect<A> =>
  Effect.flatMap(
    check,
    Option.match({
      onNone: () => Effect.sleep("2 millis").pipe(Effect.andThen(until(check))),
      onSome: Effect.succeed
    })
  )

const forms = (client: TestClient) =>
  Effect.map(client.agentRequests, (all) => Arr.filter(all, (m) => m.method === "elicitation/create"))

/** The `elicitation/create` the client was sent for a tool call. */
const formFor = (client: TestClient, toolCallId: string) =>
  until(Effect.map(forms(client), Arr.findFirst((m) => m.params.toolCallId === toolCallId)))

/** The `$/cancel_request` for a request of the agent. */
const cancelOf = (client: TestClient, request: Message) =>
  until(
    Effect.map(
      client.agentNotifications,
      Arr.findFirst((m) => m.method === "$/cancel_request" && m.params.requestId === request.id)
    )
  )

/** Answers forms with `result` and permission requests with "allow once". */
const answering = (result: unknown): PermissionPolicy => (params) =>
  params.requestedSchema === undefined ? allowOnce(params) : result

const states = (updates: ReadonlyArray<any>) =>
  pipe(
    Arr.filter(updates, (u) => u.sessionUpdate === "state_update"),
    Arr.map((u): string => u.state)
  )

const isState = (state: string) => (u: any) => u.sessionUpdate === "state_update" && u.state === state

interface Asking {
  readonly fake: Fake.FakeLetta
  readonly client: TestClient
  readonly sessionId: string
  readonly conversation: string
}

/** A v2 session of a client that presents forms, with a turn running. */
const asking = Effect.fnUntraced(function*(policy: PermissionPolicy) {
  const fake = yield* Fake.make
  const { client, sessionId } = yield* setupV2(fake)
  yield* client.setPermissionPolicy(policy)
  yield* client.request("session/prompt", { sessionId, prompt: text("go") })
  const conversation = yield* fake.conversation
  return { fake, client, sessionId, conversation } satisfies Asking
})

/** Letta's model posts `questions` under `toolCallId`; returns the form the client is asked. */
const ask = (s: Asking, toolCallId: string, questions: ReadonlyArray<Q.AskedQuestion>, run = RUN) =>
  Q.post(s.fake, s.conversation, toolCallId, questions, run).pipe(Effect.andThen(formFor(s.client, toolCallId)))

/** Letta's turn ends with a form open: the session waits for the user. Returns the index after that update. */
const endLettaTurn = (s: Asking, run = RUN) =>
  Effect.gen(function*() {
    const from = (yield* s.client.updates).length
    yield* s.fake.emit(Fake.turnFinished(s.conversation, "end_turn", { run_id: run }))
    yield* s.client.update(isState("requires_action"), from)
    yield* s.client.dispatched
    return (yield* s.client.updates).length
  })

/** The reply lacp sent Letta for a tool call's questions. */
const replyTo = (s: Asking, toolCallId: string) =>
  Effect.gen(function*() {
    const command: any = yield* s.fake.waitFor(Q.isAnswerTo(toolCallId))
    return { command, reply: yield* Q.replyIn(command) }
  })

/** What Letta was sent that is not a read: prompts, answers, approvals, aborts. */
const count = (fake: Fake.FakeLetta) => Ref.get(fake.commands).pipe(Effect.map((all) => all.length))

describe("questions as forms", () => {
  describe("the form", () => {
    it.live("one question with one choice is a titled oneOf and an optional text field", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        const form = yield* ask(s, "call-single", [LIBRARY])
        assert.deepStrictEqual(form.params, {
          sessionId: s.sessionId,
          toolCallId: "call-single",
          mode: "form",
          message: "Which library should we use?",
          requestedSchema: {
            type: "object",
            properties: {
              q1: {
                type: "string",
                title: "Library",
                description: "Which library should we use?",
                oneOf: [
                  { const: "Effect", title: "Effect", description: "Typed effects" },
                  { const: "Plain promises", title: "Plain promises", description: "No dependency" }
                ]
              },
              q1_other: {
                type: "string",
                title: "Library (other)",
                description: "Another answer to: Which library should we use?"
              }
            }
          }
        })
        // One scope only, and nothing the client's form does not take.
        assert.isUndefined(form.params.requestId)
        assert.isUndefined(form.params.requestedSchema.required)
      }))

    it.live("a question with several choices is an array of titled anyOf items", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        const form = yield* ask(s, "call-multi", [FEATURES])
        assert.strictEqual(form.params.message, "Which features do you want?")
        assert.deepStrictEqual(form.params.requestedSchema, {
          type: "object",
          properties: {
            q1: {
              type: "array",
              title: "Features",
              description: "Which features do you want?",
              items: {
                anyOf: [
                  { const: "Logging", title: "Logging", description: "Structured logs" },
                  { const: "Metrics", title: "Metrics", description: "Counters" },
                  { const: "Tracing", title: "Tracing", description: "Spans" }
                ]
              },
              maxItems: 3
            },
            q1_other: {
              type: "string",
              title: "Features (other)",
              description: "Anything else to add for: Which features do you want?"
            }
          }
        })
      }))

    it.live("several questions of one call are one form, in order", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        const form = yield* ask(s, "call-two", [LIBRARY, FEATURES])
        assert.strictEqual(form.params.message, "The agent has 2 questions for you.")
        assert.deepStrictEqual(Rec.keys(form.params.requestedSchema.properties), ["q1", "q1_other", "q2", "q2_other"])
        assert.strictEqual(form.params.requestedSchema.properties.q1.type, "string")
        assert.strictEqual(form.params.requestedSchema.properties.q2.type, "array")
        assert.strictEqual((yield* forms(s.client)).length, 1)
      }))

    it.live("the tool call shows the questions as text, not the receipt", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        yield* ask(s, "call-shown", [LIBRARY])
        const done = yield* s.client.update((u) =>
          u.sessionUpdate === "tool_call_update" && u.toolCallId === "call-shown" && u.status === "completed"
        )
        assert.deepStrictEqual(done.content, [{
          type: "content",
          content: {
            type: "text",
            text: "Which library should we use?\n- Effect: Typed effects\n- Plain promises: No dependency"
          }
        }])
      }))
  })

  describe("an answered form", () => {
    it.live("waits as requires_action once Letta's turn ends, then runs the answer's turn to its end", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        const form = yield* ask(s, "call-held", [LIBRARY])
        const before = yield* count(s.fake)
        const waiting = yield* endLettaTurn(s)
        // Letta's turn is over and the client's is not: nothing was sent, and no idle.
        assert.strictEqual(yield* count(s.fake), before)

        yield* s.client.respond(form.id, { action: "accept", content: { q1: "Effect" } })
        const { command, reply } = yield* replyTo(s, "call-held")
        assert.deepStrictEqual(reply, {
          type: "ask_user_question_response",
          version: 2,
          toolCallId: "call-held",
          questions: [LIBRARY],
          status: "answered",
          answers: { "Which library should we use?": "Effect" }
        })
        // The answer is a user message that keeps the tool on offer, as a prompt does.
        assert.strictEqual(command.payload.messages[0].role, "user")
        assert.strictEqual(command.payload.exclude_interactive_tools, false)
        assert.deepStrictEqual(command.payload.client_toolset, { include: ["AskUserQuestion"] })
        assert.isTrue(
          Str.startsWith(
            Q.contentOf(command),
            "<task-notification>\n<task-id>call-held</task-id>\n<summary>User answered your questions.</summary>\n"
          )
        )

        yield* s.client.update(isState("running"), waiting)
        yield* Q.answerTurn(s.fake, s.conversation, command, "Effect it is.")
        const ended = yield* s.client.update(idle, waiting)
        assert.strictEqual(ended.stopReason, "end_turn")
        yield* s.client.dispatched

        const updates = yield* s.client.updates
        assert.deepStrictEqual(states(updates), ["running", "requires_action", "running", "idle"])
        assert.isTrue(
          Arr.some(updates, (u) => u.sessionUpdate === "agent_message_chunk" && u.content.text === "Effect it is.")
        )
        // The answer is lacp's message, never shown as the user's.
        assert.strictEqual(Arr.filter(updates, (u) => u.sessionUpdate === "user_message").length, 1)
        assert.strictEqual((yield* Q.answersSent(s.fake)).length, 1)
        assert.deepStrictEqual(yield* s.client.agentNotifications, [])
      }))

    it.live("a call Letta posts again after its answer opens no second form", () =>
      Effect.gen(function*() {
        const s = yield* asking(answering({ action: "accept", content: { q1: "Effect" } }))
        yield* ask(s, "call-again", [LIBRARY])
        yield* replyTo(s, "call-again")
        yield* Q.post(s.fake, s.conversation, "call-again", [LIBRARY])
        // Processing a later receipt establishes a frame barrier for the repeat.
        yield* ask(s, "next-call", [LIBRARY])
        yield* replyTo(s, "next-call")
        const again = Arr.filter(yield* forms(s.client), (m) => m.params.toolCallId === "call-again")
        assert.lengthOf(again, 1)
        assert.lengthOf(Arr.filter(yield* Q.answersSent(s.fake), Q.isAnswerTo("call-again")), 1)
      }))

    it.live("a later turn that reuses an answered call's id is asked again", () =>
      Effect.gen(function*() {
        // Some providers number tool calls per response, so a later turn can repeat an id.
        const id = "call-0"
        const s = yield* asking(unanswered)
        const first = yield* ask(s, id, [LIBRARY])
        const waiting = yield* endLettaTurn(s)
        yield* s.client.respond(first.id, { action: "accept", content: { q1: "Effect" } })
        const { command } = yield* replyTo(s, id)
        yield* Q.answerTurn(s.fake, s.conversation, command, "Effect it is.")
        yield* s.client.update(idle, waiting)
        yield* s.client.dispatched

        yield* s.client.request("session/prompt", { sessionId: s.sessionId, prompt: text("next") })
        yield* Q.post(s.fake, s.conversation, id, [FEATURES], "local-run-2")
        // Processing a later receipt establishes a frame barrier for the repeat.
        yield* ask(s, "call-1", [LIBRARY], "local-run-2")
        const asked = Arr.filter(yield* forms(s.client), (m) => m.params.toolCallId === id)
        assert.deepStrictEqual(Arr.map(asked, (m) => m.params.message), [LIBRARY.question, FEATURES.question])
      }))

    const mappings: ReadonlyArray<{
      readonly name: string
      readonly content: unknown
      readonly answers: Record<string, string>
    }> = [
      {
        name: "a choice and several choices",
        content: { q1: "Plain promises", q2: ["Logging", "Tracing"] },
        answers: { [LIBRARY.question]: "Plain promises", [FEATURES.question]: "Logging, Tracing" }
      },
      {
        name: "the user's own words win over a choice, and follow several choices",
        content: { q1: "Effect", q1_other: "  Something else  ", q2: ["Metrics"], q2_other: "alerts" },
        answers: { [LIBRARY.question]: "Something else", [FEATURES.question]: "Metrics, alerts" }
      },
      {
        name: "own words alone answer either kind",
        content: { q1_other: "Neither", q2: [], q2_other: "None of them" },
        answers: { [LIBRARY.question]: "Neither", [FEATURES.question]: "None of them" }
      },
      {
        name: "a skipped question is answered as not answered",
        content: { q2: ["Metrics", "Metrics"], q1: null, unknown: 3 },
        answers: { [LIBRARY.question]: Questions.NO_ANSWER, [FEATURES.question]: "Metrics" }
      }
    ]
    for (const mapping of mappings) {
      it.live(`maps ${mapping.name}`, () =>
        Effect.gen(function*() {
          const s = yield* asking(answering({ action: "accept", content: mapping.content }))
          yield* ask(s, "call-map", [LIBRARY, FEATURES])
          const { reply } = yield* replyTo(s, "call-map")
          assert.strictEqual(reply.status, "answered")
          assert.deepStrictEqual(reply.answers, mapping.answers)
          assert.deepStrictEqual(reply.questions, [LIBRARY, FEATURES])
        }))
    }
  })

  describe("a form that is not answered", () => {
    const dismissals: ReadonlyArray<{ readonly name: string; readonly result: unknown }> = [
      { name: "decline", result: { action: "decline" } },
      { name: "cancel", result: { action: "cancel" } },
      { name: "an action lacp does not know", result: { action: "snooze", content: { q1: "Effect" } } },
      { name: "accept without content", result: { action: "accept" } },
      {
        name: "accept with nothing chosen",
        result: { action: "accept", content: { q1: null, q2: [], q1_other: " " } }
      },
      { name: "content that is not an object", result: { action: "accept", content: "Effect" } },
      { name: "a choice that was not offered", result: { action: "accept", content: { q1: "Rust" } } },
      {
        name: "one of several choices not offered",
        result: { action: "accept", content: { q2: ["Logging", "Nope"] } }
      },
      { name: "a number for a choice", result: { action: "accept", content: { q1: 1 } } },
      { name: "one value where a list belongs", result: { action: "accept", content: { q2: "Logging" } } },
      { name: "text that is not text", result: { action: "accept", content: { q1: "Effect", q1_other: { a: 1 } } } },
      { name: "a result without an action", result: { content: { q1: "Effect" } } }
    ]
    for (const dismissal of dismissals) {
      it.live(`tells Letta "dismissed" once for ${dismissal.name}, and the turn goes on`, () =>
        Effect.gen(function*() {
          const s = yield* asking(answering(dismissal.result))
          yield* ask(s, "call-no", [LIBRARY, FEATURES])
          const { command, reply } = yield* replyTo(s, "call-no")
          assert.deepStrictEqual(reply, {
            type: "ask_user_question_response",
            version: 2,
            toolCallId: "call-no",
            questions: [LIBRARY, FEATURES],
            status: "dismissed"
          })
          assert.isTrue(Str.includes(Q.contentOf(command), "<summary>User dismissed your questions.</summary>"))

          // Letta's turn ends, then the turn it runs for the dismissal: the client's turn ends once, there.
          yield* s.fake.emit(Fake.turnFinished(s.conversation, "end_turn", { run_id: RUN }))
          yield* Q.answerTurn(s.fake, s.conversation, command, "Then I will decide myself.")
          const ended = yield* s.client.update(idle)
          assert.strictEqual(ended.stopReason, "end_turn")
          yield* s.client.dispatched
          assert.deepStrictEqual(states(yield* s.client.updates), ["running", "idle"])
          // One message to Letta, and no second way of asking: neither another form nor a permission request.
          assert.strictEqual((yield* Q.answersSent(s.fake)).length, 1)
          assert.deepStrictEqual(Arr.map(yield* s.client.agentRequests, (m) => m.method), ["elicitation/create"])
        }))
    }

    it.live("a client that answers with an error is a dismissal too", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        const form = yield* ask(s, "call-error", [LIBRARY])
        yield* s.client.raw(
          `{"jsonrpc":"2.0","id":${String(form.id)},"error":{"code":-32602,"message":"Unsupported form"}}`
        )
        const { reply } = yield* replyTo(s, "call-error")
        assert.strictEqual(reply.status, "dismissed")
        assert.strictEqual((yield* Q.answersSent(s.fake)).length, 1)
      }))

    it.live("ends the work with Letta's own end when Letta does not take the answer", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        yield* s.fake.on(
          "input",
          (command) =>
            Q.isAnswer(command)
              ? { success: true, accepted: false }
              : { success: true, accepted: true, disposition: "started" }
        )
        const form = yield* ask(s, "call-refused", [LIBRARY])
        const waiting = yield* endLettaTurn(s)
        yield* s.client.respond(form.id, { action: "accept", content: { q1: "Effect" } })
        const ended = yield* s.client.update(idle, waiting)
        assert.strictEqual(ended.stopReason, "end_turn")
        assert.strictEqual((yield* Q.answersSent(s.fake)).length, 1)
      }))
  })

  describe("a form that is withdrawn", () => {
    it.live("session/cancel cancels the form and tells Letta nothing about the questions", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        const form = yield* ask(s, "call-cancel", [LIBRARY])
        yield* s.client.notify("session/cancel", { sessionId: s.sessionId })
        yield* cancelOf(s.client, form)
        yield* s.fake.waitFor((c) => c.type === "abort_message")
        yield* s.fake.emit(Fake.turnFinished(s.conversation, "cancelled", { run_id: RUN }))
        const ended = yield* s.client.update(idle)
        assert.strictEqual(ended.stopReason, "cancelled")
        yield* s.client.dispatched
        assert.deepStrictEqual(yield* Q.answersSent(s.fake), [])
        assert.strictEqual((yield* s.client.agentNotifications).length, 1)
        // A late answer of the client to the cancelled request changes nothing.
        yield* s.client.respond(form.id, { action: "accept", content: { q1: "Effect" } })
        yield* s.client.dispatched
        assert.deepStrictEqual(yield* Q.answersSent(s.fake), [])
        assert.deepStrictEqual(states(yield* s.client.updates), ["running", "idle"])
      }))

    it.live("session/cancel while the session waits for the answer ends the turn as cancelled", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        const form = yield* ask(s, "call-cancel-held", [LIBRARY])
        const waiting = yield* endLettaTurn(s)
        yield* s.client.notify("session/cancel", { sessionId: s.sessionId })
        yield* cancelOf(s.client, form)
        const ended = yield* s.client.update(idle, waiting)
        assert.strictEqual(ended.stopReason, "cancelled")
        yield* s.client.dispatched
        assert.deepStrictEqual(yield* Q.answersSent(s.fake), [])
        assert.deepStrictEqual(states(yield* s.client.updates), ["running", "requires_action", "idle"])
      }))

    it.live("session/close cancels the form and tells Letta nothing about the questions", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        const form = yield* ask(s, "call-close", [LIBRARY])
        const closed = yield* s.client.request("session/close", { sessionId: s.sessionId })
        assert.isUndefined(closed.error)
        yield* cancelOf(s.client, form)
        assert.deepStrictEqual(yield* Q.answersSent(s.fake), [])
        assert.strictEqual(yield* s.fake.runtimes, 0)
      }))

    it.live("session/delete cancels the form and tells Letta nothing about the questions", () =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        // Deleting a session needs a home it can keep its records in.
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "lacp-questions-" })
        const client = yield* startWith(LettaAppServer.layerConnection(fake.connection, fake.cli), {
          config: { agentId: Option.some(Fake.AGENT_ID) },
          host: { home, cwd: "/work" }
        })
        yield* client.request("initialize", initializeHybrid)
        yield* client.setPermissionPolicy(unanswered)
        const sessionId: string = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId
        yield* client.request("session/prompt", { sessionId, prompt: text("go") })
        const s = { fake, client, sessionId, conversation: yield* fake.conversation }
        const form = yield* ask(s, "call-delete", [LIBRARY])
        const deleted = yield* s.client.request("session/delete", { sessionId: s.sessionId })
        assert.isUndefined(deleted.error)
        yield* cancelOf(s.client, form)
        assert.deepStrictEqual(yield* Q.answersSent(s.fake), [])
        assert.strictEqual(yield* s.fake.runtimes, 0)
      }).pipe(Effect.provide(NodeServices.layer)))

    it.live("a turn that fails takes its form with it", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        const form = yield* ask(s, "call-failed", [LIBRARY])
        yield* s.fake.emit(Fake.turnFinished(s.conversation, "error", { run_id: RUN, error: "The model failed" }))
        yield* cancelOf(s.client, form)
        yield* s.client.update(idle)
        yield* s.client.dispatched
        assert.deepStrictEqual(yield* Q.answersSent(s.fake), [])
        assert.deepStrictEqual(states(yield* s.client.updates), ["running", "idle"])
      }))

    it.live("a cancellation the turn's end overtakes while an answer is on its way tells Letta nothing", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        const form = yield* ask(s, "call-overtaken", [LIBRARY])
        const delivery = yield* s.fake.gate("input")
        yield* s.client.respond(form.id, { action: "accept", content: { q1: "Effect" } })
        yield* delivery.entered
        // The cancellation waits for the answer on its way to Letta.
        const cancel = yield* s.client.agent.cancel(s.sessionId, "keep").pipe(
          Effect.provideService(Scheduler.PreventSchedulerYield, true),
          Effect.forkChild({ startImmediately: true })
        )
        // Meanwhile Letta's turn fails, and its end waits for that answer too.
        const from = (yield* s.client.updates).length
        yield* s.fake.emit(Fake.turnFinished(s.conversation, "error", { run_id: RUN, error: "The model failed" }))
        yield* s.client.update(idle, from)
        yield* delivery.open
        yield* Fiber.join(cancel)
        yield* s.client.dispatched
        const abort = yield* s.fake.waitFor((c) => c.type === "abort_message").pipe(Effect.timeoutOption("100 millis"))
        assert.isTrue(Option.isNone(abort))
        assert.deepStrictEqual(states(yield* s.client.updates), ["running", "idle"])
      }))
  })

  describe("more than one request open", () => {
    it.live("two calls in one turn are two forms, each answered once, and the turn ends after both", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        const first = yield* ask(s, "call-a", [LIBRARY])
        const second = yield* ask(s, "call-b", [FEATURES])
        assert.notStrictEqual(first.id, second.id)
        const waiting = yield* endLettaTurn(s)

        yield* s.client.respond(second.id, { action: "accept", content: { q1: ["Tracing"] } })
        const b = yield* replyTo(s, "call-b")
        assert.deepStrictEqual(b.reply.answers, { [FEATURES.question]: "Tracing" })
        yield* s.client.update(isState("running"), waiting)
        // The turn of that answer ends with the other form still open: the session waits again.
        const again = (yield* s.client.updates).length
        yield* Q.answerTurn(s.fake, s.conversation, b.command, "Tracing noted.", "run-b")
        yield* s.client.update(isState("requires_action"), again)

        yield* s.client.respond(first.id, { action: "decline" })
        const a = yield* replyTo(s, "call-a")
        assert.strictEqual(a.reply.status, "dismissed")
        yield* Q.answerTurn(s.fake, s.conversation, a.command, "Fine.", "run-a")
        const ended = yield* s.client.update(idle, again)
        assert.strictEqual(ended.stopReason, "end_turn")
        yield* s.client.dispatched

        assert.deepStrictEqual(states(yield* s.client.updates), [
          "running",
          "requires_action",
          "running",
          "requires_action",
          "running",
          "idle"
        ])
        assert.strictEqual((yield* Q.answersSent(s.fake)).length, 2)
        assert.deepStrictEqual(yield* s.client.agentNotifications, [])
      }))

    it.live("a form and a permission request are open together and answered apart", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        const form = yield* ask(s, "call-both", [LIBRARY])
        // The model's next step wants to run a tool that needs approval.
        yield* s.fake.emit({
          type: "control_request",
          request_id: "perm-both",
          runtime: Fake.runtime(s.conversation),
          request: {
            subtype: "can_use_tool",
            tool_name: "Bash",
            input: { command: "npm test", description: "Run tests" },
            tool_call_id: "call-bash",
            permission_suggestions: [],
            blocked_path: null
          }
        })
        const permission = yield* until(
          Effect.map(s.client.agentRequests, Arr.findFirst((m) => m.method === "session/request_permission"))
        )
        yield* s.client.update(isState("requires_action"))
        assert.deepStrictEqual(Arr.map(yield* s.client.agentRequests, (m) => m.method), [
          "elicitation/create",
          "session/request_permission"
        ])

        const waiting = (yield* s.client.updates).length
        yield* s.client.respond(permission.id, allowOnce(permission.params))
        yield* s.fake.waitFor(
          (c: any) => c.type === "input" && c.payload.kind === "approval_response"
        )
        yield* s.client.update(isState("running"), waiting)
        assert.deepStrictEqual(yield* Q.answersSent(s.fake), [])

        yield* s.client.respond(form.id, { action: "accept", content: { q1: "Effect" } })
        const { command, reply } = yield* replyTo(s, "call-both")
        assert.deepStrictEqual(reply.answers, { [LIBRARY.question]: "Effect" })
        yield* s.fake.emit(Fake.turnFinished(s.conversation, "end_turn", { run_id: RUN }))
        yield* Q.answerTurn(s.fake, s.conversation, command, "Done.")
        yield* s.client.update(idle)
        yield* s.client.dispatched

        assert.deepStrictEqual(states(yield* s.client.updates), ["running", "requires_action", "running", "idle"])
        assert.strictEqual((yield* Q.answersSent(s.fake)).length, 1)
        assert.strictEqual(
          Arr.filter(yield* sent(s.fake, "input"), (c) => c.payload.kind === "approval_response").length,
          1
        )
        assert.deepStrictEqual(yield* s.client.agentNotifications, [])
      }))
  })

  describe("a question outside a turn", () => {
    /** A v2 session whose first turn has ended. */
    const idleSession = Effect.gen(function*() {
      const s = yield* asking(unanswered)
      yield* s.fake.emit(Fake.turnFinished(s.conversation, "end_turn", { run_id: "run-0" }))
      yield* s.client.update(idle)
      yield* s.client.dispatched
      return { ...s, before: (yield* s.client.updates).length }
    })

    it.live("work Letta started on its own opens requires_action for its question and closes it", () =>
      Effect.gen(function*() {
        const s = yield* idleSession
        const form = yield* ask(s, "call-own", [LIBRARY], "run-own")
        yield* s.fake.emit(Fake.turnFinished(s.conversation, "end_turn", { run_id: "run-own" }))
        yield* s.client.update(isState("requires_action"), s.before)

        yield* s.client.respond(form.id, { action: "accept", content: { q1: "Plain promises" } })
        const { command, reply } = yield* replyTo(s, "call-own")
        assert.deepStrictEqual(reply.answers, { [LIBRARY.question]: "Plain promises" })
        yield* Q.answerTurn(s.fake, s.conversation, command, "Promises then.")
        const ended = yield* s.client.update(idle, s.before)
        assert.strictEqual(ended.stopReason, "end_turn")
        yield* s.client.dispatched

        assert.deepStrictEqual(states((yield* s.client.updates).slice(s.before)), [
          "running",
          "requires_action",
          "running",
          "idle"
        ])
        assert.strictEqual((yield* Q.answersSent(s.fake)).length, 1)
      }))

    it.live("session/cancel closes the requires_action of such a question", () =>
      Effect.gen(function*() {
        const s = yield* idleSession
        const form = yield* ask(s, "call-own-cancel", [LIBRARY], "run-own")
        yield* s.fake.emit(Fake.turnFinished(s.conversation, "end_turn", { run_id: "run-own" }))
        yield* s.client.update(isState("requires_action"), s.before)
        yield* s.client.notify("session/cancel", { sessionId: s.sessionId })
        yield* cancelOf(s.client, form)
        const ended = yield* s.client.update(idle, s.before)
        assert.strictEqual(ended.stopReason, "cancelled")
        yield* s.client.dispatched
        assert.deepStrictEqual(states((yield* s.client.updates).slice(s.before)), [
          "running",
          "requires_action",
          "idle"
        ])
        assert.deepStrictEqual(yield* Q.answersSent(s.fake), [])
      }))
  })

  describe("never a form", () => {
    it.live("a repeated ambiguous receipt replaces an open form and sends one dismissal", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        const id = "call-replaced"
        const form = yield* ask(s, id, [LIBRARY])
        const ambiguous = [LIBRARY, { ...LIBRARY, header: "Another" }]
        yield* Q.post(s.fake, s.conversation, id, ambiguous)
        yield* cancelOf(s.client, form)
        assert.strictEqual((yield* replyTo(s, id)).reply.status, "dismissed")
        yield* s.client.respond(form.id, { action: "accept", content: { q1: "Effect" } })
        yield* Q.post(s.fake, s.conversation, id, ambiguous)
        // Processing a later receipt establishes a frame barrier for the duplicate.
        yield* ask(s, "next-call", [LIBRARY])
        assert.lengthOf(yield* Q.answersSent(s.fake), 1)
      }))

    it.live("dismisses questions whose answers would overwrite each other", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        yield* Q.post(s.fake, s.conversation, "call-duplicate", [LIBRARY, { ...LIBRARY, header: "Another" }])
        const { reply } = yield* replyTo(s, "call-duplicate")
        assert.strictEqual(reply.status, "dismissed")
        assert.deepStrictEqual(yield* s.client.agentRequests, [])
        assert.lengthOf(yield* Q.answersSent(s.fake), 1)
      }))

    it.live("a question that asks for a secret gets no form, and Letta is told it was dismissed", () =>
      Effect.gen(function*() {
        const s = yield* asking(unanswered)
        yield* Q.post(s.fake, s.conversation, "call-secret", [{
          ...LIBRARY,
          question: "Please paste your API key so I can continue"
        }])
        const { reply } = yield* replyTo(s, "call-secret")
        assert.strictEqual(reply.status, "dismissed")
        assert.deepStrictEqual(yield* s.client.agentRequests, [])
        assert.strictEqual((yield* Q.answersSent(s.fake)).length, 1)
      }))

    it.live("a question in a replayed history is a tool call of the past, not a form", () =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        // The stored rows of the tool call and its receipt, newest first, as Letta lists them.
        const rows = pipe(
          yield* Q.posting("call-stored", [LIBRARY]),
          Arr.map((frame: any) => frame.delta),
          Arr.filter((row: any) =>
            row.message_type === "approval_request_message" || row.message_type === "tool_return_message"
          ),
          Arr.reverse
        )
        yield* fake.on("conversation_messages_list", () => ({
          success: true,
          has_more: false,
          next_before: null,
          messages: rows
        }))
        const client = yield* start(fake)
        yield* client.setPermissionPolicy(unanswered)
        yield* client.request("initialize", initializeHybrid)
        const resumed = yield* client.request("session/resume", {
          sessionId: "conv-old",
          cwd: "/work",
          replayFrom: { type: "start" }
        })
        assert.isUndefined(resumed.error)
        yield* client.update((u) => u.sessionUpdate === "replay_complete")
        yield* client.dispatched
        // The history was read and shown: the stored call is there, completed.
        assert.isTrue(
          Arr.some(yield* client.updates, (u) => u.toolCallId === "call-stored" && u.status === "completed")
        )
        assert.deepStrictEqual(yield* client.agentRequests, [])
        assert.deepStrictEqual(yield* Q.answersSent(fake), [])
      }))

    it("tells a request for a secret from a choice between ways to authenticate", () => {
      const receipt = (question: string): Questions.Receipt => ({
        type: "ask_user_question",
        version: 2,
        toolCallId: "call",
        questions: [{ ...LIBRARY, question }]
      })
      for (
        const question of [
          "Please paste your API key so I can continue",
          "What is your database password?",
          "Enter the access token for the registry",
          "Can you provide your credentials?"
        ]
      ) assert.isTrue(Questions.asksForSecret(receipt(question)), question)
      for (
        const question of [
          "Which library should we use?",
          "Should the service authenticate with an API key or with OAuth?",
          "Where should the password hashing live?",
          "Which secret manager do you use?"
        ]
      ) assert.isFalse(Questions.asksForSecret(receipt(question)), question)
    })

    /** What Letta was sent as the prompt's payload, without its messages. */
    const promptOptions = (fake: Fake.FakeLetta) =>
      Effect.map(fake.waitFor(isInput), (command: any) => {
        const { messages: _messages, ...options } = command.payload
        return options
      })

    /**
     * A client that is not asked: the prompt does not offer the tool, and a
     * receipt that arrives all the same (another controller's prompt) is the
     * tool call it always was. No request, no state change, one end.
     */
    const notAsked = (s: Asking, toolCallId: string) =>
      Effect.gen(function*() {
        assert.deepStrictEqual(yield* promptOptions(s.fake), {
          kind: "create_message",
          exclude_interactive_tools: true
        })
        yield* Q.post(s.fake, s.conversation, toolCallId, [LIBRARY])
        yield* s.fake.emit(Fake.turnFinished(s.conversation, "end_turn", { run_id: RUN }))
      })

    const withoutForms: ReadonlyArray<{ readonly name: string; readonly capabilities: unknown }> = [
      { name: "no elicitation capability", capabilities: {} },
      { name: "URL elicitation only", capabilities: { elicitation: { url: {} } } }
    ]
    for (const { capabilities, name } of withoutForms) {
      it.live(`a v2 client with ${name} is sent no form and keeps the turn it had`, () =>
        Effect.gen(function*() {
          const fake = yield* Fake.make
          const client = yield* start(fake)
          yield* client.request("initialize", { ...initializeHybrid, capabilities })
          const sessionId: string = (yield* client.request("session/new", { cwd: "/work" })).result.sessionId
          yield* client.request("session/prompt", { sessionId, prompt: text("go") })
          const s = { fake, client, sessionId, conversation: yield* fake.conversation }
          yield* notAsked(s, "call-plain")
          const ended = yield* client.update(idle)
          assert.strictEqual(ended.stopReason, "end_turn")
          yield* client.dispatched
          assert.deepStrictEqual(yield* client.agentRequests, [])
          assert.deepStrictEqual(yield* Q.answersSent(fake), [])
          const updates = yield* client.updates
          assert.deepStrictEqual(states(updates), ["running", "idle"])
          assert.deepStrictEqual(
            pipe(
              Arr.filter(updates, (u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === "call-plain"),
              Arr.map((u): string => u.status)
            ),
            ["pending", "in_progress", "completed"]
          )
        }))
    }

    it.live("a v1 client is sent no form and its prompt ends with Letta's turn", () =>
      Effect.gen(function*() {
        const fake = yield* Fake.make
        const { client, sessionId } = yield* setupV1(fake)
        const prompt = yield* client.request("session/prompt", { sessionId, prompt: text("go") }).pipe(Effect.forkChild)
        yield* fake.waitFor(isInput)
        const s = { fake, client, sessionId, conversation: yield* fake.conversation }
        yield* notAsked(s, "call-v1")
        assert.deepStrictEqual((yield* Fiber.join(prompt)).result, { stopReason: "end_turn" })
        yield* client.dispatched
        assert.deepStrictEqual(yield* client.agentRequests, [])
        assert.deepStrictEqual(yield* Q.answersSent(fake), [])
        assert.deepStrictEqual(
          pipe(
            Arr.filter(
              yield* client.updates,
              (u) => u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update"
            ),
            Arr.filter((u) => u.toolCallId === "call-v1"),
            Arr.map((u): string => u.status)
          ),
          ["pending", "in_progress", "completed"]
        )
      }))
  })
})
