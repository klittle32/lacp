/**
 * The Effect-native candidate on its real layers: `ClusterWorkflowEngine` +
 * `SingleRunner` + a SQLite file. Every case starts from an empty directory.
 *
 * "Restart" means two things here and the cases say which: stopping the
 * engine and starting it again in this process (a graceful stop), or killing
 * a child process that runs it (`src/worker.ts`) with SIGKILL.
 */
import { NodeServices } from "@effect/platform-node"
import { assert, layer as withLayer } from "@effect/vitest"
import {
  Array as Arr,
  Clock,
  Effect,
  FileSystem,
  Layer,
  Number as Num,
  Option,
  Path,
  pipe,
  Schedule,
  String as Str
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { DurableDeferred, Workflow } from "effect/workflow"
import { Remote } from "../src/Remote.ts"
import { bridge, engineLayer, layer, PromptTurn } from "../src/Workflow.ts"

const SESSION = "session-1"

const directory = Effect.flatMap(
  FileSystem.FileSystem,
  (fs) => fs.makeTempDirectoryScoped({ prefix: "lacp-spike-durable-" })
)

/** Runs `body` on a freshly started `services`, and stops them when it ends: one life of an engine. */
const started = <ROut, E, RIn>(services: Layer.Layer<ROut, E, RIn>) => <A, E2, R>(body: Effect.Effect<A, E2, R>) =>
  Effect.scoped(Effect.flatMap(Layer.build(services), (context) => Effect.provide(body, context)))

/** Waits until `check` holds. */
const until = <R>(check: Effect.Effect<boolean, never, R>, what: string) =>
  check.pipe(
    Effect.repeat({ until: (held) => held, schedule: Schedule.spaced("20 millis") }),
    Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.die(`timed out waiting for ${what}`) })
  )

/** How long `effect` took, in milliseconds, with its result. */
const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const began = yield* Clock.currentTimeMillis
    const value = yield* effect
    return [value, (yield* Clock.currentTimeMillis) - began] as const
  })

const suspended = (executionId: string) =>
  PromptTurn.poll(executionId).pipe(Effect.map(Option.exists((result) => result._tag === "Suspended")))

/** The remote whose state is in `dir`, for a test that looks at it from outside the worker. */
const remoteOn = (dir: string) => started(Remote.layer(dir))(Effect.map(Remote, (remote) => remote))

const workerScript = Effect.map(
  Path.Path,
  (path) => path.join(import.meta.dirname, "..", "src", "worker.ts")
)

/** Starts `src/worker.ts` on `dir` for one message. Its scope kills it with SIGKILL. */
const spawnWorker = Effect.fnUntraced(function*(dir: string, messageId: string, env: Record<string, string> = {}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* spawner.spawn(
    ChildProcess.make(process.execPath, [yield* workerScript], {
      env: { SPIKE_DIR: dir, SPIKE_SESSION: SESSION, SPIKE_MESSAGE: messageId, ...env },
      extendEnv: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "inherit",
      killSignal: "SIGKILL"
    })
  )
})

/** The worker's log: one `<event> <ms since its start>` per line, per process run. */
const workerLog = Effect.fnUntraced(function*(dir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = yield* fs.readFileString(path.join(dir, "worker.log")).pipe(Effect.orElseSucceed(() => ""))
  return pipe(Str.split(text, "\n"), Arr.filter((line) => line !== ""))
})

const logged = (dir: string, event: string) =>
  Effect.map(workerLog(dir), (lines) => Arr.some(lines, Str.startsWith(event)))

const exists = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(file)).pipe(Effect.orElseSucceed(() => false))

// The cases run on the real clock: they wait for other processes and for SQLite.
withLayer(NodeServices.layer, { excludeTestServices: true })(
  "the Effect workflow candidate on SingleRunner and a SQLite file",
  (it) => {
    it.effect("a turn suspended at a graceful stop finishes in a second engine, and its prompt is sent once", () =>
      Effect.gen(function*() {
        const dir = yield* directory
        const payload = { sessionId: SESSION, messageId: "m-graceful" }

        const [executionId, first] = yield* timed(
          started(layer(dir))(Effect.gen(function*() {
            const remote = yield* Remote
            const id = yield* PromptTurn.execute(payload, { discard: true })
            yield* until(Effect.map(remote.attempts(payload.messageId), (n) => n === 1), "the prompt to be sent")
            yield* until(suspended(id), "the turn to suspend")
            return id
          }))
        )

        const [answer, second] = yield* timed(
          started(layer(dir))(Effect.gen(function*() {
            const remote = yield* Remote
            // The remote ended the turn while no engine was running.
            yield* remote.finish(payload.messageId, "the answer")
            yield* Effect.forkScoped(bridge(executionId, payload.messageId))
            const result = yield* PromptTurn.execute(payload)
            return [result, yield* remote.attempts(payload.messageId)] as const
          }))
        )

        assert.deepStrictEqual(answer, ["the answer", 1])
        yield* Effect.logInfo(
          `cold start to suspension and stop: ${first} ms; restart to result and stop: ${second} ms`
        )
      }))

    it.effect("a process killed while its turn is suspended: the next process finishes it without sending again", () =>
      Effect.gen(function*() {
        const dir = yield* directory
        const messageId = "m-killed-suspended"
        const remote = yield* remoteOn(dir)

        const first = yield* spawnWorker(dir, messageId)
        yield* until(Effect.map(remote.attempts(messageId), (n) => n === 1), "the prompt to be sent")
        // Past the activity: its result is recorded and the workflow waits on the deferred.
        yield* Effect.sleep("500 millis")
        yield* first.kill({ killSignal: "SIGKILL" })
        assert.isFalse(yield* logged(dir, "result"))

        // The remote ends the turn while the process is down.
        yield* remote.finish(messageId, "finished while down")
        const second = yield* spawnWorker(dir, messageId)
        const [, took] = yield* timed(until(logged(dir, "result:finished while down"), "the second process's result"))
        assert.strictEqual(yield* second.exitCode, 0)
        assert.strictEqual(yield* remote.attempts(messageId), 1)
        yield* Effect.logInfo(
          `restart after SIGKILL to result: ${took} ms; worker log: ${Arr.join(yield* workerLog(dir), ", ")}`
        )
      }))

    it.effect("a process killed inside the submit activity sends the prompt again: the remote's own check is what stops a second insert", () =>
      Effect.gen(function*() {
        const dir = yield* directory
        const path = yield* Path.Path
        const messageId = "m-killed-in-activity"
        const remote = yield* remoteOn(dir)
        const marker = path.join(dir, "submitted")

        // The first process stops after the remote took the prompt, before the activity's result is recorded.
        const first = yield* spawnWorker(dir, messageId, { SPIKE_HANG_AFTER_SUBMIT: marker, SPIKE_NAME: "first" })
        yield* until(exists(marker), "the prompt to be sent")
        yield* first.kill({ killSignal: "SIGKILL" })

        yield* remote.finish(messageId, "answer")
        const second = yield* spawnWorker(dir, messageId, { SPIKE_NAME: "second" })
        yield* until(logged(dir, "result:answer"), "the second process's result")
        assert.strictEqual(yield* second.exitCode, 0)
        // The engine ran the activity twice. One insert, because the remote deduplicates by message id.
        assert.deepStrictEqual(yield* remote.senders(messageId), ["first", "second"])
      }))

    it.effect(
      "two processes on one database: the second runs the first one's unfinished activity as well",
      () =>
        Effect.gen(function*() {
          const dir = yield* directory
          const path = yield* Path.Path
          const remote = yield* remoteOn(dir)

          // Process A is inside its activity and stays up, as an lacp waiting for Letta's answer does.
          const marker = path.join(dir, "submitted")
          yield* spawnWorker(dir, "m-a", { SPIKE_NAME: "A", SPIKE_HANG_AFTER_SUBMIT: marker })
          yield* until(exists(marker), "A's prompt")
          assert.deepStrictEqual(yield* remote.senders("m-a"), ["A"])

          // Process B (a second editor window) starts on the same file with a turn of its own.
          yield* spawnWorker(dir, "m-b", { SPIKE_NAME: "B" })
          yield* until(Effect.map(remote.attempts("m-b"), (n) => n >= 1), "B's prompt")
          yield* Effect.sleep("2 seconds")
          // Both processes have the default runner address, so B takes every shard A holds, resets
          // their messages at startup, and runs A's activity too while A is still in it.
          assert.deepStrictEqual(yield* remote.senders("m-a"), ["A", "B"])
        }),
      120_000
    )

    it.effect("#9357: what a run acquired before it suspended is released when the turn completes", () =>
      Effect.gen(function*() {
        const dir = yield* directory
        const Gate = DurableDeferred.make("gate")
        const Scoped = Workflow.make("Scoped", { payload: {}, idempotencyKey: () => "one" })
        const state = (executionId: string, tag: "Suspended" | "Complete") =>
          Scoped.poll(executionId).pipe(Effect.map(Option.exists((result) => result._tag === tag)))
        const acquired: Array<number> = []
        const released: Array<number> = []
        const ScopedLive = Scoped.toLayer(() =>
          Effect.gen(function*() {
            const run = acquired.length + 1
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                acquired.push(run)
              }),
              () =>
                Effect.sync(() => {
                  released.push(run)
                })
            ).pipe(Workflow.provideScope)
            yield* DurableDeferred.await(Gate)
          })
        )
        yield* started(Layer.provideMerge(ScopedLive, engineLayer(dir)))(Effect.gen(function*() {
          const executionId = yield* Scoped.execute({}, { discard: true })
          yield* until(state(executionId, "Suspended"), "the workflow to suspend")
          assert.deepStrictEqual({ acquired, released }, { acquired: [1], released: [] })
          yield* DurableDeferred.succeed(Gate, {
            token: DurableDeferred.tokenFromExecutionId(Gate, { workflow: Scoped, executionId }),
            value: undefined
          })
          yield* until(state(executionId, "Complete"), "the workflow to complete")
          // The body ran twice (a resumed workflow replays from the top) and both runs' resources are gone.
          assert.deepStrictEqual(
            { acquired, released: Arr.sort(released, Num.Order) },
            { acquired: [1, 2], released: [1, 2] }
          )
        }))
      }))

    it.effect("#9442: twenty cold starts, each stopped at once, none stalls", () =>
      Effect.gen(function*() {
        const dir = yield* directory
        const times: Array<number> = []
        for (const _ of Arr.range(1, 20)) {
          const [, took] = yield* timed(started(layer(dir))(Effect.void))
          times.push(took)
        }
        yield* Effect.logInfo(`start and stop, ms: ${Arr.join(Arr.map(times, String), " ")}`)
        // The stall of #9442 was about 10 seconds.
        assert.isBelow(Arr.reduce(times, 0, Num.max), 2000)
      }))
  }
)
