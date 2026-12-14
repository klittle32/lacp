/**
 * A Model Context Protocol client connection: initialization, tool discovery
 * (with pagination and `list_changed`), and tool calls.
 */
import {
  Array as Arr,
  type Duration,
  Effect,
  Equal,
  Option,
  pipe,
  PubSub,
  Queue,
  Ref,
  type Scope,
  Stream,
  String as Str
} from "effect"
import type { HttpClient } from "effect/http"
import type { ChildProcessSpawner } from "effect/process"
import type { RpcError } from "../jsonrpc/JsonRpc.ts"
import * as Method from "../jsonrpc/Method.ts"
import { makePeer, McpCancelled } from "../jsonrpc/Peer.ts"
import { Transport } from "../jsonrpc/Transport.ts"
import { McpError, type McpServerConfig } from "./Config.ts"
import * as Mcp from "./Protocol.ts"
import * as Transports from "./Transports.ts"

export interface McpConnection {
  readonly server: McpServerConfig
  readonly info: Mcp.InitializeResult
  /** The server's current tools. */
  readonly tools: Effect.Effect<ReadonlyArray<Mcp.Tool>>
  /** Every refreshed tool list, after `notifications/tools/list_changed`. */
  readonly changes: Effect.Effect<PubSub.Subscription<ReadonlyArray<Mcp.Tool>>, never, Scope.Scope>
  callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    timeout: Duration.Input
  ): Effect.Effect<Mcp.CallToolResult, McpError>
}

export interface ConnectOptions {
  /** Workspace roots offered through `roots/list` (absolute paths). */
  readonly roots: ReadonlyArray<string>
  readonly clientInfo: { readonly name: string; readonly version: string; readonly title?: string }
  readonly timeout?: Duration.Input
}

const MAX_PAGES = 50

const fileUri = (path: string) =>
  `file://${encodeURI(Str.startsWith(path, "/") ? path : `/${Str.replaceAll(path, "\\", "/")}`)}`

/** Connects to one MCP server inside the current scope. */
export const connect = Effect.fnUntraced(function*(server: McpServerConfig, options: ConnectOptions): Effect.fn.Return<
  McpConnection,
  McpError,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient
> {
  const failure = (message: string) => new McpError({ server: server.name, message })
  const cwd = options.roots[0] ?? "/"
  const opened = server._tag === "Stdio" ? yield* Transports.stdio(server, cwd) : yield* Transports.http(server)
  const peer = yield* makePeer({ cancelMethod: McpCancelled.name, label: `mcp:${server.name}` }).pipe(
    Effect.provideService(Transport, opened.transport)
  )
  const invalidations = yield* Queue.sliding<void>(1)
  const tools = yield* Ref.make<ReadonlyArray<Mcp.Tool>>([])
  const changes = yield* PubSub.unbounded<ReadonlyArray<Mcp.Tool>>()

  /** Every tool, from up to `MAX_PAGES` pages; each request's params carry the cursor of the page before. */
  const listAll = Stream.paginate<typeof Mcp.ListToolsParams.Type, ReadonlyArray<Mcp.Tool>, RpcError>(
    {},
    (params) =>
      peer.request(Mcp.ListTools, params, { timeout: "30 seconds" }).pipe(
        Effect.map((result) =>
          [
            [result.tools],
            Option.fromUndefinedOr(result.nextCursor).pipe(
              Option.filter((cursor) => cursor !== ""),
              Option.map((cursor) => ({ cursor }))
            )
          ] as const
        )
      )
  ).pipe(
    Stream.take(MAX_PAGES),
    Stream.runCollect,
    Effect.mapBoth({
      onSuccess: Arr.flatten,
      onFailure: (error) => failure(`tools/list failed: ${error.message}`)
    })
  )

  const refresh = Effect.gen(function*() {
    const list = yield* listAll
    if (Equal.equals(yield* Ref.get(tools), list)) return
    yield* Ref.set(tools, list)
    yield* PubSub.publish(changes, list)
    yield* Effect.logInfo(`MCP server ${server.name}: ${list.length} tool(s)`)
  })

  const dispatcher = Method.router([
    Method.handle(Mcp.Ping, () => Effect.succeed({})),
    Method.handle(Mcp.ListRoots, () =>
      Effect.succeed({
        roots: Arr.map(options.roots, (root) => ({
          uri: fileUri(root),
          name: pipe(
            root,
            Str.split(/[/\\]/),
            Arr.findLast((part) => part !== ""),
            Option.getOrElse(() => root)
          )
        }))
      })),
    // Invalidate without blocking the peer that serves the replies. One
    // pending signal covers any burst while the current list is in flight.
    Method.handleNotification(Mcp.ToolsListChanged, () => Queue.offer(invalidations, undefined).pipe(Effect.asVoid)),
    Method.handleNotification(
      Mcp.LogMessage,
      (message) =>
        Effect.logDebug(
          `[mcp:${server.name}] ${message.level}: ${typeof message.data === "string" ? message.data : ""}`
        )
    )
  ])
  yield* Effect.forkScoped(peer.serve(dispatcher))

  const info = yield* peer.request(
    Mcp.Initialize,
    {
      protocolVersion: Mcp.LATEST_PROTOCOL_VERSION,
      capabilities: { roots: { listChanged: false } },
      clientInfo: options.clientInfo
    },
    { timeout: options.timeout ?? "30 seconds" }
  ).pipe(Effect.mapError((error) => failure(`initialize failed: ${error.message}`)))
  if (!Arr.contains(Mcp.SUPPORTED_PROTOCOL_VERSIONS, info.protocolVersion)) {
    return yield* failure(`unsupported MCP protocol version ${info.protocolVersion}`)
  }
  yield* opened.initialized(info.protocolVersion)
  yield* peer.notify(Mcp.Initialized, {})
  if (info.capabilities.tools !== undefined) yield* refresh
  yield* Queue.take(invalidations).pipe(
    Effect.andThen(refresh.pipe(Effect.catch((error) => Effect.logWarning(error.message)))),
    Effect.forever,
    Effect.forkScoped
  )

  return {
    server,
    info,
    tools: Ref.get(tools),
    changes: PubSub.subscribe(changes),
    callTool: (name, args, timeout) =>
      peer.request(Mcp.CallTool, { name, arguments: args }, { timeout }).pipe(
        Effect.mapError((error) => failure(error.message))
      )
  } satisfies McpConnection
})
