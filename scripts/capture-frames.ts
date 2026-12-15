/**
 * `npm run capture:frames -- <trace.log> <frames.json>`: writes the Letta
 * frames of an lacp trace log, sanitized, as a test fixture. See
 * docs/development/capturing-frames.md for the whole procedure.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Cause, Effect, Logger } from "effect"
import { Argument, CliError, Command } from "effect/cli"
import { captureFrames } from "./frame-fixtures.ts"

const capture = Command.make(
  "capture-frames",
  {
    log: Argument.String("trace-log").pipe(
      Argument.withDescription("An lacp log file written with LACP_CAPTURE_WIRE=true and LACP_LOG_LEVEL=trace")
    ),
    out: Argument.String("fixture").pipe(Argument.withDescription("Where to write the sanitized frames, as JSON"))
  },
  Effect.fnUntraced(function*({ log, out }) {
    const { received, total } = yield* captureFrames(log, out)
    yield* Effect.logInfo(
      `Wrote ${total} sanitized frames to ${out} (${received} received, ${total - received} sent). ` +
        "Read the file before committing it."
    )
  })
).pipe(Command.withDescription("Turn an lacp trace log into sanitized Letta frames for test fixtures"))

Command.run(capture, { version: "1" }).pipe(
  Effect.tapCause((cause) =>
    Cause.hasInterruptsOnly(cause) || CliError.isCliError(Cause.squash(cause)) ? Effect.void : Effect.logError(cause)
  ),
  Effect.provide(NodeServices.layer),
  Effect.provideService(Logger.LogToStderr, true),
  NodeRuntime.runMain({ disableErrorReporting: true })
)
