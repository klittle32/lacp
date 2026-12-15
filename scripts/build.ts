// Bundles the CLI into one file, dist/main.js, then proves the bundle starts.
//
// A single bundled file starts about 5x faster than tsc's loose output, because Node no longer resolves and
// loads hundreds of modules from node_modules/effect on every launch. Effect ships `@__PURE__` annotations and
// `sideEffects` metadata, so Rolldown tree-shakes it down to what lacp uses. The bundle has no runtime
// dependencies, which is why effect and @effect/platform-node are devDependencies.
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Effect, FileSystem, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { build } from "rolldown"

const program = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const script = yield* path.fromFileUrl(new URL(import.meta.url))
  const root = path.dirname(path.dirname(script))
  const entry = path.join(root, "dist", "main.js")

  yield* fs.remove(path.join(root, "dist"), { recursive: true, force: true })

  // A failed bundle is a defect: the build stops with Rolldown's own report.
  yield* Effect.promise(() =>
    build({
      cwd: root,
      input: path.join(root, "src", "main.ts"),
      platform: "node",
      // Matches `engines.node`, so the bundle keeps syntax every supported Node runs.
      transform: { target: "node22" },
      logLevel: "warn",
      output: {
        file: entry,
        format: "esm",
        sourcemap: true,
        // Stack traces only need file and line; embedding Effect's sources would make the map 5 MB.
        sourcemapExcludeSources: true,
        minify: true,
        // Minifying renames classes and functions; keep their `name` so logs and defects stay readable.
        keepNames: true
      }
    })
  )

  // Windows does not use the executable bit.
  if (process.platform !== "win32") yield* fs.chmod(entry, 0o755)

  // Tests run from src, so this is the one check that the bundle itself loads and runs.
  const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [entry, "--version"], {
    cwd: root,
    stdin: "ignore",
    forceKillAfter: "2 seconds",
    stdout: "inherit",
    stderr: "inherit"
  }))
  const code = yield* handle.exitCode.pipe(Effect.timeout("15 seconds"))
  if (code !== 0) return yield* Effect.die(`the bundle exited with ${code} on --version`)
  // Keep stdin open until we see the actual stdio response. A banner or a
  // log on stdout must fail this check just as it would break an editor.
  const request = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: 2, info: { name: "bundle-test", version: "1" }, capabilities: {} }
  })
  const reply = Schema.fromJsonString(Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: Schema.Literal(1),
    result: Schema.Struct({ protocolVersion: Schema.Literal(2) })
  }))
  const child = yield* spawner.spawn(ChildProcess.make(process.execPath, [entry, "--acp-version", "2"], {
    cwd: root,
    forceKillAfter: "2 seconds",
    extendEnv: false,
    env: {},
    stdin: { stream: Stream.make(new TextEncoder().encode(`${request}\n`)), endOnDone: false },
    stdout: "pipe",
    stderr: "inherit"
  }))
  yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.flatMap(Schema.decodeEffect(reply)),
    Effect.timeout("15 seconds")
  )
  return undefined
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

NodeRuntime.runMain(program)
