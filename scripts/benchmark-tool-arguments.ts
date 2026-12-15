// Run with node scripts/benchmark-tool-arguments.ts. Copy the same script to the
// comparison checkout. Only translation is timed, with a fresh translator per run.
import { NodePath, NodeRuntime } from "@effect/platform-node"
import { Array as Arr, Duration, Effect, Equal, Option, Order, Path, Schema, String as Str } from "effect"
import * as Translator from "../src/letta/Translator.ts"

const width = 64
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Struct({ text: Schema.String })))

const program = Effect.gen(function*() {
  const path = yield* Path.Path
  for (const count of [250, 500, 1000, 2000]) {
    // Entirely ASCII so every fragment is exactly 64 bytes.
    const input = { text: Str.repeat("x", count * width - "{\"text\":\"\"}".length) }
    const value = yield* encode(input)
    const deltas = Arr.makeBy(count, (i) => ({
      message_type: "tool_call_message",
      id: "message",
      tool_call: { tool_call_id: "call", name: "test", arguments: Str.slice(value, i * width, (i + 1) * width) }
    }))
    const samples: Array<number> = []
    for (let run = 0; run < 7; run++) {
      const translator = Translator.make({ cwd: "/work", path, contextWindow: () => Option.none() })
      const [time, events] = yield* Effect.timed(Effect.sync(() => Arr.flatMap(deltas, translator.delta)))
      const inputs = Arr.flatMap(
        events,
        (e) =>
          e._tag === "Event" && e.event._tag === "ToolCall" && e.event.patch.rawInput !== undefined
            ? [e.event.patch.rawInput]
            : []
      )
      if (!Equal.equals(inputs, [input])) return yield* Effect.die("Expected exactly one complete input")
      if (run >= 2) samples.push(Duration.toMillis(time))
    }
    yield* Effect.logInfo(
      `${count} × ${width} bytes, median of five runs after two warmups: ${Arr.sort(samples, Order.Number)[2]} ms`
    )
  }
  return undefined
})

NodeRuntime.runMain(program.pipe(Effect.provide(NodePath.layerPosix)))
