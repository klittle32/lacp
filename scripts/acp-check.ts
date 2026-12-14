/**
 * `npm run acp:check`: prints how `src/acp/V2.ts` differs from the upstream ACP
 * v2 JSON Schema vendored under `schemas/acp/v2/`. It reports and exits 0: lacp
 * implements a subset on purpose. See docs/development/acp-schema-review.md.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect } from "effect"
import { checkVendored } from "./acp-schema-diff.ts"

checkVendored.pipe(
  Effect.flatMap(Console.log),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain
)
