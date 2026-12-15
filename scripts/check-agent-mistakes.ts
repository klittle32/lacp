/**
 * Fails the build on agent mistake classes: invented Letta strings, missing
 * finding-9 source pins, and one-way additive test sprawl on a branch.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Array as Arr, Console, DateTime, Effect, FileSystem, Path, Schema, Stream, String as Str } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import {
  ADDITIVE_TEST_ALLOWLIST,
  additiveOnlyTestProblems,
  inventedLettaMessageProblems,
  isSrcFile,
  isTestFile,
  parseNameStatus,
  siblingTestSprawlProblems,
  SOURCE_PINS,
  sourcePinProblems
} from "./agent-mistakes.ts"

class AgentMistakeGateFailed
  extends Schema.TaggedError<AgentMistakeGateFailed, { readonly brand: unique symbol }>()("AgentMistakeGateFailed", {
    count: Schema.Finite
  })
{}

const SKIP = new Set(["node_modules", "dist", ".git", ".repos", "coverage"])

const walkTests = (directory: string): Effect.Effect<Array<string>, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const found: Array<string> = []
    for (const entry of yield* fs.readDirectoryEntries(directory)) {
      if (SKIP.has(entry.name)) continue
      const full = path.join(directory, entry.name)
      if (entry.type === "Directory") found.push(...yield* walkTests(full))
      else if (entry.type === "File" && Str.endsWith(entry.name, ".test.ts")) found.push(full)
    }
    return found
  }).pipe(Effect.orDie)

const utcDay = Effect.map(DateTime.now, (now) => Str.slice(DateTime.formatIso(now), 0, 10))

const gitOutput = (root: string, args: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(
      ChildProcess.make("git", args, {
        cwd: root,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe"
      })
    )
    const [stdout, code] = yield* Effect.all([
      handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
      handle.exitCode
    ], { concurrency: 2 })
    return { stdout, code }
  }).pipe(Effect.scoped)

const program = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const script = yield* path.fromFileUrl(new URL(import.meta.url))
  const root = path.dirname(path.dirname(script))
  const today = yield* utcDay
  const problems: Array<string> = []

  const testFiles = yield* walkTests(path.join(root, "test"))
  for (const file of testFiles) {
    const relative = Arr.join(Str.split(path.relative(root, file), path.sep), "/")
    const text = yield* fs.readFileString(file)
    for (const problem of inventedLettaMessageProblems(text, today)) {
      problems.push(`${relative}:${problem.line}: ${problem.message}`)
    }
  }

  const pinFiles = Arr.dedupe(Arr.map(SOURCE_PINS, (pin) => pin.file))
  for (const relative of pinFiles) {
    const text = yield* fs.readFileString(path.join(root, relative))
    for (const problem of sourcePinProblems(relative, text)) {
      problems.push(`${relative}:${problem.line}: ${problem.message}`)
    }
  }

  const baseProbe = yield* gitOutput(root, ["rev-parse", "--verify", "origin/main"]).pipe(
    Effect.orElseSucceed(() => ({ stdout: "", code: 1 }))
  )
  if (baseProbe.code === 0) {
    const diff = yield* gitOutput(root, ["diff", "--name-status", "origin/main...HEAD"]).pipe(
      Effect.orElseSucceed(() => ({ stdout: "", code: 1 }))
    )
    if (diff.code === 0) {
      const { added, modified } = parseNameStatus(diff.stdout)
      const addedTests = Arr.filter(added, isTestFile)
      const modifiedTests = Arr.filter(modified, isTestFile)
      const srcChanged = Arr.some(added, isSrcFile) || Arr.some(modified, isSrcFile)
      const existingOnBase = Arr.map(
        testFiles,
        (file) => Arr.join(Str.split(path.relative(root, file), path.sep), "/")
      )
      problems.push(...siblingTestSprawlProblems(existingOnBase, addedTests))
      problems.push(
        ...additiveOnlyTestProblems({
          srcChanged,
          addedTestFiles: addedTests,
          modifiedExistingTestFiles: modifiedTests,
          allowlistedAdds: ADDITIVE_TEST_ALLOWLIST
        })
      )
    }
  }

  if (problems.length > 0) {
    yield* Console.error(Arr.join(problems, "\n"))
    return yield* new AgentMistakeGateFailed({ count: problems.length })
  }
  return undefined
}).pipe(Effect.provide(NodeServices.layer))

NodeRuntime.runMain(program)
