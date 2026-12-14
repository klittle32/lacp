/**
 * A stand-in for Letta Code in the spike's tests: the part of its behaviour a
 * recovery design leans on, as measured against Letta Code 0.34.98 (see
 * docs/decisions/0003-durable-recovery.md).
 *
 * - A prompt carries a message id. A second prompt with the same id inserts
 *   nothing, also after a restart.
 * - A turn can be looked up by its message id: unknown, running, or finished
 *   with its answer.
 *
 * Its state is one JSON file, so it outlives the process that uses it, as
 * Letta's own files outlive lacp. Every `submit` is appended to a log first,
 * which is how a test counts the attempts that reached "Letta".
 */
import { Array as Arr, Context, Effect, FileSystem, Layer, Option, Path, Schema, String as Str } from "effect"

/** A turn the remote took: running (`null`), finished with its answer, or stopped without one. */
const Turn = Schema.NullOr(Schema.Union([
  Schema.Struct({ answer: Schema.String }),
  Schema.Struct({ interrupted: Schema.Literal(true) })
]))

const State = Schema.Struct({
  /** The prompts taken, by message id. */
  turns: Schema.Record(Schema.String, Turn)
})
type State = typeof State.Type
const StateJson = Schema.fromJsonString(State)

export type Lookup =
  | { readonly _tag: "Unknown" }
  | { readonly _tag: "Running" }
  | { readonly _tag: "Finished"; readonly answer: string }
  /** Taken, not running, and no answer: the turn was cut short (see "Interrupted turns" in the decision). */
  | { readonly _tag: "Interrupted" }

export class Remote extends Context.Service<Remote, {
  /** Sends a prompt. `duplicate` when a prompt with this id was taken before. `by` names the sender, for the log. */
  readonly submit: (messageId: string, by?: string) => Effect.Effect<{ readonly duplicate: boolean }>
  readonly lookup: (messageId: string) => Effect.Effect<Lookup>
  /** Ends a turn (what Letta does on its own). */
  readonly finish: (messageId: string, answer: string) => Effect.Effect<void>
  /** Stops a turn without an answer (what Letta does when its client goes away during an approval or a tool). */
  readonly interrupt: (messageId: string) => Effect.Effect<void>
  /** Who called `submit` for an id, one entry per call, in order. */
  readonly senders: (messageId: string) => Effect.Effect<ReadonlyArray<string>>
  /** How many times `submit` was called for an id. */
  readonly attempts: (messageId: string) => Effect.Effect<number>
}>()("lacp/spike/durable/Remote") {
  /** A remote whose state lives in `directory`. */
  static readonly layer = (directory: string) =>
    Layer.effect(
      Remote,
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const stateFile = path.join(directory, "remote.json")
        const logFile = path.join(directory, "remote-attempts.log")
        yield* Effect.orDie(fs.makeDirectory(directory, { recursive: true }))

        const read = fs.readFileString(stateFile).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(StateJson)),
          Effect.orElseSucceed((): State => ({ turns: {} }))
        )
        const write = (state: State) =>
          Schema.encodeEffect(StateJson)(state).pipe(
            Effect.flatMap((text) =>
              fs.writeFileString(`${stateFile}.tmp`, text).pipe(
                Effect.andThen(fs.rename(`${stateFile}.tmp`, stateFile))
              )
            ),
            Effect.orDie
          )

        const senders = (messageId: string) =>
          fs.readFileString(logFile).pipe(
            Effect.map((text) =>
              Arr.flatMap(Str.split(text, "\n"), (line) => {
                const [id, by] = Str.split(line, " ")
                return id === messageId ? [by ?? ""] : []
              })
            ),
            Effect.orElseSucceed((): ReadonlyArray<string> => [])
          )

        return Remote.of({
          submit: Effect.fn("Remote.submit")(function*(messageId, by = "") {
            yield* Effect.orDie(fs.writeFileString(logFile, `${messageId} ${by}\n`, { flag: "a" }))
            const state = yield* read
            if (messageId in state.turns) return { duplicate: true }
            yield* write({ turns: { ...state.turns, [messageId]: null } })
            return { duplicate: false }
          }),
          lookup: Effect.fn("Remote.lookup")(function*(messageId) {
            const turn = Option.fromUndefinedOr((yield* read).turns[messageId])
            if (Option.isNone(turn)) return { _tag: "Unknown" }
            if (turn.value === null) return { _tag: "Running" }
            return "answer" in turn.value ? { _tag: "Finished", answer: turn.value.answer } : { _tag: "Interrupted" }
          }),
          finish: Effect.fn("Remote.finish")(function*(messageId, answer) {
            const state = yield* read
            yield* write({ turns: { ...state.turns, [messageId]: { answer } } })
          }),
          interrupt: Effect.fn("Remote.interrupt")(function*(messageId) {
            const state = yield* read
            yield* write({ turns: { ...state.turns, [messageId]: { interrupted: true } } })
          }),
          senders,
          attempts: (messageId) => Effect.map(senders(messageId), (all) => all.length)
        })
      })
    )
}
