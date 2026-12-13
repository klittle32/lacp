import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Array as Arr, Console, Effect, FileSystem, Path, Schema, String as Str } from "effect"
import { bannedEffectProblems } from "./banned-effect.ts"
import { suppressionProblems } from "./suppressions.ts"

class EffectGateFailed extends Schema.TaggedError<EffectGateFailed, { readonly brand: unique symbol }>()(
  "EffectGateFailed",
  { count: Schema.Finite }
) {}

const CODE = /\.(?:[cm]?ts|tsx|[cm]?js)$/

const SKIP = new Set(["node_modules", "dist", ".git", ".repos", "coverage"])

const walk = (directory: string): Effect.Effect<Array<string>, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const found: Array<string> = []
    for (const entry of yield* fs.readDirectoryEntries(directory)) {
      if (SKIP.has(entry.name)) continue
      const full = path.join(directory, entry.name)
      if (entry.type === "Directory") found.push(...yield* walk(full))
      else if (entry.type === "File" && CODE.test(entry.name)) found.push(full)
    }
    return found
  }).pipe(Effect.orDie)

const program = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const script = yield* path.fromFileUrl(new URL(import.meta.url))
  const root = path.dirname(path.dirname(script))
  const files = yield* walk(root)
  const problems: Array<string> = []
  for (const file of files) {
    const relative = Arr.join(Str.split(path.relative(root, file), path.sep), "/")
    const text = yield* fs.readFileString(file)
    for (const problem of suppressionProblems(text)) {
      problems.push(`${relative}:${problem.line}: ${problem.message}`)
    }
    const fixtureScript = Str.startsWith(relative, "test/fixtures/") && !Str.endsWith(relative, ".ts") &&
      !Str.endsWith(relative, ".tsx")
    if (!fixtureScript) {
      for (const problem of bannedEffectProblems(text, relative)) {
        problems.push(`${relative}:${problem.line}: ${problem.message}`)
      }
    }
  }
  if (problems.length > 0) {
    yield* Console.error(Arr.join(problems, "\n"))
    return yield* new EffectGateFailed({ count: problems.length })
  }
  return undefined
}).pipe(Effect.provide(NodeServices.layer))

NodeRuntime.runMain(program)
