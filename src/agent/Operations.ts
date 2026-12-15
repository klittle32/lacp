/**
 * A session's in-flight operations for Letta (bridged MCP tool calls, approval
 * requests), each addressable by Letta's `request_id`.
 *
 * An operation is a fiber that does some work and then answers Letta. It can
 * be stopped by id, and it is told why it was stopped, so that each kind of
 * operation decides what Letta hears in that case. Either the work's result
 * or the stop is handled, never both: once the work has a result, answering
 * with it cannot be interrupted.
 */
import { Effect, Fiber, FiberMap, Option, type Scope } from "effect"

/**
 * Why an operation was stopped before its work finished:
 *
 * - `interrupted`: by {@link interrupt}, for this operation alone;
 * - `replaced`: Letta sent its `request_id` again, and the new operation answers;
 * - `cleared`: with every other operation of its collection ({@link clear});
 * - `closed`: the owning scope (the session's) closed.
 */
export type Stop = "interrupted" | "replaced" | "cleared" | "closed"

export interface Operations {
  /** A replacement that is still awaiting its predecessor belongs to the old generation. */
  generation: number
  clearing: number
  readonly fibers: FiberMap.FiberMap<string, void, never>
  /** Why a fiber is being stopped; one that was not told is stopped by its scope closing. */
  readonly stops: WeakMap<Fiber.Fiber<unknown, unknown>, Stop>
}

/** An empty collection; closing the current scope stops its operations (`closed`). */
export const make: Effect.Effect<Operations, never, Scope.Scope> = Effect.map(
  FiberMap.make<string, void, never>(),
  (fibers): Operations => ({ fibers, stops: new WeakMap(), generation: 0, clearing: 0 })
)

/** Tells a fiber why it is stopped; the first reason stands. */
const mark = (operations: Operations, fiber: Fiber.Fiber<unknown, unknown>, why: Stop) => {
  if (!operations.stops.has(fiber)) operations.stops.set(fiber, why)
}

/** Stops the operation `id`, if it is in flight, and waits until it has ended. */
const stop = (operations: Operations, id: string, why: Stop) =>
  Effect.suspend(() =>
    Option.match(FiberMap.getUnsafe(operations.fibers, id), {
      onNone: () => Effect.void,
      onSome: (fiber) => {
        mark(operations, fiber, why)
        return Fiber.interrupt(fiber)
      }
    })
  )

/**
 * Starts the operation `id`: `work`, then `onDone` with its result. If the
 * operation is stopped first, `onStopped` runs instead, with the reason.
 *
 * An operation still in flight under the same id is stopped first
 * (`replaced`), so one id never has two operations running.
 */
export const run = <A>(
  operations: Operations,
  id: string,
  work: Effect.Effect<A>,
  handlers: {
    readonly onDone: (result: A) => Effect.Effect<void>
    readonly onStopped: (why: Stop) => Effect.Effect<void>
  }
): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (operations.clearing > 0) return handlers.onStopped("cleared")
    const generation = operations.generation
    const run = Effect.uninterruptibleMask((restore) =>
      restore(work).pipe(
        Effect.onInterrupt(() =>
          Effect.withFiber((fiber) => handlers.onStopped(operations.stops.get(fiber) ?? "closed"))
        ),
        Effect.flatMap(handlers.onDone)
      )
    )
    return stop(operations, id, "replaced").pipe(
      Effect.andThen(() => {
        // clear may have interrupted the same predecessor while we waited.
        if (generation !== operations.generation) return handlers.onStopped("cleared")
        return FiberMap.run(operations.fibers, id)(
          Effect.suspend(() => generation === operations.generation ? run : handlers.onStopped("cleared"))
        ).pipe(Effect.asVoid)
      })
    )
  })

/**
 * Interrupts the operation `id` (`interrupted`) and waits until it has ended,
 * its answer to Letta included. An unknown or finished id is a no-op, as is
 * an operation that already has its result: that one answers as usual.
 */
export const interrupt = (operations: Operations, id: string): Effect.Effect<void> =>
  stop(operations, id, "interrupted")

/** Stops every operation (`cleared`) and waits until they have ended. */
export const clear = (operations: Operations): Effect.Effect<void> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      operations.generation++
      operations.clearing++
      for (const [, fiber] of operations.fibers) mark(operations, fiber, "cleared")
    }),
    () => FiberMap.clear(operations.fibers),
    () => Effect.sync(() => {
      operations.clearing--
    })
  )

/** Whether the operation `id` is in flight. */
export const has = (operations: Operations, id: string): Effect.Effect<boolean> => FiberMap.has(operations.fibers, id)
