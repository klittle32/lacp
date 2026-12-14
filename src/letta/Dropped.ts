/**
 * Telling an answer Letta Code dropped from one that is still on its way.
 *
 * Letta Code's App Server sends no frame over 4 MiB (`WIRE_LIMITS.SCOPE_BYTES`
 * in its source, 0.34.98). An answer that would be larger is dropped where it
 * is sent: no frame comes in its place, nothing is logged, and the request is
 * never answered. A caller that only waits learns nothing until its timeout.
 *
 * The signal used here is a second, small request (`app_server_info`) sent
 * right after the first. Once that one is answered, the App Server is known
 * to be reading and answering, and the first answer is given a little longer
 * (the grace) before it is taken as dropped. On the local backend the App
 * Server computes an answer before it reads the next request, so the first
 * answer is already sent, or already dropped, when the second arrives:
 * measured, a 3.9 MB answer came before the second one every time. On any
 * other backend the App Server asks a remote server for the answer and can
 * answer the second request meanwhile, so the grace is the whole wait there
 * and is longer.
 *
 * Wrong either way costs little: the caller asks again for less, and a late
 * answer to a request that was given up is ignored (see `AppServer.ts`).
 * When the second request is not answered either, the App Server is not
 * answering at all, and the first request ends as it would alone.
 */
import { Duration, Effect, Fiber, Option, Schema } from "effect"
import type { LettaConnection } from "./AppServer.ts"

/** The largest frame Letta Code 0.34.98 sends, for messages about it. */
export const FRAME_LIMIT = "4 MiB"

/** How long an answer may trail the answer to the request sent after it, by backend. */
const GRACE = { local: Duration.seconds(2), other: Duration.seconds(10) } as const

/** The grace for `conn`: `override` when set, otherwise by its backend. */
export const graceOf = (conn: LettaConnection, override: Option.Option<Duration.Duration>): Duration.Duration =>
  Option.getOrElse(override, () => conn.info.backend === "local" ? GRACE.local : GRACE.other)

/** All that is read of the second request's answer: that there is one. */
const Answered = Schema.Struct({ success: Schema.optional(Schema.Boolean) })

/**
 * The answer to `call`, or none when Letta Code most likely dropped it: the
 * request sent after it was answered and `grace` passed. `call` is one
 * `conn.call`; it is interrupted when it is given up.
 */
export const orDropped = <A, E>(
  conn: LettaConnection,
  grace: Duration.Duration,
  call: Effect.Effect<A, E>
): Effect.Effect<Option.Option<A>, E> =>
  Effect.gen(function*() {
    // Started at once, so that its request is on the wire before the second one.
    const first = yield* call.pipe(Effect.forkScoped({ startImmediately: true }))
    const second = conn.call((request_id) => ({ type: "app_server_info", request_id }), Answered).pipe(
      Effect.andThen(Effect.sleep(grace)),
      Effect.as(Option.none<A>()),
      // No answer to this one either: the first request's own end decides.
      Effect.catch(() => Effect.never)
    )
    return yield* Effect.raceFirst(Effect.asSome(Fiber.join(first)), second)
  }).pipe(Effect.scoped)
