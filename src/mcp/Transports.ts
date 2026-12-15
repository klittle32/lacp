/**
 * MCP transports, as JSON-RPC {@link Transport}s so the MCP client can reuse
 * the same peer as the ACP connection.
 *
 * - stdio: the server is a child process speaking newline-delimited JSON-RPC.
 * - Streamable HTTP: each message is POSTed; the reply is JSON or an SSE stream.
 *   Server-initiated messages arrive on an optional GET event stream.
 */
import {
  type Cause,
  Effect,
  FiberMap,
  FiberSet,
  Option,
  Queue,
  Result,
  Schema,
  type Scope,
  Stream,
  String as Str
} from "effect"
import { Sse } from "effect/encoding"
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { FailureMessage, LineJson, RequestId, SuccessMessage } from "../jsonrpc/JsonRpc.ts"
import { Transport } from "../jsonrpc/Transport.ts"
import { McpError, type McpServerConfig } from "./Config.ts"

export interface OpenTransport {
  readonly transport: Transport["Service"]
  /** Called once the protocol version is negotiated. */
  readonly initialized: (protocolVersion: string) => Effect.Effect<void>
}

type Stdio = Extract<McpServerConfig, { readonly _tag: "Stdio" }>
type Http = Extract<McpServerConfig, { readonly _tag: "Http" }>

const lines = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(Stream.decodeText(), Stream.splitLines, Stream.filter((line) => Str.trim(line) !== ""))

/** Spawns a stdio MCP server in `cwd`; it is stopped when the scope closes. */
export const stdio = Effect.fnUntraced(function*(config: Stdio, cwd: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const stdin = yield* Queue.unbounded<Uint8Array, Cause.Done>()
  const encoder = new TextEncoder()
  const handle = yield* spawner.spawn(
    ChildProcess.make(config.command, config.args, {
      cwd,
      env: config.env,
      extendEnv: true,
      stdin: { stream: Stream.fromQueue(stdin), endOnDone: true },
      stdout: "pipe",
      stderr: "pipe",
      killSignal: "SIGTERM",
      forceKillAfter: "2 seconds"
    })
  ).pipe(
    Effect.mapError((error) =>
      new McpError({ server: config.name, message: `Failed to start ${config.command}: ${error.message}` })
    )
  )
  yield* lines(handle.stderr).pipe(
    Stream.runForEach((line) => Effect.logDebug(`[mcp:${config.name}] ${line}`)),
    Effect.ignore,
    Effect.forkScoped
  )
  // Close stdin first so the server can exit cleanly before it is killed.
  yield* Effect.addFinalizer(() => Queue.end(stdin))
  const open: OpenTransport = {
    transport: Transport.of({
      incoming: lines(handle.stdout).pipe(
        Stream.catchCause((cause) =>
          Stream.fromEffect(Effect.logDebug(`[mcp:${config.name}] stdout closed`, cause)).pipe(Stream.drain)
        )
      ),
      send: (line) => Queue.offer(stdin, encoder.encode(`${line}\n`)).pipe(Effect.flatMap(Transport.checkOffer))
    }),
    initialized: () => Effect.void
  }
  return open
})

const decodeRequestId = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id: RequestId, method: Schema.String }))
)
const decodeCancel = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  method: Schema.Literal("notifications/cancelled"),
  params: Schema.Struct({ requestId: RequestId })
})))
const decodeLine = Schema.decodeUnknownOption(LineJson)
const absent = Schema.optionalKey(Schema.Never)
const isReply = Schema.is(Schema.Union([
  Schema.Struct({ ...SuccessMessage.fields, method: absent, error: absent }),
  Schema.Struct({ ...FailureMessage.fields, method: absent, result: absent })
]))
const isServerMessage = Schema.is(Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optionalKey(RequestId),
  method: Schema.String,
  error: absent,
  result: absent
}))
const encodeJson = Schema.encodeEffect(LineJson)

/** Connects to a Streamable HTTP MCP endpoint. */
export const http = Effect.fnUntraced(function*(config: Http): Effect.fn.Return<
  OpenTransport,
  never,
  HttpClient.HttpClient | Scope.Scope
> {
  // Even an unread error or 202 body belongs to just this exchange.
  const client = HttpClient.withScope(yield* HttpClient.HttpClient)
  const incoming = yield* Queue.unbounded<string, Cause.Done>()
  const fibers = yield* FiberSet.make()
  const requests = yield* FiberMap.make<RequestId>()
  let sessionId: string | undefined
  let protocolVersion: string | undefined

  const headers = (accept: string) => ({
    ...config.headers,
    accept,
    "mcp-session-id": sessionId,
    "mcp-protocol-version": protocolVersion
  })

  const remember = (response: HttpClientResponse.HttpClientResponse) => {
    const id = response.headers["mcp-session-id"]
    if (id !== undefined && id !== "") sessionId = id
  }

  // The peer is shared by all streams. GET and unrelated POSTs must never
  // resolve another request, even if their payload contains a pending id.
  const eventFor = (id?: RequestId) => ({ data }: { readonly data: string }) => {
    const message = decodeLine(data)
    if (Option.isNone(message)) return Result.failVoid
    if (isServerMessage(message.value)) return Result.succeed({ data, reply: false })
    return id !== undefined && isReply(message.value) && message.value.id === id
      ? Result.succeed({ data, reply: true }) :
      Result.failVoid
  }

  const readEvents = (response: HttpClientResponse.HttpClientResponse, id?: RequestId) =>
    response.stream.pipe(
      Stream.decodeText(),
      Stream.pipeThroughChannel(Sse.decode()),
      Stream.filterMap(eventFor(id)),
      Stream.takeUntil((event) => event.reply),
      Stream.tap(({ data }) => Queue.offer(incoming, data)),
      Stream.runLast
    )

  /** A failed POST of a request still has to answer it, or the caller would wait forever. */
  const failRequest = (line: string, message: string) =>
    Option.match(decodeRequestId(line), {
      onNone: () => Effect.logWarning(`[mcp:${config.name}] ${message}`),
      onSome: ({ id }) =>
        encodeJson({ jsonrpc: "2.0", id, error: { code: -32603, message } }).pipe(
          Effect.flatMap((reply) => Queue.offer(incoming, reply)),
          Effect.ignore
        )
    })

  const post = Effect.fnUntraced(
    function*(line: string) {
      const response = yield* client.execute(
        HttpClientRequest.post(config.url).pipe(
          HttpClientRequest.setHeaders(headers("application/json, text/event-stream")),
          HttpClientRequest.bodyText(line, "application/json")
        )
      )
      remember(response)
      const request = decodeRequestId(line)
      if (response.status >= 400) {
        // Bodies and endpoint URLs may contain credentials. Never echo them.
        yield* failRequest(line, `HTTP ${response.status} from MCP server`)
        return
      }
      if (response.status === 202 || response.status === 204) {
        if (Option.isSome(request)) yield* failRequest(line, "Missing MCP response")
        return
      }
      const type = response.headers["content-type"] ?? ""
      if (Str.includes(type, "text/event-stream")) {
        const last = yield* readEvents(response, Option.getOrUndefined(Option.map(request, (r) => r.id)))
        if (
          Option.isSome(request) && !Option.exists(last, (event) => event.reply)
        ) {
          yield* failRequest(line, "MCP stream ended before its response")
        }
        return
      }
      if (Option.isNone(request)) return
      const body = yield* response.text
      if (!Option.exists(decodeLine(body), (r) => isReply(r) && r.id === request.value.id)) {
        yield* failRequest(line, "Missing or invalid MCP response")
        return
      }
      yield* Queue.offer(incoming, body)
    },
    Effect.scoped,
    (effect, line) => Effect.catch(effect, () => failRequest(line, "MCP HTTP request failed"))
  )

  // The peer sends notifications/cancelled on interruption and timeout.
  // Stop the HTTP read as well, even when the remote ignores cancellation.
  const send = Effect.fnUntraced(function*(line: string) {
    const request = decodeRequestId(line)
    if (Option.isSome(request)) {
      yield* FiberMap.run(requests, request.value.id)(post(line))
      return
    }
    const cancelled = decodeCancel(line)
    if (Option.isSome(cancelled)) yield* FiberMap.remove(requests, cancelled.value.params.requestId)
    yield* FiberSet.run(fibers)(post(line))
  })

  /** The optional GET stream for server-initiated messages (405 means the server has none). */
  const listen = Effect.gen(function*() {
    const response = yield* client.execute(
      HttpClientRequest.get(config.url).pipe(HttpClientRequest.setHeaders(headers("text/event-stream")))
    )
    if (response.status !== 200) return
    yield* readEvents(response)
  }).pipe(Effect.scoped, Effect.ignore)

  yield* Effect.addFinalizer(() =>
    sessionId === undefined
      ? Effect.void
      : client.execute(HttpClientRequest.delete(config.url).pipe(HttpClientRequest.setHeaders(headers("*/*")))).pipe(
        Effect.scoped,
        Effect.timeoutOption("2 seconds"),
        Effect.ignore
      )
  )

  const open: OpenTransport = {
    transport: Transport.of({
      incoming: Stream.fromQueue(incoming),
      send
    }),
    initialized: (version) =>
      Effect.sync(() => {
        protocolVersion = version
      }).pipe(Effect.andThen(listen.pipe(FiberSet.run(fibers))), Effect.asVoid)
  }
  return open
})
