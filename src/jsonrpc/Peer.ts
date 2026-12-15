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
 * - application notifications run in arrival order, independently of the reader;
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
  Exit,
  Fiber,
  FiberSet,
  Layer,
  Option,
  Pull,
  Queue,
  Result,
  Schema,
  type Scope,
  Stream
} from "effect"
import * as WireTrace from "../WireTrace.ts"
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
const looksLikeResponse = Schema.is(Schema.Struct({ id: RequestIdSchema, method: Schema.optionalKey(Schema.Never) }))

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

type Register = (task: Effect.Effect<void>) => Effect.Effect<void>
const CurrentResponse = Context.Reference<Register>("lacp/jsonrpc/CurrentResponse", {
  defaultValue: () => (task) => task
})

/**
 * Register during the handler. The peer dispatches the work at most once,
 * after the local sink consumes the successful response or its entire batch.
 * A child registering after handler exit is ignored. Outside a request the
 * caller runs the work directly.
 */
export const afterResponse: Register = (task) => Effect.flatMap(CurrentResponse, (register) => register(task))

/** Builds a peer on the current {@link Transport}; it lives as long as the enclosing scope. */
export const makePeer = Effect.fnUntraced(function*(
  options: PeerOptions = {}
): Effect.fn.Return<PeerShape, never, Transport | Scope.Scope> {
  const cancelMethod = options.cancelMethod ?? CancelRequest.name
  const trace = yield* WireTrace.make
  const label = options.label ?? "acp"
  const transport = yield* Transport
  const fibers = yield* FiberSet.make()
  /** Our outgoing requests awaiting a response; closed once the connection is gone, so later ones fail at once. */
  const pending = yield* Pending.make<RpcError>()
  /** Incoming requests in flight, with the signal that cancels them. */
  const inflight = new Map<string, Deferred.Deferred<void>>()
  let nextId = 0

  // Attach to the exact response object, never a reusable wire ID. Failed
  // or cancelled handlers and abandoned writes have no callbacks to run.
  const followUps = new WeakMap<ResponseMessage, ReadonlyArray<Effect.Effect<void>>>()
  const sent = (message: Outgoing) => Effect.suspend(() => {
    const replies: ReadonlyArray<Message> = "jsonrpc" in message ? [message] : message
    return Effect.forEach(replies, (reply) => {
      if ("method" in reply) return Effect.void
      const tasks = followUps.get(reply)
      if (tasks === undefined) return Effect.void
      followUps.delete(reply)
      return Effect.all(tasks, { discard: true })
    }, { discard: true })
  })

  const encodeLine = Schema.encodeEffect(OutgoingJson)
  const decodeLine = Schema.decodeUnknownEffect(LineJson)
  const decodeMessage = Schema.decodeUnknownResult(Message)
  const decodeCancel = Schema.decodeUnknownResult(CancelRequest.params)

  // Neither the reader nor an interruption finalizer may wait on stdout.
  // Separate FIFO workers keep application notifications ordered even when a
  // handler writes or calls back into the peer. Protocol cancellations and
  // responses still take effect directly in the reader.
  const overflow = yield* Deferred.make<void>()
  const worker = Effect.gen(function*() {
    const jobs = yield* Queue.dropping<Effect.Effect<void>, Cause.Done>(64)
    const fiber = yield* Queue.take(jobs).pipe(
      Effect.flatten,
      Effect.forever({ disableYield: true }),
      Pull.catchDone(() => Effect.void),
      Effect.ensuring(Queue.shutdown(jobs)),
      Effect.forkScoped({ startImmediately: true })
    )
    /** `advisory` names a job that may be skipped when the queue is full. */
    const offer = (job: Effect.Effect<void>, advisory?: string) =>
      Queue.offer(jobs, job).pipe(Effect.flatMap((accepted) => {
        // Wake an idle worker before reading the next message. Only joining
        // the worker at EOF waits for the handler to finish.
        if (accepted) return Queue.flush(jobs)
        // Cancellations and replies no request awaits are advisory. Losing
        // required replies or notifications would desynchronize the peer, so
        // terminate it on capacity overflow.
        return advisory === undefined
          ? Deferred.succeed(overflow, undefined).pipe(Effect.asVoid)
          : Effect.logWarning(`Skipping ${advisory} on a saturated connection`)
      }))
    return { offer, end: Queue.end(jobs), fiber }
  })
  const control = yield* worker
  const notifications = yield* worker
  const workers = [control.fiber, notifications.fiber]
  // A queue can be empty while its last job is still running. End admission
  // to both before joining either. Stdio already started its timer at EOF.
  const drainWorkers = Effect.raceFirst(
    transport.stopped ?? Effect.sleep(Transport.drainTimeout),
    control.end.pipe(Effect.andThen(notifications.end), Effect.andThen(Fiber.joinAll(workers)))
  ).pipe(Effect.asVoid)

  const sendLine = (message: Outgoing) =>
    encodeLine(message).pipe(
      Effect.tap((line) => trace(`${label} ->`, line)),
      Effect.flatMap((line) => transport.send(line)),
      Effect.mapError((error) =>
        RpcError.internal(
          error._tag === "TransportClosed" ? "Connection closed" : "Failed to encode outgoing JSON-RPC message"
        )
      )
    )

  const write = (message: Outgoing) =>
    sendLine(message).pipe(
      Effect.tap(() => sent(message)),
      Effect.catch((error) => Effect.logError(error.message))
    )

  const answering = (id: RequestId) => (task: Effect.Effect<unknown, RpcError>) => {
    let tasks: Array<Effect.Effect<void>> | undefined = []
    const register: Register = (work) => Effect.sync(() => {
      tasks?.push(work)
    })
    return task.pipe(
      Effect.provideService(CurrentResponse, register),
      Effect.map((result): ResponseMessage => ({ jsonrpc: "2.0", id, result })),
      Effect.onExit((exit) => {
        // Children inherit register. Detach the list on every exit, even if
        // the response will wait for other batch members or a blocked sink.
        const captured = tasks
        tasks = undefined
        if (Exit.isSuccess(exit) && captured !== undefined && captured.length > 0) followUps.set(exit.value, captured)
        return Effect.void
      })
    )
  }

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
        answering(message.id),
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
        Effect.catchCauseIf(Cause.hasInterruptsOnly, () => Effect.succeed(failure(message.id, RpcError.cancelled())))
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
        notifications.offer(
          run(message.params).pipe(
            Effect.catchCause((cause) => Effect.logWarning(`Notification ${message.method} failed`, cause))
          )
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
    trace(`${label} <-`, line).pipe(
      Effect.andThen(decodeLine(line)),
      Effect.matchEffect({
        onFailure: (error) =>
          control.offer(write(failure(null, RpcError.parseError({ reason: error.message }))), "a parse error reply"),
        onSuccess: (json) => {
          if (!Arr.isArray(json)) {
            return classify(dispatcher, json).pipe(
              Effect.flatMap(Option.match({
                onNone: () => Effect.void,
                onSome: (item) => item.pipe(Effect.flatMap(write), FiberSet.run(fibers), Effect.asVoid)
              }))
            )
          }
          if (json.length === 0) {
            return control.offer(
              write(failure(null, RpcError.invalidRequest({ reason: "empty batch" }))),
              "an empty batch reply"
            )
          }
          // A batch: answered by one array holding a response per request.
          return Effect.forEach(json, (raw) => classify(dispatcher, raw)).pipe(
            Effect.map(Arr.getSomes),
            Effect.flatMap((items) =>
              // Later requests (such as session/close) can unblock every earlier
              // request. Limit worker admission separately, never within a batch.
              Effect.all(items, { concurrency: "unbounded" }).pipe(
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
      Effect.flatMap((params) =>
        control.offer(write({ jsonrpc: "2.0", method: cancelMethod, params }), "cancellation")
      ),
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
        sendLine({ jsonrpc: "2.0", id, method: method.name, params: encoded }),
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
        // A draining notification may itself be awaiting a response.
        Effect.ensuring(closePending),
        Effect.andThen(drainWorkers),
        Effect.raceFirst(Deferred.await(overflow).pipe(Effect.andThen(Effect.logError("JSON-RPC worker queue full")))),
        Effect.ensuring(Fiber.interruptAll(workers))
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
