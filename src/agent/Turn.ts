/**
 * A prompt's turn, from the input lacp sends Letta to the end the client is
 * told about. Letta reports a turn's start and end separately from its
 * acknowledgement of the input, and may run turns of its own in between
 * (earlier background work), so where a turn is decides which of Letta's
 * reports are its own.
 */
import { Data, type Deferred, Option } from "effect"
import type { ErrorInfo, StopReason } from "../domain/Events.ts"
import type { TurnFinished } from "../letta/Protocol.ts"
import type { TurnTrace } from "./TurnTrace.ts"

export interface TurnResult {
  readonly stopReason: StopReason
  readonly error: Option.Option<ErrorInfo>
}

export type Phase = Data.TaggedEnum<{
  /**
   * Letta has not acknowledged the input yet. It may already have started the
   * turn, and a `turn_finished` that arrives meanwhile is kept (`early`):
   * once the input is acknowledged, it is the turn's if the turn had started.
   */
  Submitted: { readonly started: boolean; readonly early: Option.Option<TurnFinished> }
  /** Acknowledged, but Letta is still on earlier work, whose end is not the turn's. */
  Queued: {}
  Running: {}
  /**
   * Letta ended the turn, but background work it started is outstanding. Its
   * report comes in a follow-up turn that Letta runs on its own, which the
   * client only shows while this turn is open; `result` stands once that is
   * done. `followUp` once the follow-up streams in.
   */
  Held: { readonly result: TurnResult; readonly followUp: boolean }
}>
export const Phase = Data.taggedEnum<Phase>()

export interface Turn {
  readonly clientMessageId: string
  readonly done: Deferred.Deferred<TurnResult>
  /** Letta runs seen in the turn's stream, so a turn ended locally can disown them. */
  readonly runs: Set<string>
  /** Background subagents already running when the turn began; the turn does not wait for them. */
  readonly preexisting: ReadonlySet<string>
  phase: Phase
  /**
   * A cancel arrived while the turn was `Submitted`. It is applied once Letta
   * has answered the `input`: only then is it known whether there is a turn.
   */
  cancelRequested: boolean
  /** An error Letta reported in the turn's stream, for its end. */
  error: Option.Option<string>
  /** When the turn's prompt arrived, in epoch milliseconds; its log reports times from here. */
  readonly began: number
  /** The turn's diagnostics (see `TurnTrace.ts`), closed when the turn ends. */
  readonly trace: TurnTrace
  /** Whether the turn has streamed output yet; its log reports the first. */
  streamed: boolean
}

/** Whether Letta has started the turn, so that its end is the turn's end. */
export const started = (turn: Turn): boolean =>
  Phase.$match(turn.phase, {
    Submitted: (phase) => phase.started,
    Queued: () => false,
    Running: () => true,
    Held: () => true
  })

/** A start may be seen before input acknowledgement, or after queueing. */
export const onStart = (phase: Phase): Phase =>
  Phase.$match(phase, {
    Submitted: (submitted) => Phase.Submitted({ ...submitted, started: true }),
    Queued: () => Phase.Running(),
    Running: (running) => running,
    Held: (held) => held
  })

export const onAcceptance = (phase: Phase, queued: boolean): Phase =>
  phase._tag !== "Submitted" ? phase : phase.started || !queued ? Phase.Running() : Phase.Queued()

/** Before confirmation, remember the finish. While queued, it belongs to earlier work. */
export const onFinish = (phase: Phase, frame: TurnFinished): { readonly next: Phase; readonly handle: boolean } =>
  Phase.$match(phase, {
    Submitted: (submitted) => ({
      next: Phase.Submitted({ ...submitted, early: Option.some(frame) }),
      handle: false
    }),
    Queued: (next) => ({ next, handle: false }),
    Running: (next) => ({ next, handle: true }),
    Held: (next) => ({ next, handle: true })
  })

export const start = (turn: Turn): void => {
  turn.phase = onStart(turn.phase)
}

export const accept = (turn: Turn, queued: boolean): void => {
  turn.phase = onAcceptance(turn.phase, queued)
}

export const takeFinish = (turn: Turn, frame: TurnFinished): boolean => {
  const { handle, next } = onFinish(turn.phase, frame)
  turn.phase = next
  return handle
}

export const hold = (turn: Turn, result: TurnResult): void => {
  turn.phase = Phase.Held({ result, followUp: false })
}

export const beginFollowUp = (turn: Turn): boolean => {
  if (!waitingForBackground(turn)) return false
  turn.phase = Phase.Held({ ...turn.phase, followUp: true })
  return true
}

/** Waiting for the turn's background work only: Letta ended it and no follow-up has started. */
export const waitingForBackground = (turn: Turn): turn is Turn & { phase: Extract<Phase, { _tag: "Held" }> } =>
  turn.phase._tag === "Held" && !turn.phase.followUp
