/**
 * Converts the `mcpServers` of ACP session requests (v1 or v2 shapes) into
 * version-neutral MCP server configs. Entries that do not decode, or use a
 * transport lacp does not speak (SSE, MCP over ACP), are skipped with a warning.
 */
import { Array as Arr, Effect, Option, pipe, Record as Rec, Schema } from "effect"
import type { McpServerConfig } from "../mcp/Config.ts"
import * as V1 from "./V1.ts"
import * as V2 from "./V2.ts"

const record = (pairs: ReadonlyArray<{ readonly name: string; readonly value: string }> | undefined) =>
  pipe(
    pairs ?? [],
    Arr.map((p): [string, string] => [p.name, p.value]),
    Rec.fromEntries
  )

const decodeV1 = Schema.decodeUnknownOption(V1.McpServer)
const decodeV2 = Schema.decodeUnknownOption(V2.McpServer)

type Wire = typeof V1.McpServer.Type | typeof V2.McpServer.Type

const toConfig = (server: Wire): Option.Option<McpServerConfig> => {
  if ("command" in server) {
    return Option.some({
      _tag: "Stdio",
      name: server.name,
      command: server.command,
      args: server.args ?? [],
      env: record(server.env)
    })
  }
  if (server.type === "sse") return Option.none()
  return Option.some({ _tag: "Http", name: server.name, url: server.url, headers: record(server.headers) })
}

/** All a skipped entry is named by. Its other fields may hold credentials (`env`, `headers`). */
const decodeLabel = Schema.decodeUnknownOption(
  Schema.Struct({ name: Schema.optional(Schema.String), type: Schema.optional(Schema.String) })
)

/**
 * Why an entry was skipped, naming its server and transport and nothing else.
 *
 * `acp` is MCP over ACP (unstable in ACP v2). lacp does not advertise
 * `session.mcp.acp`, so a client should not offer one; see "MCP over ACP" in
 * docs/decisions/0002-acp-v2-preview-assessment.md.
 */
export const skipReason = (raw: unknown): string => {
  const label = Option.getOrElse(decodeLabel(raw), () => ({ name: undefined, type: undefined }))
  const server = label.name === undefined ? "an unnamed MCP server" : `MCP server "${label.name}"`
  if (label.type === "acp") {
    return `Skipping ${server}: MCP over ACP (transport "acp") is not supported; lacp connects stdio and http servers`
  }
  if (label.type === "sse") return `Skipping ${server}: the SSE transport is not supported`
  return `Skipping ${server}: ${
    label.type === undefined || label.type === "stdio" || label.type === "http"
      ? "malformed entry"
      : `unknown transport "${label.type}"`
  }`
}

export const fromWire = Effect.fnUntraced(function*(version: 1 | 2, servers: ReadonlyArray<unknown> | undefined) {
  const configs: Array<McpServerConfig> = []
  for (const raw of servers ?? []) {
    const config = Option.flatMap(version === 1 ? decodeV1(raw) : decodeV2(raw), toConfig)
    if (Option.isSome(config)) configs.push(config.value)
    else yield* Effect.logWarning(skipReason(raw))
  }
  return configs
})
