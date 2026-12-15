/** Scoped subprocesses for the Letta end-to-end tests. */
import { assert } from "@effect/vitest"
import { Effect, Schema, Stream, String as Str } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

// Scoped release must also terminate a fixture that ignores the initial signal.
const forceKillAfter = "2 seconds"
const CreatedAgent = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

export const bunAvailable = Effect.gen(function*() {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return (yield* spawner.exitCode(ChildProcess.make("bun", ["--version"], { forceKillAfter }))) === 0
}).pipe(Effect.timeout("5 seconds"), Effect.orElseSucceed(() => false))

/** Letta's offline deterministic backend, or a model endpoint on the local backend. */
export type Backend = { readonly _tag: "Deterministic" } | { readonly _tag: "Model"; readonly lmStudioUrl: string }

/** Runs a fixture that serves HTTP on a free port and prints the port, and returns its origin. */
export const serveFixture = Effect.fnUntraced(function*(script: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  // Acquire the process in the caller's scope before reading a single byte.
  const child = yield* spawner.spawn(ChildProcess.make(process.execPath, [script], {
    forceKillAfter,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit"
  }))
  const port = yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.map(Str.trim),
    Effect.flatMap(
      Schema.decodeEffect(
        Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 65535 }))
      )
    ),
    Effect.timeout("10 seconds")
  )
  return `http://127.0.0.1:${port}`
})

/** Serves the scripted model and returns its base URL. */
export const serveScriptedModel = (script: string) => Effect.map(serveFixture(script), (origin) => `${origin}/v1`)

const runLetta = Effect.fnUntraced(
  function*(letta: string | undefined, env: Record<string, string>, cwd: string, args: ReadonlyArray<string>) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(ChildProcess.make(letta ?? "letta", ["--backend", "local", ...args], {
      cwd,
      env,
      forceKillAfter,
      extendEnv: false,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe"
    }))
    const [stdout, stderr, code] = yield* Effect.all([
      child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      child.exitCode
    ], { concurrency: "unbounded" })
    assert.strictEqual(code, 0, stderr)
    return stdout
  },
  Effect.scoped,
  Effect.timeout("60 seconds")
)

/** Makes an agent with `letta` itself, as a user would: lacp never creates them. */
export const createAgent = Effect.fnUntraced(
  function*(letta: string | undefined, env: Record<string, string>, cwd: string, backend: Backend) {
    const output = yield* runLetta(letta, env, cwd, [
      "agents",
      "create",
      "--name",
      "lacp-e2e",
      ...(backend._tag === "Model" ? ["--model", "lmstudio/mock-model"] : [])
    ])
    return (yield* Schema.decodeEffect(CreatedAgent)(output)).id
  }
)

/**
 * Gives an agent a small context window, so that a few long prompts make
 * Letta Code compact the conversation.
 */
export const setContextWindow = Effect.fnUntraced(function*(
  letta: string | undefined,
  env: Record<string, string>,
  cwd: string,
  agentId: string,
  tokens: number
) {
  const settings = yield* Schema.encodeEffect(
    Schema.fromJsonString(Schema.Struct({ context_window_limit: Schema.Int }))
  )({
    context_window_limit: tokens
  })
  yield* runLetta(letta, env, cwd, ["model", "set", "--agent", agentId, "--model-settings", settings])
})
