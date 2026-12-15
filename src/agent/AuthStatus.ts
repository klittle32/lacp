/**
 * Whether the user needs to sign in to Letta before a session can start, and
 * which credential Letta Code uses. Version-neutral: the ACP v2 server reports
 * it as `auth/status` and `auth/status_update`.
 *
 * Everything here is read, never written. lacp holds no credential of its own:
 * the login belongs to the host's Letta Code and is shared with every other
 * Letta Code session on the machine. The sources, in the order they decide:
 *
 * 1. The backend the App Server reports (`app_server_info`): the local
 *    backend needs no Letta login.
 * 2. What Letta said: a request it refused for want of a valid credential
 *    (the failures lacp answers with `-32000`), or a session it started.
 * 3. Which credential Letta Code would use: `LETTA_API_KEY` from the
 *    environment, else the login `letta setup` stored in
 *    `~/.letta/settings.json` or the system keychain. lacp reads whether one
 *    is there, never its value.
 *
 * A configured credential is reported as `authenticated` without being
 * checked: the only check is a request to Letta, and lacp makes none for this.
 * An expired or revoked credential is therefore found at the next session
 * request Letta refuses, not before.
 */
import { Context, Duration, Effect, Fiber, FileSystem, Layer, Match, Option, Path, Ref, SynchronizedRef } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { LacpConfig } from "../Config.ts"
import { Host } from "../Host.ts"
import { LettaAppServer } from "../letta/AppServer.ts"
import * as Login from "../letta/Login.ts"

export type AuthState = "authenticated" | "unauthenticated" | "not_required" | "unknown"

/** A credential Letta Code has, for display. No field holds a secret. */
export interface AuthAccount {
  readonly label: string
  readonly description: string
  readonly active: boolean
}

export interface AuthStatusReport {
  readonly state: AuthState
  readonly accounts: ReadonlyArray<AuthAccount>
}

/** The credential Letta Code would use on this host. */
export type Credential =
  /** `LETTA_API_KEY` from the environment, which Letta Code uses ahead of a stored login. */
  | { readonly _tag: "EnvironmentKey" }
  /** The login `letta setup` stored, where the Letta Code lacp runs reads it. */
  | { readonly _tag: "StoredLogin"; readonly where: "settings" | "keychain" }
  /** None. A Letta server other than Letta Cloud (`selfHosted`) is called without one. */
  | { readonly _tag: "None"; readonly selfHosted: boolean }
  /** lacp cannot see it: the App Server is someone else's, or the login may be in a keychain lacp cannot look in. */
  | { readonly _tag: "Unseen" }

/** What Letta last said about the credential: nothing yet, refused a request for want of one, or started a session. */
export type Evidence = "none" | "refused" | "accepted"

export interface Facts {
  /** The backend in effect (`local` or `api`), once known. */
  readonly backend: Option.Option<string>
  readonly credential: Credential
  readonly evidence: Evidence
}

const accountOf = (credential: Credential): ReadonlyArray<AuthAccount> => {
  switch (credential._tag) {
    case "EnvironmentKey":
      return [{ label: "Letta API key", description: "LETTA_API_KEY from the environment", active: true }]
    case "StoredLogin":
      return [{
        label: "Letta login",
        description: credential.where === "settings"
          ? "Stored by `letta setup` in ~/.letta/settings.json"
          : "Stored by `letta setup` in the system keychain",
        active: true
      }]
    default:
      return []
  }
}

/** The status the facts support. */
export const resolve = (facts: Facts): AuthStatusReport => {
  const { backend, credential, evidence } = facts
  if (Option.contains(backend, "local")) return { state: "not_required", accounts: [] }
  // Letta refused it: missing, expired or invalid. This holds whatever the backend is called.
  if (evidence === "refused") return { state: "unauthenticated", accounts: accountOf(credential) }
  // Not known yet (the App Server has not started), or a backend this lacp does not know.
  if (!Option.contains(backend, "api")) return { state: "unknown", accounts: [] }
  const started = evidence === "accepted"
  return Match.value(credential).pipe(
    Match.tagsExhaustive({
      EnvironmentKey: (has): AuthStatusReport => ({ state: "authenticated", accounts: accountOf(has) }),
      StoredLogin: (has): AuthStatusReport => ({ state: "authenticated", accounts: accountOf(has) }),
      // Letta Code refuses to call Letta Cloud without a credential. It calls any other
      // server without one, and only that server knows whether it wants one. A session
      // Letta started outranks what lacp found: on Letta Cloud it had a credential after all.
      None: ({ selfHosted }): AuthStatusReport => ({
        state: started
          ? (selfHosted ? "not_required" : "authenticated")
          : (selfHosted ? "unknown" : "unauthenticated"),
        accounts: []
      }),
      Unseen: (): AuthStatusReport => ({ state: started ? "authenticated" : "unknown", accounts: [] })
    })
  )
}

const keyOf = (credential: Credential): string =>
  credential._tag === "StoredLogin"
    ? `${credential._tag}:${credential.where}`
    : credential._tag === "None"
    ? `${credential._tag}:${credential.selfHosted}`
    : credential._tag

type Observation =
  | { readonly _tag: "Nothing" }
  | { readonly _tag: "Accepted" }
  | { readonly _tag: "Refused"; readonly key: string; readonly ticket: number }

const observations = (last: Observation, epoch = 0) => ({ last, epoch, issued: 0, pending: 0 })

type Listener = (
  status: AuthStatusReport,
  isCurrent: () => boolean,
  markPublished: Effect.Effect<void>
) => Effect.Effect<void>

/** How long the status waits for Letta Code: to be found, and for a starting App Server to say which backend it runs. */
const LETTA_WAIT = Duration.seconds(10)

export class AuthStatus extends Context.Service<AuthStatus, {
  /**
   * The status now. Changes nothing and never fails. While the App Server is
   * still starting it waits a moment for the backend; when that takes longer
   * the answer is `unknown`, and the listener hears the status once it is known.
   */
  readonly current: Effect.Effect<AuthStatusReport>
  /** Hears the status again each time lacp learns something that may have changed it. Until then nobody is told. */
  listen(listener: Listener): Effect.Effect<void>
  /** Letta refused a request for want of a valid credential. */
  readonly refused: Effect.Effect<void>
  /** Letta started a session. */
  readonly accepted: Effect.Effect<void>
  /**
   * The client says the user signed in. After a refusal the App Server is
   * restarted, because a running one keeps the login it started with.
   */
  readonly signedIn: Effect.Effect<void>
  /**
   * Before a session request: when Letta refused the last one and Letta Code
   * has a different credential now (the user signed in meanwhile), restarts
   * the App Server so the request runs with it.
   */
  readonly settle: Effect.Effect<void>
}>()("lacp/agent/AuthStatus") {
  static readonly layer = Layer.effect(
    AuthStatus,
    Effect.gen(function*() {
      const config = yield* LacpConfig
      const host = yield* Host
      const appServer = yield* LettaAppServer
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const layerScope = yield* Effect.scope
      const observed = yield* Ref.make(observations({ _tag: "Nothing" }))
      // Acceptance and restart invalidate every older probe, including its finalizer.
      const resetEvidence = (last: Observation) => Ref.update(observed, (state) => observations(last, state.epoch + 1))
      const evidenceNow = Ref.get(observed).pipe(Effect.map((state) => state.last))
      const backendSeen = yield* Ref.make(Option.none<string>())
      const listener = yield* Ref.make(Option.none<Listener>())

      /** An App Server lacp did not start runs with flags and an environment lacp cannot see. */
      const external = Option.isSome(config.appServerUrl)

      /** The backend lacp's own flags select: `host` leaves the choice to Letta Code's settings. */
      const chosenBackend: Option.Option<string> = external || config.auth === "host"
        ? Option.none()
        : Option.some(config.auth === "local" ? "local" : "api")

      const credential: Effect.Effect<Credential> = Effect.gen(function*() {
        if (external) return { _tag: "Unseen" } as const
        if (config.auth === "api-key" && Option.isSome(config.apiKey)) return { _tag: "EnvironmentKey" } as const
        if (config.auth === "host" && Login.hasEnvironmentKey(host.env)) return { _tag: "EnvironmentKey" } as const
        const stored = yield* Login.storedSettings(host.env["HOME"] ?? host.home)
        if (stored.login) return { _tag: "StoredLogin", where: "settings" } as const
        const none = {
          _tag: "None",
          selfHosted: Login.isSelfHosted(Option.fromNullishOr(host.env["LETTA_BASE_URL"])) ||
            Login.isSelfHosted(stored.baseUrl)
        } as const
        const runtime = yield* appServer.runtime.pipe(Effect.timeoutOption(LETTA_WAIT), Effect.map(Option.flatten))
        // No Letta Code found (yet): nothing says where it would keep a login.
        if (Option.isNone(runtime)) return { _tag: "Unseen" } as const
        // Only Bun has the keychain. A launcher may run either, so the keychain counts for it too.
        if (runtime.value === "node" || !Login.keychainInUse(host.platform, host.env)) return none
        return Option.match(yield* Login.inKeychain(host.platform), {
          onNone: () => ({ _tag: "Unseen" }) as const,
          onSome: (found) => found ? { _tag: "StoredLogin", where: "keychain" } as const : none
        })
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      )

      /** Asks the App Server (starting it if needed) which backend it runs. */
      const learnBackend = appServer.connection.pipe(
        Effect.flatMap((connection) => Ref.set(backendSeen, Option.some(connection.info.backend))),
        Effect.ignore
      )

      const backend = Option.isSome(chosenBackend) ? Effect.succeed(chosenBackend) : Ref.get(backendSeen)

      const report = Effect.gen(function*() {
        const has = yield* credential
        const seen = yield* evidenceNow
        // A refusal says nothing about a credential that was not there when it happened.
        const evidence: Evidence = seen._tag === "Accepted"
          ? "accepted"
          : seen._tag === "Refused" && seen.key === keyOf(has)
          ? "refused"
          : "none"
        return resolve({ backend: yield* backend, credential: has, evidence })
      })

      // Reads can finish out of order. Only publication supersedes an older
      // report. Cancellation while reading or waiting to send costs no update.
      let issued = 0
      let published = 0
      const markPublished = (ticket: number) => Effect.sync(() => {
        if (ticket > published) published = ticket
      })
      const announce = Effect.gen(function*() {
        const hear = yield* Ref.get(listener)
        if (Option.isNone(hear)) return
        const ticket = ++issued
        const status = yield* report
        const isCurrent = () => ticket > published
        if (!isCurrent()) return
        // A serialized listener can mark delivery before releasing its lock.
        // For other listeners, successful return is the publication boundary.
        const sent = markPublished(ticket)
        yield* hear.value(status, isCurrent, sent)
        yield* sent
      })

      // The App Server already owns the connection. Share only an ongoing
      // lookup and its one late notification, keeping credential reads fresh.
      let generation = 0
      const begin = Effect.gen(function*() {
        const started = generation
        const fiber = yield* Effect.forkIn(Effect.interruptible(learnBackend), layerScope)
        // Restart interrupts the shared lookup, never the RPC fibers waiting for it.
        // Other failures or interruption of the caller still propagate.
        const ready = Fiber.await(fiber).pipe(
          Effect.flatMap((exit) => started === generation ? Effect.as(exit, true) : Effect.succeed(false))
        )
        const late = Effect.flatMap(ready, (current) => current ? announce : Effect.void)
        const notify = yield* Effect.cached(Effect.forkIn(late, layerScope))
        return { fiber, ready, notify }
      })
      const looking = yield* SynchronizedRef.make(Option.none<Effect.Success<typeof begin>>())
      const lookup = SynchronizedRef.modifyEffect(looking, (existing) => {
        if (Option.isSome(existing) && existing.value.fiber.pollUnsafe() === undefined) {
          return Effect.succeed([existing.value, existing] as const)
        }
        return Effect.map(begin, (next) => [next, Option.some(next)] as const)
      })

      const checkBackend = Effect.gen(function*() {
        if (Option.isNone(chosenBackend)) {
          // Waiting for a restart to release the lock counts against the same
          // budget. The restart itself announces if we never acquired a lookup.
          let notify: Effect.Effect<unknown> = Effect.void
          const wait = Effect.gen(function*() {
            while (true) {
              const pending = yield* lookup
              notify = pending.notify
              if (yield* pending.ready) return
            }
          })
          if (Option.isNone(yield* Effect.timeoutOption(wait, LETTA_WAIT))) yield* notify
        }
      })
      const current = Effect.gen(function*() {
        yield* checkBackend
        const ticket = ++issued
        const status = yield* report
        yield* markPublished(ticket)
        return status
      })

      const restart = SynchronizedRef.updateEffect(looking, (existing) =>
        Effect.gen(function*() {
          generation++
          published = ++issued
          yield* Ref.set(backendSeen, Option.none())
          yield* resetEvidence({ _tag: "Nothing" })
          if (Option.isSome(existing)) yield* Fiber.interrupt(existing.value.fiber)
          yield* appServer.restart
          return Option.none()
        }).pipe(Effect.uninterruptible))

      /** Forgets a refusal and restarts the App Server, which read its login when it started. */
      const startOver = Effect.logInfo(
        "Restarting the Letta Code App Server so that it reads the Letta login again"
      ).pipe(
        Effect.andThen(restart),
        Effect.andThen(checkBackend),
        Effect.andThen(announce)
      )

      return AuthStatus.of({
        current,
        listen: (hear) => Ref.set(listener, Option.some(hear)),
        refused: Effect.gen(function*() {
          // Count pending probes for sign-in, but keep the newest completed
          // evidence until a later probe actually succeeds.
          const committed = yield* Effect.acquireUseRelease(
            Ref.updateAndGet(observed, (state) => ({
              ...state,
              pending: state.pending + 1,
              issued: state.issued + 1
            })),
            ({ epoch, issued: ticket }) => Effect.gen(function*() {
              const key = keyOf(yield* credential)
              return yield* Ref.modify(observed, (state) => {
                const last = state.last
                if (epoch !== state.epoch || (last._tag === "Refused" && last.ticket > ticket)) {
                  return [false, state] as const
                }
                return [true, { ...state, last: { _tag: "Refused", key, ticket } }] as const
              })
            }),
            ({ epoch }) =>
              Ref.update(observed, (state) => state.epoch === epoch ? { ...state, pending: state.pending - 1 } : state)
          )
          if (committed) yield* announce
        }),
        accepted: resetEvidence({ _tag: "Accepted" }).pipe(
          // The session's connection is up, so this returns at once.
          Effect.andThen(Option.isNone(chosenBackend) ? learnBackend : Effect.void),
          Effect.andThen(announce)
        ),
        signedIn: Ref.get(observed).pipe(
          Effect.flatMap(({ last, pending }) => last._tag === "Refused" || pending > 0 ? startOver : announce)
        ),
        settle: Effect.gen(function*() {
          const seen = yield* evidenceNow
          if (seen._tag !== "Refused") return
          if (keyOf(yield* credential) !== seen.key && (yield* evidenceNow) === seen) yield* startOver
        })
      })
    })
  )
}
