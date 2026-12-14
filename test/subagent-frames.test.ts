/**
 * What Letta Code sends for its background workers, for issue #17 (ACP child
 * sessions), and what lacp does with it today.
 *
 * `fixtures/subagent-frames/*.json` were captured from Letta Code 0.34.98 on
 * the local backend with a scripted model (`npm run capture:frames`), each
 * from one conversation driven on a raw App Server connection:
 *
 * - `worker-reports-back`: the model starts one worker with the `Agent` tool;
 *   its turn ends, the worker finishes, and Letta runs a turn with the report.
 * - `two-workers`: two `Agent` calls in one model message. The second worker
 *   runs a shell command.
 * - `worker-fails`: the worker's first model request is refused.
 * - `parent-cancelled`: `abort_message` while the parent's turn and the
 *   worker both run.
 * - `late-completion`: a second prompt is running when the worker finishes.
 * - `subagent-stop`: two workers, then one `subagent_stop` from the controller.
 * - `reflection`: `/reflect`, which starts Letta's own (silent) subagent.
 *
 * The sanitizer redacts every text, and with it `subagent_type`, `launch_tool`
 * and a stopped worker's `error`. The decision record
 * (`docs/decisions/0002-evidence/child-sessions.md`) has those from the raw runs.
 */
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Duration, Effect, FileSystem, Option, Order, Path, pipe, Record as Rec, Schema } from "effect"
import { idle, setupV2, text } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

const Fixture = Schema.fromJsonString(Schema.Array(Schema.Struct({ direction: Schema.String, frame: Schema.Any })))
type Captured = (typeof Fixture.Type)[number]

const fixture = (name: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = yield* path.fromFileUrl(new URL(`./fixtures/subagent-frames/${name}.json`, import.meta.url))
    return yield* Schema.decodeEffect(Fixture)(yield* fs.readFileString(file))
  }).pipe(Effect.provide(NodeServices.layer))

const received = (frames: ReadonlyArray<Captured>, type: string) =>
  Arr.filter(frames, (f) => f.direction === "received" && f.frame.type === type)

/** Every state a subagent was reported in, in order, without repeats. */
const statuses = (frames: ReadonlyArray<Captured>, subagentId: string): ReadonlyArray<string> =>
  pipe(
    received(frames, "update_subagent_state"),
    Arr.flatMap((f) => f.frame.subagents as ReadonlyArray<any>),
    Arr.filter((s) => s.subagent_id === subagentId),
    Arr.map((s): string => s.status),
    Arr.dedupeAdjacent
  )

/** The last report of each subagent the fixture names, in the order they first appear. */
const workers = (frames: ReadonlyArray<Captured>): ReadonlyArray<any> => {
  const all = Arr.flatMap(received(frames, "update_subagent_state"), (f) => f.frame.subagents as ReadonlyArray<any>)
  return pipe(
    Arr.dedupe(Arr.map(all, (s): string => s.subagent_id)),
    Arr.map((id) => Option.getOrThrow(Arr.findLast(all, (s) => s.subagent_id === id)))
  )
}

const isReportQueued = (f: Captured) =>
  f.frame.type === "update_queue" && Arr.some(f.frame.queue ?? [], (item: any) => item.kind === "task_notification")

const index = (frames: ReadonlyArray<Captured>, test: (f: Captured) => boolean, from = 0) =>
  pipe(
    Arr.findFirstIndex(Arr.drop(frames, from), test),
    Option.map((i) => i + from),
    Option.getOrThrow
  )

const hasState = (subagentId: string, status: string) => (f: Captured) =>
  f.frame.type === "update_subagent_state" &&
  Arr.some(f.frame.subagents as ReadonlyArray<any>, (s) => s.subagent_id === subagentId && s.status === status)

const turnEnds = (frames: ReadonlyArray<Captured>) =>
  Arr.map(received(frames, "turn_finished"), (f): string => f.frame.stop_reason)

describe("captured subagent frames (Letta Code 0.34.98)", () => {
  it.effect("a worker is a conversation of its own on the parent's agent, tied to the tool call that started it", () =>
    Effect.gen(function*() {
      const frames = yield* fixture("worker-reports-back")
      const parent = Option.getOrThrow(Arr.findFirst(frames, (f) => f.frame.type === "runtime_start_response")).frame
        .runtime
      const [worker] = workers(frames)
      assert.strictEqual(workers(frames).length, 1)
      // A forked worker (the Agent tool's default) is not another agent: only the conversation differs.
      assert.strictEqual(worker.agent_id, parent.agent_id)
      assert.strictEqual(worker.parent_agent_id, parent.agent_id)
      assert.strictEqual(worker.parent_conversation_id, parent.conversation_id)
      assert.notStrictEqual(worker.conversation_id, parent.conversation_id)
      assert.isTrue(worker.is_background)
      assert.isUndefined(worker.silent)
      const call = Option.getOrThrow(
        Arr.findFirst(
          received(frames, "stream_delta"),
          (f) => f.frame.delta.message_type === "approval_request_message"
        )
      ).frame.delta.tool_call
      assert.strictEqual(call.name, "Agent")
      assert.strictEqual(worker.tool_call_id, call.tool_call_id)
      // It is announced before it has a conversation: the first report has neither id.
      const first = Option.getOrThrow(Arr.head(received(frames, "update_subagent_state"))).frame
      assert.deepStrictEqual(first.subagents, [])
      const pending = Option.getOrThrow(
        Arr.findFirst(received(frames, "update_subagent_state"), hasState(worker.subagent_id, "pending"))
      ).frame.subagents[0]
      assert.isNull(pending.agent_id)
      assert.isNull(pending.conversation_id)
      assert.deepStrictEqual(statuses(frames, worker.subagent_id), ["pending", "running", "completed"])
    }))

  it.effect("its stream comes on the parent's runtime under subagent_id, with run ids that repeat the parent's", () =>
    Effect.gen(function*() {
      const frames = yield* fixture("worker-reports-back")
      const [worker] = workers(frames)
      const deltas = received(frames, "stream_delta")
      const own = Arr.filter(deltas, (f) => f.frame.subagent_id === worker.subagent_id)
      assert.deepStrictEqual(Arr.map(own, (f): string => f.frame.delta.message_type), [
        "assistant_message",
        "usage_statistics",
        "stop_reason"
      ])
      for (const f of own) assert.strictEqual(f.frame.runtime.conversation_id, worker.parent_conversation_id)
      const message = Option.getOrThrow(Arr.head(own)).frame.delta
      assert.strictEqual(message.conversation_id, worker.conversation_id)
      // No frame is addressed to the worker's conversation: there is no turn_finished for a worker.
      assert.isFalse(Arr.some(frames, (f) => f.frame.runtime?.conversation_id === worker.conversation_id))
      // Run ids count per conversation, so a worker's run id is also one of the parent's.
      const pair = yield* fixture("two-workers")
      const all = received(pair, "stream_delta")
      const runs = (own: boolean) =>
        pipe(
          Arr.filter(all, (f) => (f.frame.subagent_id !== undefined) === own),
          Arr.flatMap((f) => Option.toArray(Option.fromNullishOr(f.frame.delta.run_id as string | undefined))),
          Arr.dedupe
        )
      assert.include(runs(true), "local-run-1")
      assert.include(runs(false), "local-run-1")
    }))

  it.effect("the report follows the final state: a queued task_notification, its user message, then a turn", () =>
    Effect.gen(function*() {
      const frames = yield* fixture("worker-reports-back")
      const [worker] = workers(frames)
      const parentEnd = index(frames, (f) => f.frame.type === "turn_finished")
      const done = index(frames, hasState(worker.subagent_id, "completed"))
      const queued = index(frames, isReportQueued)
      const report = index(frames, (f) => f.frame.delta?.message_type === "user_message", queued)
      const reportEnd = index(frames, (f) => f.frame.type === "turn_finished", report)
      assert.isTrue(parentEnd < done && done < queued && queued < report && report < reportEnd)
      assert.deepStrictEqual(turnEnds(frames), ["end_turn", "end_turn"])
      // The report is not one of the controller's messages: its id is Letta's own.
      const sent = Arr.map(
        Arr.filter(frames, (f) => f.direction === "sent" && f.frame.type === "input"),
        (f): string => f.frame.payload.messages[0].client_message_id
      )
      assert.notInclude(sent, frames[report]?.frame.delta.otid)
    }))

  it.effect("two workers run at once, each with its own conversation and its own report turn", () =>
    Effect.gen(function*() {
      const frames = yield* fixture("two-workers")
      const [first, second] = workers(frames)
      assert.strictEqual(workers(frames).length, 2)
      assert.strictEqual(first.agent_id, second.agent_id)
      assert.notStrictEqual(first.conversation_id, second.conversation_id)
      assert.notStrictEqual(first.tool_call_id, second.tool_call_id)
      // Both were running in one report.
      assert.isTrue(
        Arr.some(
          received(frames, "update_subagent_state"),
          (f) =>
            Arr.every(f.frame.subagents as ReadonlyArray<any>, (s) => s.status === "running") &&
            f.frame.subagents.length === 2
        )
      )
      assert.deepStrictEqual(turnEnds(frames), ["end_turn", "end_turn", "end_turn"])
      assert.strictEqual(Arr.filter(frames, isReportQueued).length, 2)
      // A worker's tool call is in its report and in its stream, never in a control request.
      assert.deepStrictEqual(Arr.map(second.tool_calls as ReadonlyArray<any>, (c): string => c.name), ["Bash"])
      assert.deepStrictEqual(
        pipe(
          received(frames, "stream_delta"),
          Arr.filter((f) => f.frame.subagent_id === second.subagent_id),
          Arr.map((f): string => f.frame.delta.message_type),
          Arr.filter((type) => type === "tool_call_message" || type === "tool_return_message")
        ),
        ["tool_call_message", "tool_return_message"]
      )
      assert.deepStrictEqual(received(frames, "control_request"), [])
    }))

  it.effect("a worker that fails ends in `error`, and its report still runs a turn", () =>
    Effect.gen(function*() {
      const frames = yield* fixture("worker-fails")
      const [worker] = workers(frames)
      assert.deepStrictEqual(statuses(frames, worker.subagent_id), ["pending", "running", "error"])
      assert.isString(worker.error)
      assert.strictEqual(Arr.filter(frames, isReportQueued).length, 1)
      assert.deepStrictEqual(turnEnds(frames), ["end_turn", "end_turn"])
    }))

  it.effect("cancelling the parent's turn leaves the worker running, and it still reports", () =>
    Effect.gen(function*() {
      const frames = yield* fixture("parent-cancelled")
      const [worker] = workers(frames)
      const abort = index(frames, (f) => f.direction === "sent" && f.frame.type === "abort_message")
      const answer = Option.getOrThrow(Arr.head(received(frames, "abort_message_response"))).frame
      assert.isTrue(answer.aborted)
      const cancelled = index(frames, (f) => f.frame.type === "turn_finished")
      assert.strictEqual(frames[cancelled]?.frame.stop_reason, "cancelled")
      const done = index(frames, hasState(worker.subagent_id, "completed"))
      assert.isTrue(abort < cancelled && cancelled < done)
      assert.deepStrictEqual(statuses(frames, worker.subagent_id), ["pending", "running", "completed"])
      assert.deepStrictEqual(turnEnds(frames), ["cancelled", "end_turn"])
    }))

  it.effect("a worker that finishes during a later turn reports after that turn", () =>
    Effect.gen(function*() {
      const frames = yield* fixture("late-completion")
      const [worker] = workers(frames)
      const second = index(
        frames,
        (f) => f.direction === "sent" && f.frame.type === "input",
        index(frames, (f) => f.frame.type === "turn_finished")
      )
      const done = index(frames, hasState(worker.subagent_id, "completed"))
      const queued = index(frames, isReportQueued)
      const secondEnd = index(frames, (f) => f.frame.type === "turn_finished", second)
      const report = index(frames, (f) => f.frame.delta?.message_type === "user_message", secondEnd)
      // The report waits in the queue while the user's turn runs.
      assert.isTrue(second < done && done < queued && queued < secondEnd && secondEnd < report)
      assert.deepStrictEqual(turnEnds(frames), ["end_turn", "end_turn", "end_turn"])
    }))

  it.effect("subagent_stop names an agent, not a worker, and no report follows it", () =>
    Effect.gen(function*() {
      const frames = yield* fixture("subagent-stop")
      const [first, second] = workers(frames)
      const stop = index(frames, (f) => f.direction === "sent" && f.frame.type === "subagent_stop")
      const command = frames[stop]?.frame
      // Both workers are forks of the parent, so the one id the command takes fits either.
      assert.strictEqual(command.agent_id, first.agent_id)
      assert.strictEqual(command.agent_id, second.agent_id)
      assert.deepStrictEqual(Arr.sort(Rec.keys(command as Record<string, unknown>), Order.String), [
        "agent_id",
        "request_id",
        "runtime",
        "type"
      ])
      const answer = Option.getOrThrow(Arr.head(received(frames, "subagent_stop_response"))).frame
      assert.isTrue(answer.success)
      assert.isTrue(answer.stopped)
      assert.isTrue(answer.cleanup_confirmed)
      // Letta stopped the one started last, and the other ran on.
      assert.deepStrictEqual(statuses(frames, second.subagent_id), ["pending", "running", "error"])
      assert.deepStrictEqual(statuses(frames, first.subagent_id), ["pending", "running", "completed"])
      assert.isTrue(
        index(frames, hasState(second.subagent_id, "error")) < index(frames, hasState(first.subagent_id, "completed"))
      )
      // Neither the stopped worker nor the one that finished afterwards reported back.
      assert.isFalse(Arr.some(Arr.drop(frames, stop), isReportQueued))
      assert.deepStrictEqual(turnEnds(frames), ["end_turn"])
    }))

  it.effect("Letta's own reflection is marked silent, has no tool call, and streams nothing", () =>
    Effect.gen(function*() {
      const frames = yield* fixture("reflection")
      const [reflection] = workers(frames)
      assert.strictEqual(workers(frames).length, 1)
      assert.isTrue(reflection.silent)
      assert.isTrue(reflection.is_background)
      assert.isUndefined(reflection.tool_call_id)
      assert.isFalse("launch_tool" in reflection)
      assert.deepStrictEqual(statuses(frames, reflection.subagent_id), ["pending", "running", "completed"])
      assert.isFalse(Arr.some(received(frames, "stream_delta"), (f) => f.frame.subagent_id !== undefined))
      // Its end is told in a user message, without a queued report and without a turn.
      assert.isFalse(Arr.some(frames, isReportQueued))
      assert.deepStrictEqual(turnEnds(frames), ["end_turn"])
    }))
})

/**
 * A subagent's report as Letta Code 0.34.98 writes it. The sanitizer redacts
 * the text of the captured one, so a replay restores it around the ids the
 * fixture kept.
 */
const notification = (worker: any) =>
  `<task-notification>\n<task-id>task_1</task-id>\n<seq>1</seq>\n<status>completed</status>\n` +
  `<summary>Agent "worker" completed</summary>\n` +
  `<result>subagent_type=fork subagent_id=${worker.subagent_id} subagent_status=success ` +
  `agent_id=${worker.agent_id} conversation_id=${worker.conversation_id}\n\ndone</result>\n` +
  `<usage>total_tokens: 0</usage>\n<transcript>/tmp/task_1.log</transcript>\n</task-notification>`

const backgroundGrace = Duration.millis(200)

/**
 * Sends one prompt and replays what Letta sent, as lacp would have received
 * it. FakeLetta answers lacp's own commands, so the captured replies (frames
 * with a `request_id`) stay out.
 */
const replay = (name: string) =>
  Effect.gen(function*() {
    const frames = yield* fixture(name)
    const fake = yield* Fake.make
    const { client, sessionId } = yield* setupV2(fake, { backgroundGrace })
    yield* client.request("session/prompt", { sessionId, prompt: text("hello") })
    const conversation = yield* fake.conversation
    const finished = new Array<any>()
    let reportDue = false
    for (const captured of frames) {
      if (captured.direction !== "received" || captured.frame.request_id !== undefined) continue
      const frame = captured.frame
      if (frame.type === "update_subagent_state") {
        for (const s of frame.subagents as ReadonlyArray<any>) {
          const ended = s.status === "completed" || s.status === "error"
          if (ended && !Arr.some(finished, (known) => known.subagent_id === s.subagent_id)) finished.push(s)
        }
      }
      if (isReportQueued(captured)) reportDue = true
      if (reportDue && frame.type === "stream_delta" && frame.delta.message_type === "user_message") {
        reportDue = false
        const worker = finished.shift()
        yield* fake.emit(Fake.captured(conversation, {
          ...frame,
          delta: { ...frame.delta, content: [{ type: "text", text: notification(worker) }] }
        }))
        continue
      }
      yield* fake.emit(Fake.captured(conversation, frame))
    }
    return { client, frames }
  })

const kinds = (updates: ReadonlyArray<any>) => Arr.dedupe(Arr.map(updates, (u): string => u.sessionUpdate))

describe("what lacp sends for captured subagent frames today", () => {
  it.live("one worker: the turn stays open for the report and nothing names a child session", () =>
    Effect.gen(function*() {
      const { client } = yield* replay("worker-reports-back")
      const ended = yield* client.update(idle)
      assert.strictEqual(ended.stopReason, "end_turn")
      yield* Effect.sleep("300 millis")
      const updates = yield* client.updates
      assert.strictEqual(Arr.filter(updates, idle).length, 1)
      // The parent's reply to the launch, and its reply to the report. The worker's own message is not shown.
      assert.strictEqual(Arr.filter(updates, (u) => u.sessionUpdate === "agent_message_chunk").length, 2)
      assert.notInclude(kinds(updates), "subagent_update")
      assert.notInclude(kinds(updates), "session_message")
      // The worker's launch is the parent's tool call, and it ends when the worker starts.
      const calls = Arr.filter(
        updates,
        (u) => u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update"
      )
      assert.deepStrictEqual(Arr.dedupe(Arr.map(calls, (u): string => u.toolCallId)), ["call_1_Agent"])
      // No idle state lists background work (R6): the turn is `running` until the report is in.
      assert.isFalse(Arr.some(updates, (u) => u.sessionUpdate === "state_update" && u.background !== undefined))
    }))

  it.live("two workers: one turn covers both reports", () =>
    Effect.gen(function*() {
      const { client } = yield* replay("two-workers")
      yield* client.update(idle)
      yield* Effect.sleep("300 millis")
      const updates = yield* client.updates
      assert.strictEqual(Arr.filter(updates, idle).length, 1)
      assert.strictEqual(Arr.filter(updates, (u) => u.sessionUpdate === "agent_message_chunk").length, 3)
      assert.notInclude(kinds(updates), "subagent_update")
      // The second worker's shell command is not shown: only the two launches are tool calls.
      const calls = Arr.filter(
        updates,
        (u) => u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update"
      )
      assert.deepStrictEqual(Arr.sort(Arr.dedupe(Arr.map(calls, (u): string => u.toolCallId)), Order.String), [
        "call_1_Agent",
        "call_2_Agent"
      ])
    }))

  it.live("a failed worker: the turn ends after the report of the failure", () =>
    Effect.gen(function*() {
      const { client } = yield* replay("worker-fails")
      const ended = yield* client.update(idle)
      assert.strictEqual(ended.stopReason, "end_turn")
      const updates = yield* client.updates
      assert.strictEqual(Arr.filter(updates, (u) => u.sessionUpdate === "agent_message_chunk").length, 2)
      assert.notInclude(kinds(updates), "subagent_update")
    }))

  it.live("after subagent_stop no report comes, and the held turn ends on the grace period", () =>
    Effect.gen(function*() {
      const { client } = yield* replay("subagent-stop")
      const ended = yield* client.update(idle).pipe(Effect.timeout("3 seconds"))
      assert.strictEqual(ended.stopReason, "end_turn")
      const updates = yield* client.updates
      assert.strictEqual(Arr.filter(updates, (u) => u.sessionUpdate === "agent_message_chunk").length, 1)
      assert.notInclude(kinds(updates), "subagent_update")
    }))

  it.live("reflection: the turn ends with Letta's turn and nothing of the silent subagent is shown", () =>
    Effect.gen(function*() {
      const { client } = yield* replay("reflection")
      const ended = yield* client.update(idle)
      assert.strictEqual(ended.stopReason, "end_turn")
      yield* Effect.sleep("300 millis")
      const updates = yield* client.updates
      assert.strictEqual(Arr.filter(updates, idle).length, 1)
      assert.strictEqual(Arr.filter(updates, (u) => u.sessionUpdate === "agent_message_chunk").length, 1)
      assert.deepStrictEqual(
        Arr.filter(updates, (u) => u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update"),
        []
      )
      assert.notInclude(kinds(updates), "subagent_update")
    }))
})
