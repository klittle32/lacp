/**
 * A prompt's diagnostics, from its arrival to the end of its turn: when each
 * step happened, what the turn waited for and for how long, and how it ended.
 *
 * One {@link TurnTrace} is made when a prompt arrives ({@link begin}) and
 * closed exactly once ({@link end}), whichever way the prompt ends: its turn
 * ended, Letta did not take it, it was cancelled while lacp held it, or its
 * session closed. Closing it gives the turn's summary, which its caller writes
 * to the log, and ends the turn's span (`Agent.turn`).
 *
 * A trace holds times, counts, ids and tool names. It never holds a prompt,
 * a tool's input or output, a file's content or a path. What it keeps is
 * bounded: a fixed set of steps, one total per kind of wait, the waits open
 * right now, and the first {@link RUN_LIMIT} run ids.
 */
import { Array as Arr, Clock, Duration, Effect, Exit, Option, pipe, type Tracer } from "effect"
import type { StopReason } from "../domain/Events.ts"

/**
 * What a turn can wait for:
 *
 * - `previous_turn`: lacp held the prompt until the session's previous turn ended;
 * - `setup`: Letta created the session's conversation (a first prompt), or lacp attached the
 *   session to a restarted App Server;
 * - `letta_queue`: the prompt was in Letta's queue, from Letta's acknowledgement to its start. Letta
 *   Code queues every prompt, for a millisecond or two when nothing is ahead of it;
 * - `approval`: the client was asked to approve a tool call;
 * - `question`: the client was asked Letta's questions;
 * - `tool`: a tool call was running;
 * - `background`: Letta had ended the turn, and its background work had not reported back;
 * - `compaction`: Letta was compacting the conversation.
 *
 * Waits can overlap (tools run in parallel, an approval is asked while
 * another tool runs), so their times need not add up to the turn's.
 */
export type WaitKind =
  | "previous_turn"
  | "setup"
  | "letta_queue"
  | "approval"
  | "question"
  | "tool"
  | "background"
  | "compaction"

/**
 * What ended a prompt:
 *
 * - `letta`: Letta reported the end of the turn (`turn_finished`);
 * - `letta_error`: Letta reported an error for a prompt it never started;
 * - `letta_dropped`: Letta dropped the prompt from its queue;
 * - `command`: the slash command the prompt ran returned;
 * - `cancel`: a cancel ended a turn Letta had already ended, which lacp kept open for its background work;
 * - `cancel_acknowledged`: Letta acknowledged a cancel, and lacp ended the turn without waiting for its end;
 * - `cancel_grace`: Letta did not end a cancelled turn in time, and lacp ended it;
 * - `background_grace`: the background work was done and no follow-up turn started in time;
 * - `questions_settled`: the questions the turn was kept open for were settled, and nothing followed;
 * - `connection_lost`: the App Server connection dropped;
 * - `session_closed`: the session was closed with the turn open, or lacp stopped;
 * - `not_accepted`: Letta did not take the prompt, or already had it;
 * - `not_sent`: the prompt never reached Letta (cancelled while held, or it failed first).
 */
export type EndedBy =
  | "letta"
  | "letta_error"
  | "letta_dropped"
  | "command"
  | "cancel"
  | "cancel_acknowledged"
  | "cancel_grace"
  | "background_grace"
  | "questions_settled"
  | "connection_lost"
  | "session_closed"
  | "not_accepted"
  | "not_sent"

/**
 * How a prompt ended: its turn's stop reason; `rejected` or `duplicate` for a
 * prompt that never had a turn; `abandoned` for a turn that was still open
 * when lacp stopped, which no client was told the end of.
 */
export type Outcome = StopReason | "rejected" | "duplicate" | "abandoned"

/** The steps of a prompt, in the order they usually happen. */
export type Step = "submitted" | "accepted" | "started" | "first_output"

/** How Letta took the prompt. */
export type Disposition = "started" | "queued" | "command"

/** How many run ids a trace keeps. */
export const RUN_LIMIT = 8

export interface WaitTotal {
  readonly kind: WaitKind
  readonly count: number
  readonly millis: number
}

/** What a closed trace says of its prompt. Times are milliseconds since the prompt arrived. */
export interface Summary {
  readonly sessionId: string
  /** The id of the prompt's user message; none for a prompt that ended before it had one. */
  readonly messageId: Option.Option<string>
  readonly conversationId: Option.Option<string>
  readonly outcome: Outcome
  readonly endedBy: EndedBy
  readonly total: number
  readonly steps: Readonly<Partial<Record<Step, number>>>
  readonly disposition: Option.Option<Disposition>
  /** One total per kind of wait, in the order each kind first began. */
  readonly waits: ReadonlyArray<WaitTotal>
  /** The Letta runs seen in the turn's stream, the first {@link RUN_LIMIT}. */
  readonly runs: ReadonlyArray<string>
}

export interface TurnTrace {
  readonly sessionId: string
  /** When the prompt arrived, in epoch milliseconds. */
  readonly received: number
  /** The span of the prompt's whole life, ended by {@link end}. */
  readonly span: Tracer.Span
  messageId: Option.Option<string>
  conversationId: Option.Option<string>
  disposition: Option.Option<Disposition>
  readonly steps: Partial<Record<Step, number>>
  /** The waits open right now, by kind and id: when each began, and what it is called in the log. */
  readonly open: Map<string, { readonly kind: WaitKind; readonly since: number; readonly label: Option.Option<string> }>
  readonly totals: Map<WaitKind, { count: number; millis: number }>
  ended: boolean
}

/** A wait that ended: its kind, what it was called, and how long it took. */
export interface EndedWait {
  readonly kind: WaitKind
  readonly label: Option.Option<string>
  readonly millis: number
}

const keyOf = (kind: WaitKind, id: string) => `${kind}:${id}`

/** Starts the diagnostics of a prompt that just arrived. */
export const begin = Effect.fnUntraced(function*(sessionId: string) {
  const received = yield* Clock.currentTimeMillis
  const span = yield* Effect.makeSpan("Agent.turn", { attributes: { session: sessionId } })
  const trace: TurnTrace = {
    sessionId,
    received,
    span,
    messageId: Option.none(),
    conversationId: Option.none(),
    disposition: Option.none(),
    steps: {},
    open: new Map(),
    totals: new Map(),
    ended: false
  }
  return trace
})

/** Names the prompt: the id of its user message, and its session's Letta conversation. */
export const identify = (trace: TurnTrace, messageId: string, conversationId: Option.Option<string>) => {
  trace.messageId = Option.some(messageId)
  trace.conversationId = conversationId
  trace.span.attribute("turn", messageId)
  if (Option.isSome(conversationId)) trace.span.attribute("conversation", conversationId.value)
}

/** Records a step, the first time it happens. */
export const step = (trace: TurnTrace, name: Step): Effect.Effect<void> =>
  Effect.gen(function*() {
    if (trace.ended || trace.steps[name] !== undefined) return
    const now = yield* Clock.currentTimeMillis
    trace.steps[name] = now - trace.received
    trace.span.event(name, yield* Clock.currentTimeNanos)
  })

/** Begins a wait. One that is already open under the same kind and id goes on. */
export const openWait = (
  trace: TurnTrace,
  kind: WaitKind,
  id = "",
  label: Option.Option<string> = Option.none()
): Effect.Effect<void> =>
  Effect.gen(function*() {
    const key = keyOf(kind, id)
    if (trace.ended || trace.open.has(key)) return
    trace.open.set(key, { kind, since: yield* Clock.currentTimeMillis, label })
    if (!trace.totals.has(kind)) trace.totals.set(kind, { count: 0, millis: 0 })
  })

const settle = (trace: TurnTrace, key: string, now: number): Option.Option<EndedWait> => {
  const wait = trace.open.get(key)
  if (wait === undefined) return Option.none()
  trace.open.delete(key)
  const millis = Math.max(0, now - wait.since)
  const total = trace.totals.get(wait.kind) ?? { count: 0, millis: 0 }
  total.count += 1
  total.millis += millis
  trace.totals.set(wait.kind, total)
  return Option.some({ kind: wait.kind, label: wait.label, millis })
}

/** Ends a wait and returns it; none when no such wait was open. */
export const closeWait = (trace: TurnTrace, kind: WaitKind, id = ""): Effect.Effect<Option.Option<EndedWait>> =>
  Effect.suspend(() =>
    trace.open.has(keyOf(kind, id))
      ? Effect.map(Clock.currentTimeMillis, (now) => settle(trace, keyOf(kind, id), now))
      : Effect.succeedNone
  )

/** Forgets a wait that turned out to be none, as if it had never begun. */
export const dropWait = (trace: TurnTrace, kind: WaitKind, id = "") => {
  trace.open.delete(keyOf(kind, id))
  if (trace.totals.get(kind)?.count === 0) trace.totals.delete(kind)
}

/** Runs `effect` as a wait of the trace, which ends however the effect does. */
export const waiting =
  (trace: Option.Option<TurnTrace>, kind: WaitKind, id = "") =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Option.match(trace, {
      onNone: () => effect,
      onSome: (trace) =>
        openWait(trace, kind, id).pipe(
          Effect.andThen(effect),
          Effect.ensuring(closeWait(trace, kind, id))
        )
    })

/**
 * Closes the trace: every wait still open ends now, and the span ends.
 * Returns the summary, or none when the trace was closed before: only the
 * first end counts.
 */
export const end = (
  trace: TurnTrace,
  ending: { readonly outcome: Outcome; readonly endedBy: EndedBy; readonly runs?: Iterable<string> }
): Effect.Effect<Option.Option<Summary>> =>
  Effect.gen(function*() {
    if (trace.ended) return Option.none()
    trace.ended = true
    const now = yield* Clock.currentTimeMillis
    for (const key of Array.from(trace.open.keys())) settle(trace, key, now)
    const summary: Summary = {
      sessionId: trace.sessionId,
      messageId: trace.messageId,
      conversationId: trace.conversationId,
      outcome: ending.outcome,
      endedBy: ending.endedBy,
      total: Math.max(0, now - trace.received),
      steps: { ...trace.steps },
      disposition: trace.disposition,
      waits: Arr.map(Array.from(trace.totals), ([kind, total]) => ({ kind, count: total.count, millis: total.millis })),
      runs: Arr.take(Arr.fromIterable(ending.runs ?? []), RUN_LIMIT)
    }
    trace.totals.clear()

    const span = trace.span
    span.attribute("outcome", summary.outcome)
    span.attribute("ended_by", summary.endedBy)
    span.attribute("total_ms", summary.total)
    if (Option.isSome(summary.disposition)) span.attribute("disposition", summary.disposition.value)
    for (const wait of summary.waits) {
      span.attribute(`wait.${wait.kind}.count`, wait.count)
      span.attribute(`wait.${wait.kind}.ms`, wait.millis)
    }
    if (summary.runs.length > 0) span.attribute("runs", Arr.join(summary.runs, ","))
    span.end(yield* Clock.currentTimeNanos, Exit.void)
    return Option.some(summary)
  })

const human = (millis: number) => millis === 0 ? "0ms" : Duration.format(Duration.millis(millis))

/** How long the prompt took from its arrival to its end, as the log's `elapsed` shows it. */
export const elapsed = (summary: Summary) => human(summary.total)

/**
 * The shortest wait the log's summary names, in milliseconds. A kind that
 * took less in total says nothing about where the turn's time went: Letta
 * Code queues every prompt for a millisecond or two, and a step that takes
 * that long on an idle machine is not a wait. The turn's span keeps every
 * wait, however short.
 */
export const SHORTEST_WAIT_SHOWN = 10

/** The waits as the log shows them: `approval 3s 200ms, tool 5s x3`. */
const waitsText = (waits: ReadonlyArray<WaitTotal>) =>
  pipe(
    waits,
    Arr.map((wait) => `${wait.kind} ${human(wait.millis)}${wait.count > 1 ? ` x${wait.count}` : ""}`),
    Arr.join(", ")
  )

/**
 * The summary as log annotations, for the line that reports the end of the
 * turn, next to the line's `elapsed` (see {@link elapsed}). Only what
 * happened is named: a turn that never waited {@link SHORTEST_WAIT_SHOWN}
 * milliseconds for anything has no `waits`. `accepted` and `first_output` are
 * times since the prompt arrived.
 */
export const annotations = (summary: Summary): Record<string, string> => {
  const waits = Arr.filter(summary.waits, (wait) => wait.millis >= SHORTEST_WAIT_SHOWN)
  return {
    outcome: summary.outcome,
    ended_by: summary.endedBy,
    ...(summary.steps.accepted === undefined ? {} : { accepted: human(summary.steps.accepted) }),
    ...(summary.steps.first_output === undefined ? {} : { first_output: human(summary.steps.first_output) }),
    ...(waits.length === 0 ? {} : { waits: waitsText(waits) }),
    ...(summary.runs.length === 0 ? {} : { runs: Arr.join(summary.runs, ",") }),
    ...(Option.isSome(summary.conversationId) ? { conversation: summary.conversationId.value } : {})
  }
}
