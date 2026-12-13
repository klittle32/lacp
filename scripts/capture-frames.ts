/**
 * `npm run capture:frames -- <trace.log> <frames.json>`: writes the Letta
 * frames of an lacp trace log, sanitized, as a test fixture. See
 * docs/development/capturing-frames.md for the whole procedure.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Array as Arr, Effect, FileSystem, Logger, Schema } from "effect"
import { Argument, Command } from "effect/cli"
import { captureFrames } from "./frame-fixtures.ts"

const encodeFixture = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

const capture = Command.make(
  "capture-frames",
  {
    log: Argument.String("trace-log").pipe(
      Argument.withDescription("An lacp log file written with LACP_LOG_LEVEL=trace and LACP_LOG_FILE")
    ),
    out: Argument.String("fixture").pipe(Argument.withDescription("Where to write the sanitized frames, as JSON"))
  },
  Effect.fnUntraced(function*({ log, out }) {
    const fs = yield* FileSystem.FileSystem
    const frames = captureFrames(yield* fs.readFileString(log))
    if (frames.length === 0) {
      yield* Effect.logWarning(`No Letta frames in ${log}: was it written with LACP_LOG_LEVEL=trace?`)
    }
    yield* fs.writeFileString(out, `${yield* encodeFixture(frames)}\n`)
    const received = Arr.filter(frames, (frame) => frame.direction === "received").length
    yield* Effect.logInfo(
      `Wrote ${frames.length} sanitized frames to ${out} (${received} received, ${frames.length - received} sent). ` +
        "Read the file before committing it."
    )
  })
).pipe(Command.withDescription("Turn an lacp trace log into sanitized Letta frames for test fixtures"))

Command.run(capture, { version: "1" }).pipe(
  Effect.provide(NodeServices.layer),
  Effect.provideService(Logger.LogToStderr, true),
  NodeRuntime.runMain
)
