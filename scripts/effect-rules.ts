/**
 * The Effect-native rules of the installed `@effect/tsgo`, read from the preset it ships. Nothing
 * in this project keeps its own copy of that list for the lock: a newer `@effect/tsgo` brings its
 * new rules to `.oxlintrc.json` (which extends the preset) and to `check-rules`.
 */
import { Array as Arr, Effect, FileSystem, Path, pipe, Record as Rec, Schema, String as Str } from "effect"

export const PRESET = "node_modules/@effect/tsgo/oxlint-presets/effect-native.json"

/** Rules that are never silenced inline but live in another preset. */
const ALSO_NATIVE = ["try-catch-in-effect-gen"]

const Preset = Schema.fromJsonString(Schema.Struct({ rules: Schema.Record(Schema.String, Schema.Unknown) }))

/**
 * One key for the three spellings of a rule: `effecttsgo/global-json` in oxlint, `globalJson` in
 * `tsconfig.json`, `globalJson:off` in an `@effect-diagnostics` comment.
 */
export const ruleKey = (name: string): string =>
  pipe(
    name,
    Str.split(":"),
    Arr.headNonEmpty,
    Str.replace(/^effecttsgo\//, ""),
    Str.replaceAll("-", ""),
    Str.toLowerCase
  )

/** Rule names without the plugin prefix, for example `global-json`. */
export const nativeRules = Effect.fn("nativeRules")(function*(root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const preset = yield* Schema.decodeEffect(Preset)(yield* fs.readFileString(path.join(root, PRESET)))
  return pipe(Rec.keys(preset.rules), Arr.map(Str.replace(/^effecttsgo\//, "")), Arr.appendAll(ALSO_NATIVE))
})
