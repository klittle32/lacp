/**
 * `npm run capture:frames -- <trace.log> <frames.json>`: writes the Letta
 * frames of an lacp trace log, sanitized, as a test fixture. See
 * docs/development/capturing-frames.md for the whole procedure.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Cause, Effect, FileSystem, Logger, Path, Schema, Stream } from "effect"
import { Argument, CliError, Command } from "effect/cli"
import { sanitizedFrames } from "./frame-fixtures.ts"

const encodeFixture = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

class NoLettaFrames extends Schema.TaggedError<NoLettaFrames, { readonly brand: unique symbol }>()(
  "NoLettaFrames",
  { message: Schema.String }
) {}

export const capture = Command.make(
  "capture-frames",
  {
    log: Argument.String("trace-log").pipe(
      Argument.withDescription("An lacp log file written with LACP_CAPTURE_WIRE=true and LACP_LOG_LEVEL=trace")
    ),
    out: Argument.String("fixture").pipe(Argument.withDescription("Where to write the sanitized frames, as JSON"))
  },
  Effect.fnUntraced(function*({ log, out }) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    // Create the file privately from the first byte. Renaming publishes its mode too.
    const directory = yield* fs.makeTempDirectoryScoped({ directory: path.dirname(out) })
    const temporary = path.join(directory, "frames.json")
    const { received, total } = yield* Effect.scoped(Effect.gen(function*() {
      const encoder = new TextEncoder()
      const destination = yield* fs.open(temporary, { flag: "wx", mode: 0o600 })
      const write = (text: string) => destination.writeAll(encoder.encode(text))
      let total = 0
      let received = 0
      yield* write("[")
      yield* sanitizedFrames(fs.stream(log)).pipe(Stream.runForEach(Effect.fnUntraced(function*(item) {
        const encoded = yield* encodeFixture(item)
        yield* write(`${total === 0 ? "" : ","}\n${encoded}`)
        total++
        if (item.direction === "received") received++
      })))
      if (total === 0) {
        return yield* new NoLettaFrames({
          message: `No Letta frames in ${log}. Record a new trace with LACP_CAPTURE_WIRE=true and LACP_LOG_LEVEL=trace.`
        })
      }
      yield* write("\n]\n")
      return { received, total }
    }))
    yield* fs.rename(temporary, out)
    yield* Effect.logInfo(
      `Wrote ${total} sanitized frames to ${out} (${received} received, ${total - received} sent). ` +
        "Read the file before committing it."
    )
  })
).pipe(Command.withDescription("Turn an lacp trace log into sanitized Letta frames for test fixtures"))

if (import.meta.main) {
  Command.run(capture, { version: "1" }).pipe(
    Effect.scoped,
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause) || CliError.isCliError(Cause.squash(cause)) ? Effect.void : Effect.logError(cause)
    ),
    Effect.provide(NodeServices.layer),
    Effect.provideService(Logger.LogToStderr, true),
    NodeRuntime.runMain({ disableErrorReporting: true })
  )
}
