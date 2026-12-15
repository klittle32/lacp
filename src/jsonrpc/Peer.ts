/**
 * A bidirectional JSON-RPC 2.0 peer.
 *
 * ACP is symmetric: the client calls the agent (`session/prompt`) while the
 * agent calls the client (`session/request_permission`) on the same stream.
 * This peer serves incoming requests through a {@link Dispatcher}, correlates
 * responses to its own outgoing requests, and implements request cancellation
 * in both directions (`$/cancel_request` for ACP, `notifications/cancelled` for
 * MCP, which reuses this peer for its connections).
 *
 * Ordering guarantees:
 * - notifications are handled inline, in arrival order;
 * - requests run concurrently, each in its own fiber;
 * - outgoing messages are written in the order they are produced.
 */
import {
  Array as Arr,
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  FiberSet,
  Layer,
  Option,
  Result,
  Schema,
  type Scope,
  Stream
} from "effect"
import {
  type FailureMessage,
  isNotification,
  isRequest,
  isSuccess,
  LineJson,
  Message,
  type NotificationMessage,
  type Outgoing,
  OutgoingJson,
  type RequestId,
  RequestId as RequestIdSchema,
  type RequestMessage,
  type ResponseMessage,
  RpcError
} from "./JsonRpc.ts"
import { type Dispatcher, notification, type NotificationMethod, type RequestMethod } from "./Method.ts"
import * as Pending from "./Pending.ts"
import { Transport } from "./Transport.ts"

const CancelParams = Schema.Struct({ requestId: RequestIdSchema, reason: Schema.optionalKey(Schema.String) })

// A broken response can still identify its waiter. Never claim a request in the opposite direction.
const responseFields = { id: RequestIdSchema, method: Schema.optionalKey(Schema.Never) }
const looksLikeResponse = Schema.is(Schema.Union([
  Schema.Struct({ ...responseFields, result: Schema.Unknown }),
  Schema.Struct({ ...responseFields, error: Schema.Unknown })
]))

/** `$/cancel_request`: ACP's protocol-level cancellation, valid in both directions. */
const CancelRequest = notification("$/cancel_request", CancelParams)

/** `notifications/cancelled`: MCP's cancellation notification. */
export const McpCancelled = notification("notifications/cancelled", CancelParams)

export interface RequestOptions {
  readonly timeout?: Duration.Input | undefined
}

export interface PeerOptions {
  /** The cancellation notification of the protocol spoken (default: ACP's `$/cancel_request`). */
  readonly cancelMethod?: string | undefined
  /** A label for trace logs. */
  readonly label?: string | undefined
}

export interface PeerShape {
  /** Sends a request to the remote peer and decodes its result. */
  request<P, PI, A, AI>(
    method: RequestMethod<P, PI, A, AI>,
    params: P,
    options?: RequestOptions
  ): Effect.Effect<A, RpcError>
  /** Sends a notification to the remote peer. */
  notify<P, PI>(method: NotificationMethod<P, PI>, params: P): Effect.Effect<void>
  /** Serves incoming messages until the transport reaches end of input. */
  serve(dispatcher: Dispatcher): Effect.Effect<void>
}

/** Builds a peer on the current {@link Transport}; it lives as long as the enclosing scope. */
export const makePeer = Effect.fnUntraced(function*(
  options: PeerOptions = {}
): Effect.fn.Return<PeerShape, never, Transport | Scope.Scope> {
  const cancelMethod = options.cancelMethod ?? CancelRequest.name
  const label = options.label ?? "acp"
  const transport = yield* Transport
  const fibers = yield* FiberSet.make()
  /** Our outgoing requests awaiting a response; closed once the connection is gone, so later ones fail at once. */
  const pending = yield* Pending.make<RpcError>()
  /** Incoming requests in flight, with the signal that cancels them. */
  const inflight = new Map<string, Deferred.Deferred<void>>()
  let nextId = 0

  const encodeLine = Schema.encodeEffect(OutgoingJson)
  const decodeLine = Schema.decodeUnknownEffect(LineJson)
  const decodeMessage = Schema.decodeUnknownResult(Message)
  const decodeCancel = Schema.decodeUnknownResult(CancelRequest.params)

  const write = (message: Outgoing) =>
    encodeLine(message).pipe(
      Effect.tap((line) => Effect.logTrace(`${label} ->`, line)),
      Effect.flatMap((line) => transport.send(line)),
      Effect.catch((error) => Effect.logError("Failed to encode outgoing JSON-RPC message", error.message))
    )

  const failure = (id: RequestId, error: RpcError): FailureMessage => ({
    jsonrpc: "2.0",
    id,
    error: error.toErrorObject()
  })

  // Reserve in arrival order so a later cancellation in the same batch
  // sees its target. Only the returned effect runs in a handler fiber.
  const prepare = (dispatcher: Dispatcher, message: RequestMessage): Effect.Effect<ResponseMessage> => {
    const key = idKey(message.id)
    if (inflight.has(key)) {
      return Effect.succeed(failure(message.id, RpcError.invalidRequest({ reason: "duplicate request id" })))
    }
    const handler = dispatcher.request(message.method)
    if (Option.isNone(handler)) {
      return Effect.succeed(failure(message.id, RpcError.methodNotFound(message.method)))
    }
    const cancel = Deferred.makeUnsafe<void>()
    inflight.set(key, cancel)
    return Effect.gen(function*() {
      if (yield* Deferred.isDone(cancel)) return failure(message.id, RpcError.cancelled())
      const run: Effect.Effect<ResponseMessage> = Effect.suspend(() => handler.value(message.params)).pipe(
        Effect.map((result): ResponseMessage => ({ jsonrpc: "2.0", id: message.id, result })),
        // Interruption (shutdown) propagates and produces no response.
        Effect.catch((error) => Effect.succeed(failure(message.id, error))),
        Effect.catchDefect((defect) =>
          Effect.logError(`JSON-RPC handler for ${message.method} died`, defect).pipe(
            Effect.as(failure(message.id, RpcError.internal("Internal error")))
          )
        )
      )
      return yield* run.pipe(
        Effect.raceFirst(Deferred.await(cancel).pipe(Effect.as(failure(message.id, RpcError.cancelled())))),
        // A handler may interrupt itself. Isolate that cancellation so the rest of the batch runs
        // and releases its reservations. External interruption of this worker still propagates.
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.succeed(failure(message.id, RpcError.cancelled()))
            : Effect.failCause(cause)
        )
      )
    }).pipe(Effect.ensuring(Effect.sync(() => inflight.delete(key))))
  }

  const handleNotification = (dispatcher: Dispatcher, message: NotificationMessage): Effect.Effect<void> => {
    if (message.method === cancelMethod) {
      return Result.match(decodeCancel(message.params), {
        onFailure: () => Effect.logWarning(`Ignoring malformed ${cancelMethod}`),
        onSuccess: ({ requestId }) => {
          const signal = inflight.get(idKey(requestId))
          return signal === undefined ? Effect.void : Deferred.succeed(signal, undefined).pipe(Effect.asVoid)
        }
      })
    }
    return Option.match(dispatcher.notification(message.method), {
      // Unknown notifications are ignored, as JSON-RPC requires.
      onNone: () => Effect.logDebug(`Ignoring unknown notification ${message.method}`),
      onSome: (run) =>
        run(message.params).pipe(
          Effect.catchCause((cause) => Effect.logWarning(`Notification ${message.method} failed`, cause))
        )
    })
  }

  const handleResponse = (message: ResponseMessage): Effect.Effect<void> => {
    const key = idKey(message.id)
    const answer = isSuccess(message)
      ? pending.succeed(key, message.result)
      : pending.fail(key, RpcError.of(message.error.code, message.error.message, message.error.data))
    return answer.pipe(
      Effect.flatMap((answered) =>
        answered ? Effect.void : Effect.logWarning("Received a response for an unknown request id", message.id)
      )
    )
  }

  /**
   * Handles one decoded JSON value. Requests are returned (not executed) so the
   * caller decides whether they answer individually or as part of a batch.
   */
  const classify = (
    dispatcher: Dispatcher,
    raw: unknown
  ): Effect.Effect<Option.Option<Effect.Effect<ResponseMessage>>> =>
    Result.match(decodeMessage(raw), {
      onFailure: () => {
        const invalid = () => Option.some(Effect.succeed(failure(idOf(raw), RpcError.invalidRequest())))
        if (!looksLikeResponse(raw)) return Effect.succeed(invalid())
        return pending.fail(idKey(raw.id), RpcError.internal("Invalid JSON-RPC response")).pipe(
          Effect.map((handled) => handled ? Option.none() : invalid())
        )
      },
      onSuccess: (message) => {
        if (isRequest(message)) return Effect.sync(() => Option.some(prepare(dispatcher, message)))
        if (isNotification(message)) return handleNotification(dispatcher, message).pipe(Effect.as(Option.none()))
        return handleResponse(message).pipe(Effect.as(Option.none()))
      }
    })

  const handleLine = (dispatcher: Dispatcher, line: string): Effect.Effect<void> =>
    Effect.logTrace(`${label} <-`, line).pipe(
      Effect.andThen(decodeLine(line)),
      Effect.matchEffect({
        onFailure: (error) => write(failure(null, RpcError.parseError({ reason: error.message }))),
        onSuccess: (json) => {
          if (!Arr.isArray(json)) {
            return classify(dispatcher, json).pipe(
              Effect.flatMap(Option.match({
                onNone: () => Effect.void,
                onSome: (item) => item.pipe(Effect.flatMap(write), FiberSet.run(fibers), Effect.asVoid)
              }))
            )
          }
          if (json.length === 0) return write(failure(null, RpcError.invalidRequest({ reason: "empty batch" })))
          // A batch: answered by one array holding a response per request.
          return Effect.forEach(json, (raw) => classify(dispatcher, raw)).pipe(
            Effect.map(Arr.getSomes),
            Effect.flatMap((items) =>
              Effect.all(items, { concurrency: 16 }).pipe(
                Effect.flatMap((responses) => Arr.isReadonlyArrayNonEmpty(responses) ? write(responses) : Effect.void),
                FiberSet.run(fibers),
                Effect.asVoid
              )
            )
          )
        }
      })
    )

  const closePending = pending.close(RpcError.internal("Connection closed"))

  yield* Effect.addFinalizer(() => closePending)

  const sendCancel = (id: number) =>
    Schema.encodeEffect(CancelRequest.params)({ requestId: id }).pipe(
      Effect.flatMap((params) => write({ jsonrpc: "2.0", method: cancelMethod, params })),
      Effect.ignore
    )

  const peer: PeerShape = {
    request: Effect.fnUntraced(function*<P, PI, A, AI>(
      method: RequestMethod<P, PI, A, AI>,
      params: P,
      requestOptions?: RequestOptions
    ): Effect.fn.Return<A, RpcError> {
      const encoded = yield* Schema.encodeEffect(method.params)(params).pipe(
        Effect.mapError((error) =>
          RpcError.internal(`Failed to encode params for ${method.name}`, { reason: error.message })
        )
      )
      const id = nextId++
      // A timeout interrupts the wait, which tells the other side to stop, as an interrupted caller does.
      const raw = yield* pending.request(
        idKey(id),
        write({ jsonrpc: "2.0", id, method: method.name, params: encoded }),
        { onInterrupt: sendCancel(id) }
      ).pipe(
        Effect.timeoutOrElse({
          duration: requestOptions?.timeout ?? Duration.infinity,
          orElse: () => Effect.fail(RpcError.internal(`Request timed out: ${method.name}`))
        })
      )
      return yield* Schema.decodeUnknownEffect(method.result)(raw).pipe(
        Effect.mapError((error) => RpcError.internal(`Invalid result for ${method.name}`, { reason: error.message }))
      )
    }),
    notify: (method, params) =>
      Schema.encodeEffect(method.params)(params).pipe(
        Effect.flatMap((encoded) => write({ jsonrpc: "2.0", method: method.name, params: encoded })),
        Effect.catch((error) => Effect.logError(`Failed to encode notification ${method.name}`, error.message))
      ),
    serve: (dispatcher) =>
      transport.incoming.pipe(
        Stream.runForEach((line) => handleLine(dispatcher, line)),
        Effect.ensuring(closePending)
      )
  }
  return peer
})

/** The ACP connection's peer (on the stdio transport). */
export class JsonRpcPeer extends Context.Service<JsonRpcPeer, PeerShape>()("lacp/jsonrpc/JsonRpcPeer") {
  static readonly layer = Layer.effect(JsonRpcPeer, makePeer())
}

const idKey = (id: RequestId): string =>
  typeof id === "string" ? `s:${id}` : typeof id === "number" ? `n:${id}` : "null"

const decodeId = Schema.decodeUnknownOption(Schema.Struct({ id: RequestIdSchema }))

/** Best-effort id recovery for invalid request objects. */
const idOf = (raw: unknown): RequestId => Option.match(decodeId(raw), { onNone: () => null, onSome: ({ id }) => id })
