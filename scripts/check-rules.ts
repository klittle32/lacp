/**
 * Fails when this project enforces fewer Effect-native rules than the installed `@effect/tsgo`
 * ships. Run after every `@effect/tsgo` bump (it is part of `lint` and `verify`): a new release
 * can add a rule, and `.oxlintrc.json` picks it up through the preset while `tsconfig.json` does not.
 *
 * It checks two things:
 * - `.oxlintrc.json` extends the `effect-native.json` preset.
 * - every rule of that preset that `tsc` also knows is `"error"` under `diagnosticSeverity` of
 *   the `@effect/language-service` plugin in `tsconfig.json`.
 *
 * It prints the lines to add and changes no file.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Array as Arr, Console, Effect, FileSystem, Path, pipe, Record as Rec, Schema, String as Str } from "effect"
import { nativeRules, PRESET, ruleKey } from "./effect-rules.ts"

class RulesOutOfDate extends Schema.TaggedError<RulesOutOfDate, { readonly brand: unique symbol }>()(
  "RulesOutOfDate",
  { count: Schema.Finite }
) {}

/** The names `tsconfig.json` accepts under `diagnosticSeverity`, shipped with `@effect/tsgo`. */
const SEVERITY_SCHEMA = "node_modules/@effect/tsgo/schema.json"

const SeverityNames = Schema.fromJsonString(Schema.Struct({
  definitions: Schema.Struct({
    effectLanguageServicePluginDiagnosticSeverityDefinition: Schema.Struct({
      properties: Schema.Record(Schema.String, Schema.Unknown)
    })
  })
}))

const Tsconfig = Schema.fromJsonString(Schema.Struct({
  compilerOptions: Schema.Struct({
    plugins: Schema.Array(Schema.Struct({
      name: Schema.optional(Schema.String),
      diagnosticSeverity: Schema.optional(Schema.Record(Schema.String, Schema.Unknown))
    }))
  })
}))

const Oxlintrc = Schema.fromJsonString(Schema.Struct({ extends: Schema.optional(Schema.Array(Schema.String)) }))

const program = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const script = yield* path.fromFileUrl(new URL(import.meta.url))
  const root = path.dirname(path.dirname(script))
  const read = (file: string) => fs.readFileString(path.join(root, file))

  const rules = yield* nativeRules(root)
  const names = yield* Schema.decodeEffect(SeverityNames)(yield* read(SEVERITY_SCHEMA))
  const tsconfig = yield* Schema.decodeEffect(Tsconfig)(yield* read("tsconfig.json"))
  const oxlintrc = yield* Schema.decodeEffect(Oxlintrc)(yield* read(".oxlintrc.json"))

  const nameOf = new Map(pipe(
    Rec.keys(names.definitions.effectLanguageServicePluginDiagnosticSeverityDefinition.properties),
    Arr.map((name) => [ruleKey(name), name] as const)
  ))
  const severities: { [key: string]: unknown } = {}
  for (const plugin of tsconfig.compilerOptions.plugins) {
    if (plugin.name !== "@effect/language-service") continue
    const diagnosticSeverity = plugin.diagnosticSeverity
    if (diagnosticSeverity === undefined) continue
    for (const [key, value] of Rec.toEntries(diagnosticSeverity)) {
      severities[key] = value
    }
  }

  const problems: Array<string> = []
  if (!Arr.some(oxlintrc.extends ?? [], (entry) => Str.endsWith(entry, "oxlint-presets/effect-native.json"))) {
    problems.push(`.oxlintrc.json: "extends" does not list ./${PRESET}`)
  }
  for (const rule of rules) {
    const name = nameOf.get(ruleKey(rule))
    // A rule without a tsc diagnostic of the same name is enforced by oxlint alone.
    if (name !== undefined && severities[name] !== "error") {
      problems.push(`tsconfig.json: add "${name}": "error" under diagnosticSeverity`)
    }
  }
  if (problems.length > 0) {
    yield* Console.error(Arr.join(problems, "\n"))
    return yield* new RulesOutOfDate({ count: problems.length })
  }
  return undefined
}).pipe(Effect.provide(NodeServices.layer))

NodeRuntime.runMain(program)
