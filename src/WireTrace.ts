/** Opting into verbose logging alone never opts into recording wire data.
 * Resolve the policy once per connection. The explicit capture form keeps
 * the format consumed by capture:frames and the isolated T3 smoke test.
 */
import { Config, Effect } from "effect"

export const make = Effect.gen(function*() {
  const capture = yield* Config.Boolean("LACP_CAPTURE_WIRE").pipe(
    Config.withDefault(false),
    Effect.orElseSucceed(() => false)
  )
  return (direction: string, line: string) =>
    capture ? Effect.logTrace(direction, line) : Effect.logTrace(direction, `${line.length} characters`)
})
