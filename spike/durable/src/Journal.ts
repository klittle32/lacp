/**
 * The smaller candidate: one record of the turn a session owes its client,
 * kept in a file, and a rule for what to do with it in the next process.
 *
 * It is shaped to be one optional field of lacp's existing session record
 * (`openTurn` in `src/agent/SessionIds.ts`): a JSON file per session, written
 * whole through a rename. It needs no dependency, and a record written before
 * the field existed reads as "nothing owed".
 *
 * The record is written at three moments:
 *
 * - `intend`: before the prompt is sent, with the message id it will carry;
 * - `accept`: once the remote took it;
 * - `owe`: when the turn starts background workers that will report back.
 *
 * `settle` removes it when the turn's end reached the client. A record still
 * there when a process starts is a turn that process did not see the end of,
 * and {@link reconcile} decides what it was by asking the remote. It never
 * sends anything: nothing is submitted again on the journal's word.
 */
import { Context, Effect, FileSystem, Layer, Option, Path, RcMap, Schema, Semaphore } from "effect"
import { Remote } from "./Remote.ts"

const OpenTurn = Schema.Struct({
  messageId: Schema.String,
  /** Whether the remote acknowledged the prompt before the process stopped. */
  accepted: Schema.Boolean,
  /** The background workers the turn started that had not reported. */
  workers: Schema.Array(Schema.String)
})
export type OpenTurn = typeof OpenTurn.Type

/** Kept loose, as the session record is: fields this version does not know stay in the file. */
const Record = Schema.StructWithRest(
  Schema.Struct({ sessionId: Schema.String, openTurn: Schema.optionalKey(OpenTurn) }),
  [Schema.Record(Schema.String, Schema.Unknown)]
)
type Record = typeof Record.Type
const RecordJson = Schema.fromJsonString(Record)

/** What the turn a stopped process left behind turned out to be. */
export type Outcome =
  /** Nothing was owed. */
  | { readonly _tag: "Nothing" }
  /** The remote never took the prompt. The client's request died with the process: it may send it again. */
  | { readonly _tag: "NeverSent"; readonly messageId: string }
  /** The remote has the prompt and is still on it: the turn is the session's again, and nothing is sent. */
  | { readonly _tag: "Running"; readonly messageId: string }
  /** The remote ended the turn while no process was there: its answer is in the history. */
  | { readonly _tag: "Finished"; readonly messageId: string; readonly lostReports: ReadonlyArray<string> }
  /** The remote has the prompt, is not on it, and has no end for it: the client is told the outcome is unknown. */
  | { readonly _tag: "Interrupted"; readonly messageId: string; readonly lostReports: ReadonlyArray<string> }

export class Journal extends Context.Service<Journal, {
  readonly intend: (sessionId: string, messageId: string) => Effect.Effect<void>
  readonly accept: (sessionId: string, messageId: string) => Effect.Effect<void>
  readonly owe: (sessionId: string, messageId: string, workers: ReadonlyArray<string>) => Effect.Effect<void>
  readonly settle: (sessionId: string, messageId: string) => Effect.Effect<void>
  readonly open: (sessionId: string) => Effect.Effect<Option.Option<OpenTurn>>
  /**
   * Decides what the session's open turn was, and forgets it unless it is
   * still running. Workers die with the process that ran them (the App Server
   * is lacp's child), so reports still owed are lost in every case but that one.
   */
  readonly reconcile: (sessionId: string) => Effect.Effect<Outcome, never, Remote>
}>()("lacp/spike/durable/Journal") {
  static readonly layer = (directory: string) =>
    Layer.effect(
      Journal,
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* Effect.orDie(fs.makeDirectory(directory, { recursive: true }))
        const fileOf = (sessionId: string) => path.join(directory, `session-${sessionId}.json`)

        const locks = yield* RcMap.make({ lookup: (_id: string) => Semaphore.make(1) })
        const exclusive = <A, E, R>(sessionId: string, task: Effect.Effect<A, E, R>) =>
          RcMap.get(locks, sessionId).pipe(
            Effect.flatMap((lock) => lock.withPermit(task)),
            Effect.scoped
          )

        // A damaged or inaccessible record is a persistence failure, never
        // permission to overwrite a turn. Keep the spike's fail-fast contract.
        const read = (sessionId: string) =>
          fs.readFile(fileOf(sessionId)).pipe(
            Effect.map((bytes) => new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
            Effect.flatMap(Schema.decodeUnknownEffect(RecordJson)),
            Effect.catchTag(
              "PlatformError",
              (error) => error.reason._tag === "NotFound" ? Effect.succeed<Record>({ sessionId }) : Effect.die(error)
            ),
            Effect.filterOrElse(
              (record) => record.sessionId === sessionId,
              () => Effect.die("Journal session mismatch")
            ),
            Effect.orDie
          )

        /** Whole or not at all: a kill during the write leaves the previous record. */
        const write = Effect.fnUntraced(
          function*(record: Record) {
            const text = yield* Schema.encodeEffect(RecordJson)(record)
            const temp = yield* fs.makeTempFileScoped({ directory, prefix: ".journal-" })
            yield* fs.writeFileString(temp, text)
            yield* fs.rename(temp, fileOf(record.sessionId))
          },
          Effect.scoped,
          Effect.orDie
        )

        const modify = Effect.fnUntraced(function*(
          sessionId: string,
          change: (turn: Option.Option<OpenTurn>) => Option.Option<OpenTurn>
        ) {
          const { openTurn: before, ...rest } = yield* read(sessionId)
          const after = change(Option.fromUndefinedOr(before))
          yield* write(Option.isSome(after) ? { ...rest, openTurn: after.value } : rest)
        })

        const update = (sessionId: string, change: Parameters<typeof modify>[1]) =>
          exclusive(sessionId, modify(sessionId, change))

        /** A change to the turn `messageId` only: a record of another turn is left as it is. */
        const onTurn =
          (messageId: string, change: (turn: OpenTurn) => Option.Option<OpenTurn>) => (turn: Option.Option<OpenTurn>) =>
            Option.flatMap(turn, (open) => open.messageId === messageId ? change(open) : Option.some(open))

        const open = (sessionId: string) =>
          Effect.map(read(sessionId), (record) => Option.fromUndefinedOr(record.openTurn))

        return Journal.of({
          intend: (sessionId, messageId) =>
            update(sessionId, () => Option.some({ messageId, accepted: false, workers: [] })),
          accept: (sessionId, messageId) =>
            update(sessionId, onTurn(messageId, (turn) => Option.some({ ...turn, accepted: true }))),
          owe: (sessionId, messageId, workers) =>
            update(sessionId, onTurn(messageId, (turn) => Option.some({ ...turn, workers }))),
          settle: (sessionId, messageId) => update(sessionId, onTurn(messageId, () => Option.none())),
          open,
          reconcile: Effect.fn("Journal.reconcile")(function*(sessionId) {
            const turn = yield* open(sessionId)
            if (Option.isNone(turn)) return { _tag: "Nothing" }
            const { messageId } = turn.value
            const remote = yield* Remote
            const state = yield* remote.lookup(messageId)
            // Keep the remote lookup outside the lock. Claim the current turn and
            // its latest worker list together, even when two recoveries overlap.
            return yield* exclusive(
              sessionId,
              Effect.gen(function*(): Effect.fn.Return<Outcome> {
                const { openTurn, ...rest } = yield* read(sessionId)
                if (openTurn?.messageId !== messageId) return { _tag: "Nothing" }
                if (state._tag === "Running") return { _tag: "Running", messageId }
                yield* write(rest)
                if (state._tag === "Unknown") return { _tag: "NeverSent", messageId }
                return { _tag: state._tag, messageId, lostReports: openTurn.workers }
              })
            )
          })
        })
      })
    )
}
