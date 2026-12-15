/**
 * A Model Context Protocol client connection: initialization, tool discovery
 * (with pagination and `list_changed`), and tool calls.
 */
import {
  Array as Arr,
  type Duration,
  Effect,
  Equal,
  Fiber,
  Option,
  pipe,
  PubSub,
  Queue,
  Ref,
  Schedule,
  type Scope,
  Stream,
  String as Str
} from "effect"
import type { HttpClient } from "effect/http"
import { Path } from "effect/Path"
import type { ChildProcessSpawner } from "effect/process"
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
  /** Each changed, complete tool list after `notifications/tools/list_changed`. */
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

/** Connects to one MCP server inside the current scope. */
export const connect = Effect.fnUntraced(function*(server: McpServerConfig, options: ConnectOptions): Effect.fn.Return<
  McpConnection,
  McpError,
  Scope.Scope | Path | ChildProcessSpawner.ChildProcessSpawner | HttpClient.HttpClient
> {
  const failure = (message: string) => new McpError({ server: server.name, message })
  const path = yield* Path
  const roots = yield* Effect.forEach(options.roots, (root) =>
    path.toFileUrl(root).pipe(
      Effect.map((url) => ({ uri: url.href, root })),
      Effect.mapError(() => failure("Invalid workspace root"))
    ))
  const cwd = options.roots[0] ?? "/"
  const opened = server._tag === "Stdio" ? yield* Transports.stdio(server, cwd) : yield* Transports.http(server)
  const peer = yield* makePeer({ cancelMethod: McpCancelled.name, label: `mcp:${server.name}` }).pipe(
    Effect.provideService(Transport, opened.transport)
  )
  const invalidations = yield* Queue.sliding<void>(1)
  const tools = yield* Ref.make<ReadonlyArray<Mcp.Tool>>([])
  const changes = yield* PubSub.unbounded<ReadonlyArray<Mcp.Tool>>()
  yield* Effect.addFinalizer(() => PubSub.shutdown(changes))

  // Start from the first page on every attempt. A partial catalog must never replace a complete one.
  const listAll = Stream.paginate<{ params: typeof Mcp.ListToolsParams.Type; page: number }, Mcp.Tool, McpError>(
    { params: {}, page: 1 },
    Effect.fnUntraced(function*({ params, page }) {
      const result = yield* peer.request(Mcp.ListTools, params, { timeout: "30 seconds" }).pipe(
        Effect.mapError((error) => failure(`tools/list failed: ${error.message}`))
      )
      const cursor = result.nextCursor
      if (cursor === undefined || cursor === "") return [result.tools, Option.none()] as const
      if (page === MAX_PAGES) return yield* failure(`tools/list exceeds ${MAX_PAGES} pages`)
      return [result.tools, Option.some({ params: { cursor }, page: page + 1 })] as const
    })
  ).pipe(Stream.runCollect)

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
        roots: Arr.map(roots, ({ root, uri }) => ({
          uri,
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
    // The peer already records the complete notification when raw capture is enabled.
    Method.handleNotification(Mcp.LogMessage, () => Effect.logDebug(`[mcp:${server.name}] notifications/message`))
  ])
  const serving = yield* Effect.forkScoped(peer.serve(dispatcher))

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
  // Keep the consumed invalidation until a full listing succeeds. Changes
  // arriving during a retry stay queued for one more serialized refresh.
  const refreshUntilCurrent = refresh.pipe(
    Effect.tapError((error) => Effect.logWarning(`MCP server ${server.name}: ${error.message}`)),
    Effect.retry(Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")]))
  )
  // Serving ends with the connection. No change can arrive after it, and no listing can succeed.
  yield* Queue.take(invalidations).pipe(
    Effect.andThen(refreshUntilCurrent),
    Effect.forever,
    Effect.raceFirst(Fiber.join(serving)),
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
