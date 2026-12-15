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
   * Waiting for Letta's acknowledgement or for the client to be told the
   * turn began. A finish records whether a matching start had already arrived.
   */
  Submitted: {
    readonly started: boolean
    readonly early: Option.Option<{ readonly frame: TurnFinished; readonly started: boolean }>
  }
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
   * A cancel arrived while the turn was `Submitted`. Apply it once the client
   * has been told the accepted turn began.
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

/** Letta started the turn: it dequeued or echoed the input. */
export const start = (turn: Turn): void => {
  if (turn.phase._tag === "Submitted") turn.phase = Phase.Submitted({ ...turn.phase, started: true })
  else if (turn.phase._tag === "Queued") turn.phase = Phase.Running()
}

/**
 * The client has been told the turn began. Only replay a finish this input owns.
 * A queued prompt's later dequeue or echo cannot claim an earlier turn's end.
 */
export const accept = (turn: Turn, queued: boolean): Option.Option<TurnFinished> => {
  const phase = turn.phase
  if (phase._tag !== "Submitted") return Option.none()
  turn.phase = phase.started || !queued ? Phase.Running() : Phase.Queued()
  return Option.flatMap(phase.early, (end) => !queued || end.started ? Option.some(end.frame) : Option.none())
}

/** Waiting for the turn's background work only: Letta ended it and no follow-up has started. */
export const waitingForBackground = (turn: Turn): turn is Turn & { phase: Extract<Phase, { _tag: "Held" }> } =>
  turn.phase._tag === "Held" && !turn.phase.followUp
