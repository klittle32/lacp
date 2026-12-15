/**
 * Newline-delimited transport for JSON-RPC.
 *
 * stdout is the protocol channel, so a single writer fiber owns it: concurrent
 * senders enqueue whole lines and can never interleave partial writes.
 */
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Queue, Schema, Stream, String as Str } from "effect"
import { Stdio } from "effect/Stdio"

export class TransportClosed
  extends Schema.TaggedError<TransportClosed, { readonly brand: unique symbol }>()("TransportClosed", {})
{}

interface Write {
  readonly line: string
  readonly written: Deferred.Deferred<void>
}

export class Transport extends Context.Service<Transport, {
  /** Incoming non-empty lines, without the trailing newline. Ends on EOF. */
  readonly incoming: Stream.Stream<string>
  /** Completes on output failure or expiry of the transport's shared drain deadline. */
  readonly stopped?: Effect.Effect<void>
  /** Sends a complete line. ACP stdio waits for the sink to consume it, not for remote receipt. */
  send(line: string): Effect.Effect<void, TransportClosed>
}>()("lacp/jsonrpc/Transport") {
  static readonly drainTimeout = "1 second"

  /** A queue can reject both a new offer and one already waiting for space. */
  static readonly checkOffer = (accepted: boolean) => accepted ? Effect.void : Effect.fail(new TransportClosed())

  /** The ACP stdio transport: stdin in, stdout out. */
  static readonly layerStdio = Layer.effect(
    Transport,
    Effect.gen(function*() {
      const stdio = yield* Stdio
      const outbox = yield* Queue.bounded<Write, Cause.Done>(64)
      const stopped = yield* Deferred.make<void>()
      // Start the deadline at EOF, even if an earlier scope finalizer itself
      // needs stdout before the transport finalizer can run.
      const draining = yield* Deferred.make<void>()
      const drain = Deferred.succeed(draining, undefined)
      const deadline = Deferred.await(draining).pipe(
        Effect.andThen(Effect.sleep(Transport.drainTimeout)),
        Effect.andThen(Effect.logWarning("Stdio drain deadline reached"))
      )
      // Keep one sink (and its error listener) for the entire connection. Node's
      // stdout sink pulls again after write accepted the previous line and any
      // required drain completed. It does not wait for a remote acknowledgement.
      let current: Write | undefined
      const pull = Effect.gen(function*() {
        if (current !== undefined) {
          yield* Deferred.succeed(current.written, undefined)
          current = undefined
        }
        current = yield* Queue.take(outbox)
        return `${current.line}\n`
      })
      const writer = yield* Stream.fromEffectRepeat(pull).pipe(
        Stream.run(stdio.stdout({ endOnDone: false })),
        Effect.raceFirst(deadline),
        Effect.ensuring(Queue.shutdown(outbox).pipe(Effect.andThen(Deferred.succeed(stopped, undefined)))),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError("stdout writer failed", cause)
        ),
        Effect.forkScoped({ startImmediately: true })
      )
      // On abort, leave interruption to the scoped writer finalizer.
      yield* Effect.addFinalizer((exit) =>
        Exit.isSuccess(exit)
          ? Queue.end(outbox).pipe(Effect.andThen(drain), Effect.andThen(Fiber.await(writer)))
          : Effect.void
      )
      const incoming = stdio.stdin.pipe(
        Stream.interruptWhen(Deferred.await(stopped)),
        Stream.decodeText(),
        Stream.splitLines,
        Stream.filter((line) => Str.trim(line).length > 0),
        Stream.catchCause((cause) =>
          Stream.fromEffect(
            Effect.logError("stdin reader failed", cause).pipe(Effect.andThen(Fiber.interrupt(writer)))
          ).pipe(Stream.drain)
        ),
        Stream.ensuring(drain)
      )
      const closed = Deferred.await(stopped).pipe(Effect.andThen(Effect.fail(new TransportClosed())))
      return Transport.of({
        incoming,
        stopped: Deferred.await(stopped),
        send: Effect.fnUntraced(function*(line) {
          const written = yield* Deferred.make<void>()
          yield* Queue.offer(outbox, { line, written }).pipe(Effect.flatMap(Transport.checkOffer))
          yield* Effect.raceFirst(Deferred.await(written), closed)
        })
      })
    })
  )

  /** In memory the output queue is the delivery boundary. */
  static readonly layerQueues = (options: {
    readonly input: Queue.Dequeue<string, Cause.Done>
    readonly output: Queue.Queue<string>
  }) =>
    Layer.succeed(
      Transport,
      Transport.of({
        incoming: Stream.fromQueue(options.input),
        send: (line) => Queue.offer(options.output, line).pipe(Effect.flatMap(Transport.checkOffer))
      })
    )
}
