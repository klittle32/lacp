/**
 * A process that runs one turn's workflow, for the tests that kill it.
 *
 * It is told what to do through its environment (`SPIKE_DIR`,
 * `SPIKE_SESSION`, `SPIKE_MESSAGE`) and reports through a log file in
 * `SPIKE_DIR` (`worker.log`): stdout is not used, as in lacp.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Clock, Config, Effect, FileSystem, Layer, Path } from "effect"
import { bridge, layer, PromptTurn } from "./Workflow.ts"

const program = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* Config.String("SPIKE_DIR")
  const sessionId = yield* Config.String("SPIKE_SESSION")
  const messageId = yield* Config.String("SPIKE_MESSAGE")
  const began = yield* Clock.currentTimeMillis
  const note = (line: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        fs.writeFileString(path.join(directory, "worker.log"), `${line} ${now - began}\n`, { flag: "a" })
      ),
      Effect.orDie
    )

  // The engine lives as long as the turn: its scope closes once the turn has its answer.
  yield* Effect.scoped(Effect.gen(function*() {
    const services = yield* Layer.build(layer(directory))
    yield* note("ready")
    const payload = { sessionId, messageId }
    const executionId = yield* PromptTurn.executionId(payload)
    yield* Effect.forkScoped(Effect.provide(bridge(executionId, messageId), services))
    const answer = yield* Effect.provide(PromptTurn.execute(payload), services)
    yield* note(`result:${answer}`)
  }))
  yield* note("closed")
})

// The program is the one thing this process's layer does: built once, and the process ends with it.
const Main = Layer.effectDiscard(program).pipe(Layer.provide(NodeServices.layer))

NodeRuntime.runMain(Effect.scoped(Layer.build(Main)))
