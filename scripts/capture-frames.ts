/**
 * `npm run capture:frames -- <trace.log> <frames.json>`: writes the Letta
 * frames of an lacp trace log, sanitized, as a test fixture. See
 * docs/development/capturing-frames.md for the whole procedure.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Effect, FileSystem, Logger, Path, Schema, Stream } from "effect"
import { Argument, Command } from "effect/cli"
import { sanitizedFrames } from "./frame-fixtures.ts"

const encodeFixture = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

const capture = Command.make(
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
    const temporary = yield* fs.makeTempFileScoped({ directory: path.dirname(out) })
    const encoder = new TextEncoder()
    let total = 0
    let received = 0
    yield* Effect.scoped(Effect.gen(function*() {
      const destination = yield* fs.open(temporary, { flag: "w" })
      const write = (text: string) => destination.writeAll(encoder.encode(text))
      yield* write("[")
      yield* sanitizedFrames(fs.stream(log)).pipe(Stream.runForEach(Effect.fnUntraced(function*(item) {
        const encoded = yield* encodeFixture(item)
        yield* write(`${total === 0 ? "" : ","}\n${encoded}`)
        total++
        if (item.direction === "received") received++
      })))
      yield* write(total === 0 ? "]\n" : "\n]\n")
    }))
    if (total === 0) {
      yield* Effect.logWarning(`No Letta frames in ${log}. Enable LACP_CAPTURE_WIRE=true with trace logging.`)
    }
    yield* fs.rename(temporary, out)
    yield* Effect.logInfo(
      `Wrote ${total} sanitized frames to ${out} (${received} received, ${total - received} sent). ` +
        "Read the file before committing it."
    )
  })
).pipe(Command.withDescription("Turn an lacp trace log into sanitized Letta frames for test fixtures"))

Command.run(capture, { version: "1" }).pipe(
  Effect.scoped,
  Effect.provide(NodeServices.layer),
  Effect.provideService(Logger.LogToStderr, true),
  NodeRuntime.runMain
)
