/**
 * How a session handles its Letta runtime's frames, and how its turns end.
 *
 * A session's frame fiber ({@link consume}) decodes the App Server frames
 * addressed to its conversation and routes them by type ({@link route}):
 * stream deltas become events, control requests become permission requests,
 * and `turn_finished` ends the turn (or holds it while background work is
 * outstanding). {@link completeTurn} is the one place a turn ends, whichever
 * fiber ends it.
 *
 * Everything here is a plain function over a {@link Session} and the
 * {@link Deps} the agent core builds once: no service is captured.
 */
import {
  Array as Arr,
  Clock,
  Deferred,
  Duration,
  Effect,
  Equal,
  FiberHandle,
  type LogLevel,
  Match,
  Option,
  pipe,
  Predicate,
  PubSub,
  Schema,
  String as Str
} from "effect"
import type { LacpConfig } from "../Config.ts"
import type {
  CompactionStatus,
  PermissionDecision,
  PermissionRequest,
  QuestionOutcome,
  SessionEvent,
  ToolCallPatch
} from "../domain/Events.ts"
import type { Frame } from "../letta/AppServer.ts"
import * as Commands from "../letta/Commands.ts"
import {
  type ControlRequest,
  type DeviceStatus,
  type ExternalToolCallRequest,
  type ExternalToolResult,
  InputAccepted,
  type LoopStatus,
  type QueueUpdate,
  RUNTIME_FRAME_TYPES,
  RuntimeFrame,
  type StreamDelta,
  type SubagentState,
  topLevelKeys,
  type TurnFinished
} from "../letta/Protocol.ts"
import * as Questions from "../letta/Questions.ts"
import * as Translator from "../letta/Translator.ts"
import type { AcpClient } from "./Client.ts"
import * as Operations from "./Operations.ts"
import type { Attachment, Session } from "./Session.ts"
import { configOptions, decodePermissionMode, shownMode } from "./Settings.ts"
import type { TurnResult } from "./Turn.ts"
import * as Turn from "./Turn.ts"
import * as TurnTrace from "./TurnTrace.ts"

/** What the handlers need from the agent core's services. */
export interface Deps {
  readonly config: Pick<LacpConfig["Service"], "waitForBackground" | "backgroundGrace">
  readonly client: AcpClient["Service"]
  /** A new random UUID, for the ids lacp makes up (compactions, the messages that answer questions). */
  readonly uuid: Effect.Effect<string>
  /** Whether the client is asked Letta's questions as forms (see `ClientProfile.presentsForms`). */
  readonly asksQuestions: Effect.Effect<boolean>
}

const decodeRuntimeFrame = Schema.decodeUnknownOption(RuntimeFrame)
const decodeDeltaRun = Schema.decodeUnknownOption(Schema.Struct({ run_id: Schema.String }))
const decodeDeltaOtid = Schema.decodeUnknownOption(Schema.Struct({ otid: Schema.String }))

// ---------------------------------------------------------------------------
// Events to the client
// ---------------------------------------------------------------------------

export const emit = (deps: Deps, session: Session, event: SessionEvent) => deps.client.emit(session.id, event)

export const emitAll = (deps: Deps, session: Session, events: ReadonlyArray<SessionEvent>) =>
  Effect.forEach(events, (event) => emit(deps, session, event), { discard: true })

export const setForeground = (deps: Deps, session: Session, state: "running" | "requires_action") =>
  Effect.suspend(() => {
    if (Option.isSome(session.finishing) || session.foreground === state) return Effect.void
    session.foreground = state
    return emit(deps, session, { _tag: "State", state })
  })

// ---------------------------------------------------------------------------
// Compactions
// ---------------------------------------------------------------------------

/** How a compaction ended. */
export interface CompactionEnd {
  readonly status: Exclude<CompactionStatus, "in_progress">
  readonly summary?: string | undefined
  readonly error?: string | undefined
}

/**
 * A compaction's id. Letta gives a compaction no id of its own (the ids of
 * its event and summary deltas are not stored), so lacp makes one up: random,
 * so that no session, lacp process or resumed conversation uses it twice.
 * Clients keep compactions per thread, across lacp's restarts.
 */
const newCompactionId = (deps: Deps) => Effect.map(deps.uuid, (uuid) => `compaction-${uuid}`)

const compactionEnded = (compactionId: string, end: CompactionEnd): SessionEvent => ({
  _tag: "Compaction",
  compactionId,
  status: end.status,
  summary: end.summary === undefined ? undefined : [{ type: "text", text: end.summary }],
  error: end.error
})

/**
 * Tells the client a compaction is in progress, unless it was told of one
 * that has not ended: Letta compacts one thing at a time, so that is the same
 * compaction. The caller is inside a turn.
 */
export const openCompaction = Effect.fnUntraced(function*(deps: Deps, session: Session) {
  const compactionId = yield* newCompactionId(deps)
  // Nothing runs between this check and the claim: the id is made first.
  if (Option.isSome(session.compaction)) return
  session.compaction = Option.some(compactionId)
  yield* beginWait(session, "compaction")
  yield* emit(deps, session, { _tag: "Compaction", compactionId, status: "in_progress" })
})

/**
 * A finished compaction replaced the messages that told the agent the
 * session's additional directories with a summary, which may not name them:
 * the next prompt tells it again (see `Workspace.notice`).
 */
const forgetToldRoots = (session: Session) => {
  session.toldRoots = Option.none()
}

/** Reports how the compaction in progress ended. With none in progress there is nothing to report. */
export const closeCompaction = (deps: Deps, session: Session, end: CompactionEnd) =>
  Effect.suspend(() => {
    const open = session.compaction
    if (Option.isNone(open)) return Effect.void
    session.compaction = Option.none()
    if (end.status === "completed") forgetToldRoots(session)
    return endWait(session, "compaction").pipe(Effect.andThen(emit(deps, session, compactionEnded(open.value, end))))
  })

/**
 * Reports a compaction Letta finished: the one in progress, or, when Letta
 * announced none, a compaction that is reported once, as completed.
 */
const completeCompaction = Effect.fnUntraced(function*(deps: Deps, session: Session, summary: Option.Option<string>) {
  const fresh = yield* newCompactionId(deps)
  const compactionId = Option.getOrElse(session.compaction, () => fresh)
  session.compaction = Option.none()
  forgetToldRoots(session)
  yield* endWait(session, "compaction")
  yield* emit(
    deps,
    session,
    compactionEnded(compactionId, { status: "completed", summary: Option.getOrUndefined(summary) })
  )
})

/** The end of a compaction whose turn ended first: Letta never said how it went. */
const unfinishedCompaction = (stopReason: TurnResult["stopReason"]): CompactionEnd =>
  stopReason === "cancelled"
    ? { status: "cancelled" }
    : { status: "failed", error: "The turn ended before Letta Code reported the result of the compaction." }

/**
 * Reports a step of a compaction (see `Translator.CompactionStep`), if the
 * session is in a turn.
 *
 * A live compaction is only ever reported between a turn's `running` and its
 * `idle`. Outside a turn the step is dropped: nothing here starts a turn, and
 * a client may take an update that arrives while it is idle for new work
 * (T3 Code starts a run of its own for it). That covers a compaction another
 * controller ran, the late frames of a turn that already ended, and Letta's
 * own background work before it has produced any output.
 *
 * The compactions a history replay reports do not come through here: they are
 * stored rows, sent as history by `replay` in `Agent.ts`, under ids of their
 * own, and they leave `session.compaction` alone.
 */
const onCompaction = Effect.fnUntraced(function*(deps: Deps, session: Session, step: Translator.CompactionStep) {
  const ofCommand = step._tag === "CommandStarted" || step._tag === "CommandEnded"
  // A `/compact` lacp runs itself is reported from its call and its answer (`runCommand` in Agent.ts).
  if (ofCommand && session.localCommand) return
  if (session.foreground === "idle") {
    if (Option.isNone(session.turn)) {
      yield* Effect.logDebug(`Dropped a Letta compaction report (${step._tag}): no turn is running`).pipe(
        Effect.annotateLogs({ session: session.id })
      )
      return
    }
    // The turn of a prompt Letta has not acknowledged yet: like its other output, this follows `running`.
    yield* setForeground(deps, session, "running")
  }
  switch (step._tag) {
    case "Started":
    case "CommandStarted": {
      yield* openCompaction(deps, session)
      break
    }
    case "Summarized": {
      yield* completeCompaction(deps, session, step.summary)
      break
    }
    case "CommandEnded": {
      yield* closeCompaction(
        deps,
        session,
        step.success ? { status: "completed" } : { status: "failed", error: Option.getOrUndefined(step.output) }
      )
    }
  }
})

// ---------------------------------------------------------------------------
// Turns
// ---------------------------------------------------------------------------

/** The diagnostics of the session's turn, if it is in one. */
const traceOf = (session: Session) => Option.map(session.turn, (turn) => turn.trace)

/** Begins a wait of the session's turn (see `TurnTrace.WaitKind`). Outside a turn there is nothing to time. */
const beginWait = (session: Session, kind: TurnTrace.WaitKind, id = "", label: Option.Option<string> = Option.none()) =>
  Effect.suspend(() =>
    Option.match(traceOf(session), {
      onNone: () => Effect.void,
      onSome: (trace) => TurnTrace.openWait(trace, kind, id, label)
    })
  )

/** Ends a wait of the session's turn and returns it, if it was open. */
const endWait = (session: Session, kind: TurnTrace.WaitKind, id = "") =>
  Effect.suspend(() =>
    Option.match(traceOf(session), {
      onNone: () => Effect.succeedNone,
      onSome: (trace) => TurnTrace.closeWait(trace, kind, id)
    })
  )

/**
 * Logs a step of the session's turn, with the time since its prompt arrived
 * and whatever `more` the step has to say. The log never holds prompts or
 * tool input.
 */
export const logTurn = (
  session: Session,
  message: string,
  level: LogLevel.Severity = "Debug",
  more: Readonly<Record<string, string>> = {}
) =>
  Effect.gen(function*() {
    const now = yield* Clock.currentTimeMillis
    const turn = Option.getOrUndefined(session.turn)
    yield* Effect.logWithLevel(level)(message).pipe(Effect.annotateLogs({
      session: session.id,
      ...(turn === undefined
        ? {}
        : { turn: turn.clientMessageId, elapsed: Duration.format(Duration.millis(now - turn.began)) }),
      ...more
    }))
  })

/** Logs the turn's first output, once Letta runs it (until then, output is earlier work's). */
const noteOutput = (session: Session) =>
  Effect.suspend(() => {
    const turn = Option.getOrUndefined(session.turn)
    if (turn === undefined || turn.streamed || !Turn.started(turn)) return Effect.void
    turn.streamed = true
    return TurnTrace.step(turn.trace, "first_output").pipe(
      Effect.andThen(logTurn(session, "First output from Letta"))
    )
  })

/** Records that Letta runs the turn, once it does: the prompt no longer waits in Letta's queue. */
export const noteStarted = (turn: Turn.Turn) =>
  Effect.suspend(() =>
    Turn.started(turn)
      ? TurnTrace.closeWait(turn.trace, "letta_queue").pipe(
        Effect.andThen(TurnTrace.step(turn.trace, "started"))
      )
      : Effect.void
  )

/** Letta started the turn (see Turn.start). */
const startTurn = (session: Session, turn: Turn.Turn) =>
  Effect.suspend(() => {
    const queued = turn.phase._tag === "Queued"
    Turn.start(turn)
    return noteStarted(turn).pipe(
      Effect.andThen(queued ? logTurn(session, "Letta started the queued prompt") : Effect.void)
    )
  })

/**
 * Ends the session's turn: closes its diagnostics, its tool calls and its
 * compaction, reports idle, resolves its handle. `by` says what ended it
 * (see `TurnTrace.EndedBy`).
 *
 * The end is logged at info with the turn's summary as annotations: how long
 * it took, when Letta acknowledged it and first answered, and what it waited
 * for (`TurnTrace.annotations`).
 */
export const completeTurn = (
  deps: Deps,
  session: Session,
  result: TurnResult,
  by: TurnTrace.EndedBy,
  expected = session.turn
) => Effect.uninterruptibleMask((restore) => Effect.suspend(() => {
  // Claim synchronously, before tracing or waiting for replay. A late cancel
  // callback can still hold the previous turn after its successor has begun.
  if (session.turn !== expected || Option.isSome(session.finishing)) return Effect.void
  const finished = Deferred.makeUnsafe<void>()
  session.finishing = Option.some(finished)
  return restore(reportEnd(deps, session, result, by)).pipe(
    Effect.ensuring(
      cleanUpTurn(session).pipe(
        Effect.ensuring(Effect.sync(() => {
          session.foreground = "idle"
          session.localCommand = false
          session.turn = Option.none()
          session.finishing = Option.none()
          if (Option.isSome(expected)) {
            session.ownMessages.delete(expected.value.clientMessageId)
            Deferred.doneUnsafe(expected.value.done, Effect.succeed(result))
          }
          Deferred.doneUnsafe(finished, Effect.void)
        }))
      )
    )
  )
}))

const reportEnd = Effect.fnUntraced(function*(
  deps: Deps,
  session: Session,
  result: TurnResult,
  by: TurnTrace.EndedBy
) {
  const ended = `${result.stopReason}${
    Option.match(result.error, { onNone: () => "", onSome: (error) => ` (${error.message})` })
  }`
  if (Option.isSome(session.turn)) {
    const turn = session.turn.value
    const summary = yield* TurnTrace.end(turn.trace, { outcome: result.stopReason, endedBy: by, runs: turn.runs })
    yield* logTurn(
      session,
      `The turn ended: ${ended}`,
      "Info",
      Option.match(summary, { onNone: () => ({}), onSome: TurnTrace.annotations })
    )
  } else {
    yield* logTurn(session, `A turn Letta ran on its own ended: ${ended}`)
  }
  yield* emitAll(
    deps,
    session,
    session.translator.finishTurn(
      result.stopReason === "cancelled" ? "cancelled" : result.stopReason === "error" ? "error" : "end_turn"
    )
  )
  // What was reported as in progress gets its final status before the turn's idle.
  yield* closeCompaction(deps, session, unfinishedCompaction(result.stopReason))
  session.foreground = "idle"
  yield* emit(deps, session, {
    _tag: "State",
    state: "idle",
    stopReason: result.stopReason,
    error: Option.getOrUndefined(result.error)
  })
})

const cleanUpTurn = Effect.fnUntraced(function*(session: Session) {
  // Letta is told nothing about the approvals the turn leaves unanswered: its turn is over.
  yield* Operations.clear(session.permissions)
  session.approvals = 0
  // Nor about its questions: the client's forms are withdrawn, and Letta waits for no answer.
  yield* withdrawQuestions(session)
  // No answer from this turn needs echo suppression after the turn ends.
  session.ownMessages.clear()
  session.answers.clear()
  session.answeredQuestions.clear()
  session.heldWork = Option.none()
})

/**
 * Whether the session waits for the user to answer Letta's questions, or for
 * Letta to start the turn of an answer lacp sent. Either way more of this
 * work is to come, although Letta may have ended its turn.
 */
const awaitsAnswers = (session: Session) => session.openQuestions > 0 || session.answers.size > 0

/**
 * Withdraws the questions the client has open: each pending
 * `elicitation/create` is cancelled, and Letta is told nothing (see
 * {@link onQuestion}). Returns once they have ended.
 */
export const withdrawQuestions = (session: Session): Effect.Effect<void> =>
  Operations.clear(session.questions).pipe(Effect.andThen(Effect.sync(() => {
    session.openQuestions = 0
  })))

/** Whether a turn has background work outstanding that will report back into the conversation. */
const awaitsBackground = (deps: Deps, session: Session, turn: Turn.Turn) =>
  deps.config.waitForBackground &&
  (session.queuedNotifications > 0 ||
    Arr.some(Array.from(session.backgroundSubagents), (id) => !turn.preexisting.has(id)))

/** Whether `turn` still only waits for background work that is done. */
const settled = (deps: Deps, session: Session, turn: Turn.Turn) =>
  Option.exists(session.turn, (current) => current === turn) && Turn.waitingForBackground(turn) &&
  !awaitsBackground(deps, session, turn) && !awaitsAnswers(session)

/**
 * Ends a held turn once its background work is done. The report starts a
 * follow-up turn, whose end ends the held turn; if none starts within the
 * grace period (counted from the last sign that the work is done), the
 * held result stands.
 */
const releaseWhenSettled = (deps: Deps, session: Session) =>
  Effect.suspend(() => {
    const turn = Option.getOrUndefined(session.turn)
    if (turn === undefined || !settled(deps, session, turn)) return Effect.void
    return Effect.sleep(deps.config.backgroundGrace).pipe(
      Effect.andThen(Effect.suspend(() =>
        settled(deps, session, turn) && turn.phase._tag === "Held"
          ? logTurn(
            session,
            `The background work is done and no follow-up turn started within ${
              Duration.format(deps.config.backgroundGrace)
            }`
          ).pipe(Effect.andThen(completeTurn(deps, session, turn.phase.result, "background_grace")))
          : Effect.void
      )),
      FiberHandle.run(session.grace),
      Effect.asVoid
    )
  })

// ---------------------------------------------------------------------------
// Frame handlers
// ---------------------------------------------------------------------------

export const onTurnFinished = Effect.fnUntraced(function*(deps: Deps, session: Session, frame: TurnFinished) {
  // The late end of a turn lacp ended itself must not end the next one.
  if (frame.run_id != null && session.abandonedRuns.has(frame.run_id)) return
  const turn = session.turn
  if (Option.isSome(session.finishing)) return
  // Nothing is running, so this is the late end of a turn lacp ended before seeing any of its runs.
  if (Option.isNone(turn) && session.foreground === "idle") return
  if (Option.isSome(turn) && !Turn.takeFinish(turn.value, frame)) return
  const stopReason = Translator.stopReasonOf(frame.stop_reason)
  const message = frame.error ?? Option.getOrUndefined(Option.flatMap(turn, (t) => t.error))
  if (frame.usage !== undefined && frame.usage !== null && Option.isSome(session.settings.contextWindow)) {
    const used = frame.usage.context_tokens ?? frame.usage.prompt_tokens
    if (used !== undefined && used !== null) {
      yield* emit(deps, session, { _tag: "Usage", used, size: session.settings.contextWindow.value })
    }
  }
  const result: TurnResult = {
    stopReason,
    error: stopReason === "error"
      ? Option.some({ code: -32603, message: message ?? `Letta Code stopped: ${frame.stop_reason}` })
      : Option.none()
  }
  // Letta's questions do not wait: its turn ends with them open. For the client the work goes on
  // until they are settled and the turn Letta runs for the answer has ended. A turn that failed
  // ends now, and its questions are withdrawn with it.
  const questions = stopReason !== "cancelled" && stopReason !== "error" && awaitsAnswers(session)
  // A cancelled turn ends now, whatever is still running in the background.
  const background = stopReason !== "cancelled" && Option.isSome(turn) && awaitsBackground(deps, session, turn.value)
  if (questions || background) {
    if (Option.isSome(turn) && turn.value.phase._tag !== "Held") {
      yield* logTurn(
        session,
        questions
          ? "Keeping the turn open until Letta's questions are answered"
          : "Keeping the turn open until its background work reports back",
        "Info"
      )
    }
    // Letta's own turn is over, so a compaction it left unreported will not be reported any more.
    yield* closeCompaction(deps, session, unfinishedCompaction(stopReason))
    if (Option.isSome(turn)) {
      Turn.hold(turn.value, result)
      // The time until the work reports back (its follow-up turn starts) or the turn ends.
      if (background) yield* TurnTrace.openWait(turn.value.trace, "background")
    } else session.heldWork = Option.some(result)
    // Nothing of this work can go on before the user answers.
    if (session.openQuestions > 0) yield* setForeground(deps, session, "requires_action")
    return
  }
  yield* completeTurn(deps, session, result, "letta", turn)
})

/**
 * Ends work that was only kept open for Letta's questions, once none is open
 * and no answer is on its way: nothing will follow it. Its held result stands.
 */
const releaseUnblocked = (deps: Deps, session: Session) =>
  Effect.suspend(() => {
    if (awaitsAnswers(session)) return Effect.void
    const turn = Option.getOrUndefined(session.turn)
    if (turn === undefined) {
      return Option.match(session.heldWork, {
        onNone: () => Effect.void,
        onSome: (result) => completeTurn(deps, session, result, "questions_settled")
      })
    }
    return Turn.waitingForBackground(turn) && !awaitsBackground(deps, session, turn)
      ? completeTurn(deps, session, turn.phase.result, "questions_settled")
      : Effect.void
  })

/** Whether the session shows `requires_action` because Letta's work ended with questions open. */
const blockedOnQuestions = (session: Session) =>
  session.openQuestions > 0 &&
  (Option.isSome(session.heldWork) || Option.exists(session.turn, Turn.waitingForBackground))

/** Only an unambiguous choice on this very request can grant permission. */
const decide = (request: PermissionRequest, decision: PermissionDecision) => {
  const cancelled = { behavior: "deny" as const, message: "The user cancelled the request." }
  if (decision._tag === "Cancelled") return cancelled
  const matches = Arr.filter(request.options, (option) => option.optionId === decision.optionId)
  const [choice] = matches
  if (matches.length !== 1 || choice === undefined) return cancelled
  return Match.value(choice.kind).pipe(
    Match.when("allow_once", () => ({ behavior: "allow" as const })),
    Match.when("allow_always", () => {
      const prefix = Translator.PERMISSION_ALWAYS_PREFIX
      if (!Str.startsWith(choice.optionId, prefix) || choice.optionId.length === prefix.length) return cancelled
      return {
        behavior: "allow" as const,
        selected_permission_suggestion_ids: [Str.slice(choice.optionId, prefix.length)]
      }
    }),
    Match.whenOr("reject_once", "reject_always", () => ({
      behavior: "deny" as const,
      message: "The user rejected this tool call."
    })),
    Match.exhaustive
  )
}

/**
 * Asks the client to approve a tool call and gives Letta its answer.
 *
 * The request is an operation of the session under Letta's `request_id`:
 *
 * - interrupted by id ({@link interruptApproval}), Letta is told the tool
 *   call is denied, with a message saying the request was cancelled, so its
 *   tool call does not wait for an answer that will not come;
 * - replaced (Letta sent the `request_id` again, as it does for an approval
 *   it recovers after a restart), the new request answers;
 * - cleared at the end of the turn, or stopped by the session closing, Letta
 *   is told nothing: the turn is over, or the approval stays pending in Letta
 *   for whoever opens the conversation next.
 *
 * In each case the client's pending `session/request_permission` is
 * cancelled (the peer sends `$/cancel_request` for it).
 */
const onControlRequest = Effect.fnUntraced(
  function*(deps: Deps, session: Session, attachment: Attachment, frame: ControlRequest) {
    const { events, request } = session.translator.permission(frame.request)
    const tool = frame.request.tool_name
    const answer = (decision: ReturnType<typeof decide>) =>
      attachment.connection.send({
        type: "input",
        runtime: attachment.runtime,
        payload: { kind: "approval_response", request_id: frame.request_id, decision }
      }).pipe(
        Effect.catch((error) => Effect.logWarning(`Could not answer a Letta approval: ${error.message}`)),
        Effect.andThen(
          Effect.suspend(() =>
            Option.isSome(session.turn) && session.approvals === 0 && !blockedOnQuestions(session)
              ? setForeground(deps, session, "running")
              : Effect.void
          )
        )
      )
    yield* emitAll(deps, session, events)
    session.approvals += 1
    yield* setForeground(deps, session, "requires_action")
    yield* logTurn(session, `Waiting for the client to approve ${tool}`)
    yield* Operations.run(
      session.permissions,
      frame.request_id,
      deps.client.requestPermission(session.id, request).pipe(
        Effect.ensuring(Effect.sync(() => {
          session.approvals = Math.max(0, session.approvals - 1)
        })),
        TurnTrace.waiting(traceOf(session), "approval", frame.request_id)
      ),
      {
        onDone: (decision) => {
          const decided = decide(request, decision)
          return logTurn(session, `The client answered the approval for ${tool}: ${decided.behavior}`).pipe(
            Effect.andThen(answer(decided))
          )
        },
        onStopped: (why) =>
          why === "interrupted"
            ? logTurn(session, `The approval for ${tool} was interrupted`).pipe(
              Effect.andThen(answer({ behavior: "deny", message: "The approval request was cancelled." }))
            )
            : Effect.void
      }
    )
  }
)

/**
 * Interrupts one approval request, by Letta's `request_id`, and returns once
 * Letta has its answer (a denial) and the client's permission request is
 * cancelled. An unknown or already answered id is a no-op.
 */
export const interruptApproval = (session: Session, requestId: string): Effect.Effect<void> =>
  Operations.interrupt(session.permissions, requestId)

/**
 * Gives Letta the answer to a set of questions: a user message that holds the
 * notification, sent like a prompt. Letta runs a turn for it (after its
 * current one, if it is still in it), and that turn is the rest of this work:
 * its output follows, and its end is the end the client is told.
 *
 * `answers` is none for questions the user did not answer ("dismissed").
 * If Letta does not take the message, the work has nothing left to wait for.
 */
const answerQuestions = Effect.fnUntraced(
  function*(deps: Deps, session: Session, receipt: Questions.Receipt, answers: Option.Option<Record<string, string>>) {
    // A replacement may have waited for the previous operation's uninterruptible answer.
    if (session.answeredQuestions.has(receipt.toolCallId)) {
      session.openQuestions = Math.max(0, session.openQuestions - 1)
      return
    }
    session.answeredQuestions.add(receipt.toolCallId)
    const said = Option.isSome(answers) ? "answered" : "dismissed"
    const clientMessageId = yield* deps.uuid
    // Move directly from an open form to an answer in flight. An end
    // frame must never see both counts at zero during this handoff.
    session.openQuestions = Math.max(0, session.openQuestions - 1)
    session.answers.add(clientMessageId)
    const sent = yield* Effect.gen(function*() {
      const attachment = yield* Effect.fromOption(session.attachment)
      const content = yield* Questions.notification(receipt, answers)
      // Letta echoes the message with this id: it is lacp's own, and no prompt of another controller.
      session.ownMessages.add(clientMessageId)
      const accepted = yield* attachment.connection.call(
        (request_id) => ({
          type: "input",
          request_id,
          runtime: attachment.runtime,
          payload: {
            kind: "create_message",
            messages: [{ role: "user", content, client_message_id: clientMessageId }],
            ...Questions.toolSelection(true)
          }
        }),
        InputAccepted,
        { timeout: "60 seconds" }
      )
      // A message Letta turned down, or says it already has, starts no turn.
      return accepted.accepted && !Predicate.isBoolean(accepted.duplicate_owner_live)
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(`Could not tell Letta that its questions were ${said}`, error).pipe(Effect.as(false))
      )
    )
    if (!sent) {
      session.answers.delete(clientMessageId)
      session.ownMessages.delete(clientMessageId)
      // On a fiber of its own: ending the work stops this session's question fibers, this one included.
      yield* releaseUnblocked(deps, session).pipe(Effect.forkIn(session.scope))
      return
    }
    yield* logTurn(session, `Told Letta that its questions were ${said}`)
    // Letta is working again. With the session idle, the answer's turn opens `running` itself.
    if (session.foreground === "requires_action" && session.approvals === 0) {
      yield* setForeground(deps, session, "running")
    }
  }
)

const answersIn = (receipt: Questions.Receipt, outcome: QuestionOutcome) =>
  outcome._tag === "Answered" ? Questions.answersOf(receipt, outcome.answers) : Option.none()

/**
 * Asks the client the questions Letta's model posted, as one form, and gives
 * Letta the answer.
 *
 * Letta's question tool does not wait: it returned when it posted the
 * questions (the receipt), and nothing in Letta is pending. The questions
 * are an operation of the session under the id of the tool call:
 *
 * - answered, declined or cancelled by the client, Letta gets one message:
 *   the answers, or that the user dismissed the questions. A form the client
 *   accepts without an answer to any question is a dismissal too;
 * - interrupted by id ({@link interruptQuestion}), Letta is told they were
 *   dismissed, as for a client that cancelled;
 * - replaced (the same tool call posted again), the new questions answer;
 * - withdrawn with the turn (its end, `session/cancel`), or stopped by the
 *   session closing, Letta is told nothing. A dismissal is a message, and
 *   Letta would run a turn for it: new work, right after the user stopped the
 *   work. Letta's model was told that the user may never respond.
 *
 * In each case that ends before the client answered, its pending
 * `elicitation/create` is cancelled (the peer sends `$/cancel_request`).
 *
 * Only a client that presents forms is asked. For any other, lacp does not
 * offer the tool (see `Questions.toolSelection`), and questions that arrive
 * all the same (another controller's prompt) stay the tool call they are.
 * A question that asks for a secret is never put in a form: Letta is told it
 * was dismissed.
 */
const onQuestion = Effect.fnUntraced(function*(deps: Deps, session: Session, receipt: Questions.Receipt) {
  if (!(yield* deps.asksQuestions)) {
    yield* logTurn(session, "Letta posted questions; this client is not asked them")
    return
  }
  if (session.answeredQuestions.has(receipt.toolCallId)) return
  session.openQuestions += 1
  // Even a local dismissal replaces the form for this id. Wait for that operation
  // to stop before deciding whether this receipt still needs an answer.
  const ask = Effect.gen(function*(): Effect.fn.Return<QuestionOutcome> {
    if (session.answeredQuestions.has(receipt.toolCallId)) return { _tag: "Declined" }
    if (Questions.ambiguous(receipt)) {
      yield* emit(deps, session, {
        _tag: "Notice",
        severity: "warning",
        title: "Questions dismissed",
        description: "Two questions had identical text. Letta could not tell their answers apart."
      })
      return { _tag: "Declined" }
    }
    if (Questions.asksForSecret(receipt)) {
      yield* logTurn(session, "Letta posted a question that asks for a secret; it is not put in a form", "Info")
      return { _tag: "Declined" }
    }
    yield* logTurn(session, "Waiting for the client to answer Letta's questions")
    return yield* deps.client.askQuestions(session.id, Questions.request(receipt)).pipe(
      TurnTrace.waiting(traceOf(session), "question", receipt.toolCallId),
      Effect.tap((outcome) => logTurn(session, `The client settled Letta's questions: ${outcome._tag}`))
    )
  })
  yield* Operations.run(
    session.questions,
    receipt.toolCallId,
    ask,
    {
      onDone: (outcome) => answerQuestions(deps, session, receipt, answersIn(receipt, outcome)),
      onStopped: (why) =>
        why === "interrupted"
          ? logTurn(session, "Letta's questions were interrupted").pipe(
            Effect.andThen(answerQuestions(deps, session, receipt, Option.none()))
          )
          : Effect.sync(() => {
            session.openQuestions = Math.max(0, session.openQuestions - 1)
          })
    }
  )
})

/**
 * Interrupts one set of questions, by the id of the tool call that posted
 * them, and returns once the client's form is cancelled and Letta was told
 * the questions were dismissed. An unknown or already settled id is a no-op.
 */
export const interruptQuestion = (session: Session, toolCallId: string): Effect.Effect<void> =>
  Operations.interrupt(session.questions, toolCallId)

const FRAME = { label: "frame", field: "type" }
const DELTA = { label: "delta", field: "message_type" }
/** A stored message, as a history replay reads it. */
export const HISTORY_ROW = { label: "history row", field: "message_type" }

/**
 * Logs a dropped Letta frame, delta or history row at debug, once per type per
 * session. The line names the type and its top-level keys and never a value:
 * prompts and tool input stay out of the log. A type lacp does not know is
 * told apart from a known type whose payload did not decode.
 */
export const noteUnrecognized = (
  session: Session,
  what: typeof FRAME,
  dropped: { readonly type: Option.Option<string>; readonly known: boolean; readonly keys: ReadonlyArray<string> }
) =>
  Effect.suspend(() => {
    const seen = `${what.label}:${dropped.known ? "undecoded" : "unknown"}:${Option.getOrElse(dropped.type, () => "")}`
    if (session.unrecognized.has(seen)) return Effect.void
    session.unrecognized.add(seen)
    const keys = `(keys: ${Arr.join(dropped.keys, ", ")})`
    return Effect.logDebug(
      Option.match(dropped.type, {
        onNone: () => `Dropped a Letta ${what.label} without a ${what.field} ${keys}`,
        onSome: (type) =>
          dropped.known
            ? `Dropped a Letta ${what.label} of the known ${what.field} "${type}" that did not decode ${keys}`
            : `Dropped a Letta ${what.label} of the unrecognized ${what.field} "${type}" ${keys}`
      })
    ).pipe(Effect.annotateLogs({ session: session.id }))
  })

/**
 * Logs a command result that is not shown: it arrived while the session was
 * idle. A command is not a turn. Letta ends it with this delta and sends no
 * `turn_finished`, so a `running` sent for it would never get its `idle`,
 * and the text alone would read as new work of the agent. That is a command
 * another controller ran, or the late end of one whose turn lacp already
 * ended. Output of a run of Letta's own is different: the run's
 * `turn_finished` closes what it opens.
 */
const droppedCommandResult = (session: Session, command: string) =>
  Effect.logDebug(`Dropped the result of Letta's /${command} command: the session is idle`).pipe(
    Effect.annotateLogs({ session: session.id })
  )

/**
 * Times a tool call of the session's turn, from the moment it runs to its
 * final status, and logs its end with the tool's name. Never its input or output.
 */
const noteTool = Effect.fnUntraced(function*(session: Session, patch: ToolCallPatch) {
  if (patch.status === "in_progress") {
    yield* beginWait(session, "tool", patch.toolCallId, Option.fromUndefinedOr(patch.name))
    return
  }
  if (patch.status !== "completed" && patch.status !== "failed" && patch.status !== "cancelled") return
  const ended = yield* endWait(session, "tool", patch.toolCallId)
  if (Option.isNone(ended)) return
  yield* logTurn(
    session,
    `The tool call ${Option.getOrElse(ended.value.label, () => "(unnamed)")} ended: ${patch.status} after ${
      Duration.format(Duration.millis(ended.value.millis))
    }`
  )
})

const onDelta = Effect.fnUntraced(function*(deps: Deps, session: Session, frame: StreamDelta) {
  // Subagent streams are summarised by their parent tool call.
  if (frame.subagent_id !== undefined && frame.subagent_id !== null) return
  const run = Option.map(decodeDeltaRun(frame.delta), (d) => d.run_id)
  // Output of a turn lacp already ended (a cancel Letta never confirmed) is dropped.
  if (Option.isSome(run) && session.abandonedRuns.has(run.value)) return
  if (Option.isSome(run) && Option.isSome(session.turn)) session.turn.value.runs.add(run.value)
  // Letta started the turn of an answer lacp sent: its echo is the first of it.
  const otid = decodeDeltaOtid(frame.delta)
  if (Option.isSome(otid)) session.answers.delete(otid.value.otid)
  if (Option.isSome(session.turn) && Turn.beginFollowUp(session.turn.value)) {
    yield* endWait(session, "background")
    yield* logTurn(session, "The background work reported back; following Letta's follow-up turn")
  }
  for (const item of session.translator.delta(frame.delta)) {
    switch (item._tag) {
      case "Unrecognized": {
        yield* noteUnrecognized(session, DELTA, { type: item.messageType, known: item.known, keys: item.keys })
        continue
      }
      case "Compaction": {
        yield* onCompaction(deps, session, item.step)
        continue
      }
      case "Question": {
        yield* onQuestion(deps, session, item.receipt)
        continue
      }
      case "SubagentsReported": {
        // The report is the reliable end of a subagent: once the turn that started it
        // has ended, Letta Code may never send the subagent's final state.
        const outstanding = new Set(session.backgroundSubagents)
        for (const id of item.subagentIds) outstanding.delete(id)
        session.backgroundSubagents = outstanding
        continue
      }
      case "UserEcho": {
        const own = Option.isSome(item.otid) && session.ownMessages.has(item.otid.value)
        if (own) {
          if (
            Option.isSome(session.turn) &&
            session.turn.value.clientMessageId === Option.getOrUndefined(item.otid)
          ) {
            yield* startTurn(session, session.turn.value)
          }
          continue
        }
        yield* setForeground(deps, session, "running")
        // A prompt Letta runs again by itself after a restart: the replay sent it, and its turn is still shown.
        if (Option.isSome(item.otid) && session.replayedPrompts.has(item.otid.value)) continue
        yield* Effect.forEach(item.events, (event) => emit(deps, session, event), { discard: true })
        continue
      }
      case "LoopError": {
        const turn = session.turn
        if (!item.terminal || Option.isNone(turn)) {
          yield* emit(deps, session, { _tag: "Notice", severity: "warning", title: item.message })
          continue
        }
        turn.value.error = Option.some(item.message)
        if (!Turn.started(turn.value) && Arr.contains(item.clientMessageIds, turn.value.clientMessageId)) {
          yield* completeTurn(deps, session, {
            stopReason: "error",
            error: Option.some({ code: -32603, message: item.message })
          }, "letta_error")
        }
        continue
      }
      case "Event": {
        const command = Translator.commandOfResult(item.event)
        if (Option.isSome(command)) {
          // The result of a command lacp runs itself is the answer to its call (`runCommand` in Agent.ts).
          if (session.localCommand) continue
          if (session.foreground === "idle") {
            yield* droppedCommandResult(session, command.value)
            continue
          }
        }
        if (item.event._tag !== "Usage" && item.event._tag !== "Notice") {
          yield* setForeground(deps, session, "running")
          yield* noteOutput(session)
        }
        if (item.event._tag === "ToolCall") yield* noteTool(session, item.event.patch)
        yield* emit(deps, session, item.event)
      }
    }
  }
})

/**
 * Runs a bridged MCP tool for Letta and returns its result.
 *
 * The call is an operation of the session under Letta's `request_id`, and
 * Letta gets exactly one result for it. A call that is interrupted by id
 * ({@link interruptMcpCall}) or by the session closing answers with an error
 * result, so Letta's tool call does not hang; one that is replaced (Letta
 * sent the `request_id` again) leaves the answer to the new call. Either way
 * the MCP server is sent `notifications/cancelled` for its `tools/call`.
 */
const onExternalToolCall = (session: Session, attachment: Attachment, frame: ExternalToolCallRequest) => {
  const respond = (result: ExternalToolResult) =>
    attachment.connection.send({ type: "external_tool_call_response", request_id: frame.request_id, result }).pipe(
      Effect.catch((error) => Effect.logWarning(`Could not return an MCP tool result to Letta: ${error.message}`))
    )
  const stopped = (text: string): ExternalToolResult => ({ content: [{ type: "text", text }], is_error: true })
  return Operations.run(session.mcpCalls, frame.request_id, session.mcp.call(frame.tool_name, frame.input), {
    onDone: respond,
    onStopped: (why) =>
      why === "replaced"
        ? Effect.void
        : respond(stopped(
          why === "closed"
            ? "The session was closed before the tool call finished."
            : "The tool call was interrupted."
        ))
  })
}

/**
 * Interrupts one bridged MCP tool call, by Letta's `request_id`, and returns
 * once Letta has its result (an error). An unknown or already finished id is
 * a no-op.
 */
export const interruptMcpCall = (session: Session, requestId: string): Effect.Effect<void> =>
  Operations.interrupt(session.mcpCalls, requestId)

const onDeviceStatus = Effect.fnUntraced(function*(deps: Deps, session: Session, frame: DeviceStatus) {
  const status = frame.device_status
  const before = shownMode(session.settings)
  const mode = Option.flatMap(Option.fromUndefinedOr(status.current_permission_mode), decodePermissionMode)
  if (Option.isSome(mode)) session.settings.mode = mode
  const commands = Commands.fromDeviceStatus(status)
  const commandsChanged = !Equal.equals(commands, session.commands)
  session.commands = commands
  const firstReport = !(yield* Deferred.isDone(session.deviceStatus))
  yield* Deferred.succeed(session.deviceStatus, undefined)
  // A session's first report goes out with its setup, unless the client already has the setup.
  if (firstReport && !session.announced) return
  if (commandsChanged) yield* emit(deps, session, { _tag: "AvailableCommands", commands })
  // Device status can change only the permission mode. Do not build and
  // compare two complete model catalogs for every status heartbeat.
  if (before !== shownMode(session.settings)) {
    yield* emit(deps, session, { _tag: "ConfigOptions", options: configOptions(session.settings) })
  }
})

const onLoopStatus = (deps: Deps, session: Session, frame: LoopStatus) =>
  Effect.suspend(() =>
    // `requires_action` is driven by approval requests themselves; loop status
    // frames can lag behind an answer and must not re-block the session.
    frame.loop_status.status !== "WAITING_ON_APPROVAL" && frame.loop_status.status !== "WAITING_ON_INPUT" &&
      Option.isSome(session.turn) && session.approvals === 0 && !blockedOnQuestions(session)
      ? setForeground(deps, session, "running")
      : Effect.void
  )

const onSubagentState = (deps: Deps, session: Session, frame: SubagentState) =>
  Effect.suspend(() => {
    session.backgroundSubagents = new Set(pipe(
      frame.subagents,
      Arr.filter((a) =>
        a.is_background === true && a.silent !== true && (a.status === "pending" || a.status === "running")
      ),
      Arr.map((a) => a.subagent_id)
    ))
    return releaseWhenSettled(deps, session)
  })

const onQueueUpdate = Effect.fnUntraced(function*(deps: Deps, session: Session, frame: QueueUpdate) {
  if (frame.queue !== undefined) {
    session.queuedNotifications = Arr.filter(frame.queue, (item) => item.kind === "task_notification").length
    yield* releaseWhenSettled(deps, session)
  }
  // An answer Letta dropped from its queue starts no turn.
  for (const removed of frame.removed ?? []) {
    if (removed.disposition === "cancelled" && session.answers.delete(removed.client_message_id)) {
      session.ownMessages.delete(removed.client_message_id)
      yield* releaseUnblocked(deps, session)
    }
  }
  const turn = session.turn
  if (Option.isNone(turn)) return
  for (const removed of frame.removed ?? []) {
    if (removed.client_message_id !== turn.value.clientMessageId) continue
    if (removed.disposition === "dequeued") yield* startTurn(session, turn.value)
    if (removed.disposition === "cancelled") {
      yield* completeTurn(deps, session, { stopReason: "cancelled", error: Option.none() }, "letta_dropped")
    }
  }
})

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

/** Handles a runtime's frames for a session. */
export const route = (
  deps: Deps,
  session: Session,
  attachment: Attachment
): (frame: RuntimeFrame) => Effect.Effect<void> =>
  Match.type<RuntimeFrame>().pipe(
    Match.discriminatorsExhaustive("type")({
      stream_delta: (frame) => onDelta(deps, session, frame),
      turn_finished: (frame) => onTurnFinished(deps, session, frame),
      control_request: (frame) => onControlRequest(deps, session, attachment, frame),
      update_loop_status: (frame) => onLoopStatus(deps, session, frame),
      update_device_status: (frame) => onDeviceStatus(deps, session, frame),
      external_tool_call_request: (frame) => onExternalToolCall(session, attachment, frame),
      update_subagent_state: (frame) => onSubagentState(deps, session, frame),
      update_queue: (frame) => onQueueUpdate(deps, session, frame)
    })
  )

/** Routes this runtime's frames from the subscription into the session; other frames are ignored. */
export const consume = (
  deps: Deps,
  session: Session,
  attachment: Attachment,
  subscription: PubSub.Subscription<Frame>
) => {
  const handle = route(deps, session, attachment)
  return PubSub.take(subscription).pipe(
    Effect.flatMap((frame) =>
      (frame.header.runtime?.conversation_id ?? frame.header.conversation_id) ===
        attachment.runtime.conversation_id
        ? Option.match(decodeRuntimeFrame(frame.raw), {
          onNone: () =>
            noteUnrecognized(session, FRAME, {
              type: Option.some(frame.header.type),
              known: RUNTIME_FRAME_TYPES.has(frame.header.type),
              keys: topLevelKeys(frame.raw)
            }),
          onSome: handle
        }).pipe(
          Effect.catchCause((cause) => Effect.logError(`Failed to handle a Letta ${frame.header.type} frame`, cause))
        )
        : Effect.void
    ),
    Effect.forever
  )
}

/**
 * Ends the active turn with an error if the connection drops, and so the work
 * Letta started on its own: the `turn_finished` that would end it is lost.
 */
export const watch = (deps: Deps, session: Session, attachment: Attachment) =>
  attachment.connection.closed.pipe(
    Effect.catch((error) =>
      Option.isSome(session.turn) || session.foreground !== "idle"
        ? completeTurn(deps, session, {
          stopReason: "error",
          error: Option.some({ code: -32603, message: error.message })
        }, "connection_lost")
        : Effect.void
    )
  )
