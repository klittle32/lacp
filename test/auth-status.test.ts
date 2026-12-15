/**
 * ACP v2 authentication status: `auth/status`, `auth/status_update`, and what
 * `auth/login` and `auth/logout` do. Every Letta failure message used here is
 * one Letta Code 0.34.98 produced (docs/decisions/0002-evidence/auth-status.md).
 */
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import {
  Array as Arr,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  Number as Num,
  Option,
  Path,
  pipe,
  Redacted,
  Ref,
  References,
  Schema,
  String as Str
} from "effect"
import { TestClock } from "effect/testing"
import { AuthStatus, type Credential, type Evidence, resolve } from "../src/agent/AuthStatus.ts"
import { LacpConfig, type LacpConfigShape } from "../src/Config.ts"
import { Host, type HostShape } from "../src/Host.ts"
import { LettaAppServer, type LettaConnection } from "../src/letta/AppServer.ts"
import { type LettaError, LettaStartFailed } from "../src/letta/Errors.ts"
import * as Login from "../src/letta/Login.ts"
import { initializeHybrid, initializeV1, type Message, startWith, type TestClient } from "./helpers/AcpClient.ts"
import * as Fake from "./helpers/FakeLetta.ts"

/** What real Letta Code answers with no credential for Letta Cloud. It is decided locally: no request is sent. */
const MISSING = "Missing LETTA_API_KEY. Run 'letta' to configure authentication, or set LETTA_API_KEY to your API key."
/** What it answers when the Letta server refuses the credential. */
const REJECTED = "401 {\"detail\":\"Unauthorized\"}"
/** What it answers when the Letta server cannot be reached, and when it is failing. */
const UNREACHABLE = "Connection error."
const FAILING = "503 {\"detail\":\"Service unavailable\"}"

/** Values that must never reach a frame or a log line. */
const SECRET_KEY = "sk-let-TEST-SECRET-api-key"
const SECRET_TOKEN = "TEST-SECRET-refresh-token"

const LOGIN_ACCOUNT = {
  label: "Letta login",
  description: "Stored by `letta setup` in ~/.letta/settings.json",
  active: true
}
const KEY_ACCOUNT = { label: "Letta API key", description: "LETTA_API_KEY from the environment", active: true }

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

/** A home directory, with `~/.letta/settings.json` when given its content. */
const makeHome = (settings?: unknown) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "lacp-auth-home-" })
    if (settings !== undefined) yield* writeSettings(home, settings)
    return home
  }).pipe(Effect.provide(NodeServices.layer))

const writeSettings = (home: string, settings: unknown) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.join(home, ".letta"), { recursive: true })
    yield* fs.writeFileString(path.join(home, ".letta", "settings.json"), yield* encodeJson(settings))
  }).pipe(Effect.provide(NodeServices.layer))

/** A login as `letta setup` stores it under Node. */
const STORED_LOGIN = { refreshToken: SECRET_TOKEN, tokenExpiresAt: 1_900_000_000_000 }

interface Served {
  /** The backend the App Server reports (`api` is Letta Cloud or a self-hosted server). */
  readonly backend?: string
  readonly config?: Partial<LacpConfigShape>
  readonly host?: Partial<HostShape>
}

/** lacp on a fake Letta Code that runs under Node and reports `backend`. */
const serve = (fake: Fake.FakeLetta, served: Served = {}) =>
  startWith(
    LettaAppServer.layerConnection(
      { ...fake.connection, info: { ...fake.connection.info, backend: served.backend ?? "api" } },
      fake.cli,
      fake.restart
    ),
    {
      config: { agentId: Option.some(Fake.AGENT_ID), ...served.config },
      host: { home: "/nonexistent-home", cwd: "/work", ...served.host }
    }
  )

/** A v2 client that advertises terminal auth, as Zed does for an agent with a terminal method. */
const initializeTerminal = { ...initializeHybrid, capabilities: { auth: { terminal: {} } } }

/** Initializes as a v2 client and asks for the status once, as Zed does at connect. */
const connect = (client: TestClient, request: unknown = initializeHybrid) =>
  Effect.gen(function*() {
    const init = yield* client.request("initialize", request)
    const status = yield* client.request("auth/status")
    return { init, status }
  })

/** Every `auth/status_update` received so far. */
const statusUpdates = (client: TestClient) =>
  Effect.map(
    client.agentNotifications,
    (all) => pipe(all, Arr.filter((m) => m.method === "auth/status_update"), Arr.map((m) => m.params))
  )

/** Makes Letta answer the agent lookup behind `session/new` with a failure, or as usual again. */
const lettaAnswers = (fake: Fake.FakeLetta, error: string | undefined) =>
  error === undefined
    ? fake.off("agent_retrieve")
    : fake.on("agent_retrieve", () => ({ success: false, agent: null, error }))

const newSession = (client: TestClient) => client.request("session/new", { cwd: "/work" })

describe("the status the facts support", () => {
  const none = (selfHosted: boolean): Credential => ({ _tag: "None", selfHosted })
  const stored: Credential = { _tag: "StoredLogin", where: "settings" }
  const state = (backend: Option.Option<string>, credential: Credential, evidence: Evidence = "none") =>
    resolve({ backend, credential, evidence }).state
  const api = Option.some("api")

  it("needs no login on the local backend, whatever else is true", () => {
    assert.strictEqual(state(Option.some("local"), none(false)), "not_required")
    assert.strictEqual(state(Option.some("local"), none(false), "refused"), "not_required")
    assert.strictEqual(state(Option.some("local"), { _tag: "EnvironmentKey" }), "not_required")
  })

  it("does not guess while the backend is not known, or is one lacp does not know", () => {
    assert.strictEqual(state(Option.none(), stored), "unknown")
    assert.strictEqual(state(Option.some("hybrid"), stored), "unknown")
    assert.deepStrictEqual(resolve({ backend: Option.none(), credential: stored, evidence: "none" }).accounts, [])
  })

  it("reports a configured credential as authenticated, and names where it comes from", () => {
    assert.deepStrictEqual(resolve({ backend: api, credential: { _tag: "EnvironmentKey" }, evidence: "none" }), {
      state: "authenticated",
      accounts: [KEY_ACCOUNT]
    })
    assert.deepStrictEqual(resolve({ backend: api, credential: stored, evidence: "none" }), {
      state: "authenticated",
      accounts: [LOGIN_ACCOUNT]
    })
    assert.deepStrictEqual(
      resolve({ backend: api, credential: { _tag: "StoredLogin", where: "keychain" }, evidence: "none" }).accounts,
      [{ label: "Letta login", description: "Stored by `letta setup` in the system keychain", active: true }]
    )
  })

  it("reports a credential Letta refused as unauthenticated, still naming it", () => {
    assert.deepStrictEqual(resolve({ backend: api, credential: stored, evidence: "refused" }), {
      state: "unauthenticated",
      accounts: [LOGIN_ACCOUNT]
    })
    assert.strictEqual(state(Option.none(), none(false), "refused"), "unauthenticated")
  })

  it("tells no credential for Letta Cloud from no credential for another server", () => {
    assert.strictEqual(state(api, none(false)), "unauthenticated")
    assert.strictEqual(state(api, none(true)), "unknown")
    assert.strictEqual(state(api, none(true), "accepted"), "not_required")
    assert.strictEqual(state(api, none(false), "accepted"), "authenticated")
  })

  it("says unknown for a credential it cannot see, until Letta starts a session", () => {
    assert.strictEqual(state(api, { _tag: "Unseen" }), "unknown")
    assert.strictEqual(state(api, { _tag: "Unseen" }, "accepted"), "authenticated")
    assert.strictEqual(state(api, { _tag: "Unseen" }, "refused"), "unauthenticated")
  })
})

describe("where Letta Code keeps its login", () => {
  it.live("reads whether the settings file holds a login and which server it names, never the value", () =>
    Effect.gen(function*() {
      const read = (settings?: unknown) =>
        Effect.flatMap(makeHome(settings), Login.storedSettings).pipe(Effect.provide(NodeServices.layer))
      assert.deepStrictEqual(yield* read(), { login: false, baseUrl: Option.none() })
      assert.deepStrictEqual(yield* read({ refreshToken: SECRET_TOKEN }), { login: true, baseUrl: Option.none() })
      assert.deepStrictEqual(yield* read({ env: { LETTA_API_KEY: SECRET_KEY, LETTA_BASE_URL: "http://letta.test" } }), {
        login: true,
        baseUrl: Option.some("http://letta.test")
      })
      assert.deepStrictEqual(yield* read({ refreshToken: "", env: { LETTA_API_KEY: "" } }), {
        login: false,
        baseUrl: Option.none()
      })
      assert.deepStrictEqual(yield* read("not settings"), { login: false, baseUrl: Option.none() })
    }))

  it("knows Letta Cloud from another server", () => {
    assert.isFalse(Login.isSelfHosted(Option.none()))
    assert.isFalse(Login.isSelfHosted(Option.some("https://api.letta.com")))
    assert.isTrue(Login.isSelfHosted(Option.some("http://127.0.0.1:8283")))
  })

  it("ignores empty environment credentials", () => {
    assert.isFalse(Login.hasEnvironmentKey({}))
    assert.isFalse(Login.hasEnvironmentKey({ LETTA_API_KEY: "   " }))
    assert.isTrue(Login.hasEnvironmentKey({ LETTA_API_KEY: "test" }))
  })

  it("knows when Letta Code under Bun leaves the keychain alone", () => {
    assert.isTrue(Login.keychainInUse("darwin", {}))
    assert.isFalse(Login.keychainInUse("darwin", { LETTA_SKIP_KEYCHAIN_CHECK: "1" }))
    assert.isFalse(Login.keychainInUse("linux", {}))
    assert.isFalse(Login.keychainInUse("linux", { DBUS_SESSION_BUS_ADDRESS: " " }))
    assert.isTrue(Login.keychainInUse("linux", { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }))
  })
})

describe("auth/status", () => {
  it.live("is advertised on v2, with or without terminal auth, and answers without a session", () =>
    Effect.gen(function*() {
      const plain = yield* connect(yield* serve(yield* Fake.make))
      assert.deepStrictEqual(plain.init.result.capabilities.auth, { status: {} })
      assert.deepStrictEqual(plain.init.result.authMethods, [])
      assert.deepStrictEqual(plain.status.result, { state: "unauthenticated" })

      const terminal = yield* connect(yield* serve(yield* Fake.make), initializeTerminal)
      assert.deepStrictEqual(terminal.init.result.capabilities.auth, { status: {} })
      assert.strictEqual(terminal.init.result.authMethods[0].methodId, "letta-setup")
      assert.deepStrictEqual(terminal.status.result, { state: "unauthenticated" })
    }))

  it.live("needs no login on the local backend, chosen by lacp or by the host", () =>
    Effect.gen(function*() {
      const chosen = yield* connect(yield* serve(yield* Fake.make, { backend: "local", config: { auth: "local" } }))
      assert.deepStrictEqual(chosen.status.result, { state: "not_required" })
      // `host` leaves the backend to Letta Code's settings: the App Server says which it runs.
      const hosts = yield* connect(yield* serve(yield* Fake.make, { backend: "local" }))
      assert.deepStrictEqual(hosts.status.result, { state: "not_required" })
    }))

  it.live("reports the API key lacp passes on, and the one the host's Letta Code would pick up", () =>
    Effect.gen(function*() {
      const apiKey = Option.some(Redacted.make(SECRET_KEY))
      const passed = yield* connect(yield* serve(yield* Fake.make, { config: { auth: "api-key", apiKey } }))
      assert.deepStrictEqual(passed.status.result, { state: "authenticated", accounts: [KEY_ACCOUNT] })

      const env = { LETTA_API_KEY: SECRET_KEY }
      const picked = yield* connect(yield* serve(yield* Fake.make, { host: { env } }))
      assert.deepStrictEqual(picked.status.result, { state: "authenticated", accounts: [KEY_ACCOUNT] })

      // `cloud-oauth` keeps the environment's key from Letta Code, so only a stored login counts.
      const kept = yield* connect(yield* serve(yield* Fake.make, { config: { auth: "cloud-oauth" }, host: { env } }))
      assert.deepStrictEqual(kept.status.result, { state: "unauthenticated" })
    }))

  it.live("reports the login `letta setup` stored", () =>
    Effect.gen(function*() {
      const home = yield* makeHome(STORED_LOGIN)
      for (const auth of ["host", "cloud-oauth"] as const) {
        const { status } = yield* connect(yield* serve(yield* Fake.make, { config: { auth }, host: { home } }))
        assert.deepStrictEqual(status.result, { state: "authenticated", accounts: [LOGIN_ACCOUNT] })
      }
    }))

  it.live("does not guess for a self-hosted server without a credential, or for someone else's App Server", () =>
    Effect.gen(function*() {
      const env = { LETTA_BASE_URL: "http://127.0.0.1:8283" }
      const selfHosted = yield* connect(yield* serve(yield* Fake.make, { host: { env } }))
      assert.deepStrictEqual(selfHosted.status.result, { state: "unknown" })
      const named = yield* makeHome({ env: { LETTA_BASE_URL: "http://127.0.0.1:8283" } })
      assert.deepStrictEqual(
        (yield* connect(yield* serve(yield* Fake.make, { host: { home: named } }))).status.result,
        { state: "unknown" }
      )

      const home = yield* makeHome(STORED_LOGIN)
      const external = yield* connect(
        yield* serve(yield* Fake.make, { config: { appServerUrl: Option.some("ws://127.0.0.1:1") }, host: { home } })
      )
      assert.deepStrictEqual(external.status.result, { state: "unknown" })
    }))

  it.live("is a read: it sends Letta nothing, restarts nothing, and is answered the same twice", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* serve(fake, { host: { home: yield* makeHome(STORED_LOGIN) } })
      const { status } = yield* connect(client)
      assert.deepStrictEqual((yield* client.request("auth/status")).result, status.result)
      assert.deepStrictEqual(yield* Ref.get(fake.commands), [])
      assert.strictEqual(yield* Ref.get(fake.restarts), 0)
      assert.deepStrictEqual(yield* statusUpdates(client), [])
    }))
})

describe("auth/status_update", () => {
  it.live("follows a credential Letta refuses (expired or revoked), and its recovery", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* serve(fake, { host: { home: yield* makeHome(STORED_LOGIN) } })
      const { status } = yield* connect(client)
      assert.strictEqual(status.result.state, "authenticated")

      yield* lettaAnswers(fake, REJECTED)
      assert.strictEqual((yield* newSession(client)).error?.code, -32000)
      assert.deepStrictEqual(yield* statusUpdates(client), [{ state: "unauthenticated", accounts: [LOGIN_ACCOUNT] }])
      assert.deepStrictEqual((yield* client.request("auth/status")).result, {
        state: "unauthenticated",
        accounts: [LOGIN_ACCOUNT]
      })

      // Refused again: the status did not change, so nothing is sent.
      assert.strictEqual((yield* newSession(client)).error?.code, -32000)
      assert.strictEqual((yield* statusUpdates(client)).length, 1)

      // Letta Code refreshed its token, or the server takes the key again: the next session starts.
      yield* lettaAnswers(fake, undefined)
      assert.isDefined((yield* newSession(client)).result.sessionId)
      assert.deepStrictEqual(
        Arr.last(yield* statusUpdates(client)),
        Option.some({
          state: "authenticated",
          accounts: [LOGIN_ACCOUNT]
        })
      )
      assert.strictEqual((yield* statusUpdates(client)).length, 2)
      // The same App Server all along: nothing said the login changed.
      assert.strictEqual(yield* Ref.get(fake.restarts), 0)
    }))

  it.live("is not sent for a network or server failure, which says nothing about the credential", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* serve(fake, { host: { home: yield* makeHome(STORED_LOGIN) } })
      yield* connect(client)
      for (const failure of [UNREACHABLE, FAILING]) {
        yield* lettaAnswers(fake, failure)
        assert.strictEqual((yield* newSession(client)).error?.code, -32603)
      }
      assert.deepStrictEqual(yield* statusUpdates(client), [])
      assert.strictEqual((yield* client.request("auth/status")).result.state, "authenticated")
    }))

  it.live("is not sent to a client that never asked for the status", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* serve(fake, { host: { home: yield* makeHome(STORED_LOGIN) } })
      yield* client.request("initialize", initializeHybrid)
      yield* lettaAnswers(fake, REJECTED)
      assert.strictEqual((yield* newSession(client)).error?.code, -32000)
      assert.deepStrictEqual(yield* client.agentNotifications, [])
      // Asked now, it is told what lacp learned meanwhile.
      assert.strictEqual((yield* client.request("auth/status")).result.state, "unauthenticated")
    }))

  it.live("notices a sign-in made after Letta asked for one, and starts Letta Code again to use it", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const home = yield* makeHome()
      const client = yield* serve(fake, { config: { auth: "cloud-oauth" }, host: { home } })
      const { status } = yield* connect(client)
      assert.deepStrictEqual(status.result, { state: "unauthenticated" })

      yield* lettaAnswers(fake, MISSING)
      assert.strictEqual((yield* newSession(client)).error?.code, -32000)
      assert.deepStrictEqual(yield* statusUpdates(client), [])
      assert.strictEqual(yield* Ref.get(fake.restarts), 0)

      // The user runs `letta setup` in a terminal. Zed does not send `auth/login` for a terminal
      // method, so the next session request is where lacp finds out.
      yield* writeSettings(home, STORED_LOGIN)
      yield* lettaAnswers(fake, undefined)
      assert.isDefined((yield* newSession(client)).result.sessionId)
      assert.strictEqual(yield* Ref.get(fake.restarts), 1)
      assert.deepStrictEqual(yield* statusUpdates(client), [{ state: "authenticated", accounts: [LOGIN_ACCOUNT] }])
    }))

  it.live("follows the App Server once it is up, when Letta Code could not start at first", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const offline: Effect.Effect<LettaConnection, LettaError> = Effect.fail(
        new LettaStartFailed({ message: "Letta Code is not installed" })
      )
      const connection = yield* Ref.make(offline)
      const client = yield* startWith(
        Layer.succeed(
          LettaAppServer,
          LettaAppServer.of({
            connection: Effect.flatten(Ref.get(connection)),
            warmup: Effect.void,
            cli: fake.cli,
            runtime: Effect.succeedNone,
            restart: fake.restart
          })
        ),
        { config: { agentId: Option.some(Fake.AGENT_ID) }, host: { home: "/nonexistent-home", cwd: "/work" } }
      )
      // `host` leaves the backend to Letta Code, and no Letta Code answers: not known, and not an error.
      const { status } = yield* connect(client)
      assert.deepStrictEqual(status.result, { state: "unknown" })
      assert.strictEqual((yield* newSession(client)).error?.code, -32603)
      assert.deepStrictEqual(yield* statusUpdates(client), [])

      yield* Ref.set(connection, Effect.succeed(fake.connection))
      assert.isDefined((yield* newSession(client)).result.sessionId)
      assert.deepStrictEqual(yield* statusUpdates(client), [{ state: "not_required" }])
    }))

  const withCredentialGate = Effect.gen(function*() {
    const fake = yield* Fake.make
    const home = yield* makeHome()
    const gate = yield* Ref.make(Option.none<Effect.Effect<void>>())
    const server = LettaAppServer.of({
      connection: Effect.succeed({ ...fake.connection, info: { ...fake.connection.info, backend: "api" } }),
      warmup: Effect.void,
      cli: fake.cli,
      runtime: Effect.gen(function*() {
        const pending = yield* Ref.getAndSet(gate, Option.none())
        if (Option.isSome(pending)) yield* pending.value
        return Option.some("node" as const)
      }),
      restart: fake.restart
    })
    const layer = AuthStatus.layer.pipe(
      Layer.provide(Layer.succeed(LettaAppServer, server)),
      Layer.provide(Host.layerTest({ home })),
      Layer.provide(LacpConfig.layerTest()),
      Layer.provide(NodeServices.layer)
    )
    const pause = <A>(probe: Effect.Effect<A>) => Effect.gen(function*() {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* Ref.set(
        gate,
        Option.some(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))))
      )
      const fiber = yield* Effect.forkChild(probe)
      yield* Deferred.await(entered)
      return {
        cancel: Fiber.interrupt(fiber),
        finish: Deferred.succeed(release, undefined).pipe(Effect.andThen(Fiber.join(fiber)))
      }
    })
    return { layer, pause, home, restarts: fake.restarts }
  })

  it.effect("interrupted refusal probes preserve the last credential for a terminal login", () =>
    Effect.gen(function*() {
      const { layer, pause, home, restarts } = yield* withCredentialGate
      yield* Effect.gen(function*() {
        const auth = yield* AuthStatus
        yield* auth.refused
        const first = yield* pause(auth.refused)
        const second = yield* pause(auth.refused)
        yield* first.cancel
        yield* second.cancel
        yield* writeSettings(home, STORED_LOGIN)
        yield* auth.settle
        assert.strictEqual(yield* Ref.get(restarts), 1)
        yield* auth.settle
        assert.strictEqual(yield* Ref.get(restarts), 1)
      }).pipe(Effect.provide(layer))
    }))

  it.effect("a completed refusal survives cancellation of a newer probe", () =>
    Effect.gen(function*() {
      const { layer, pause, home, restarts } = yield* withCredentialGate
      yield* Effect.gen(function*() {
        const auth = yield* AuthStatus
        const first = yield* pause(auth.refused)
        const second = yield* pause(auth.refused)
        yield* first.finish
        yield* second.cancel
        yield* writeSettings(home, STORED_LOGIN)
        yield* auth.settle
        assert.strictEqual(yield* Ref.get(restarts), 1)
      }).pipe(Effect.provide(layer))
    }))

  it.effect("a late probe cannot replace a newer completed refusal", () =>
    Effect.gen(function*() {
      const { layer, pause, home, restarts } = yield* withCredentialGate
      yield* Effect.gen(function*() {
        const auth = yield* AuthStatus
        const first = yield* pause(auth.refused)
        yield* writeSettings(home, STORED_LOGIN)
        yield* auth.refused
        yield* first.finish
        yield* auth.settle
        assert.strictEqual(yield* Ref.get(restarts), 0)
        yield* auth.signedIn
        assert.strictEqual(yield* Ref.get(restarts), 1)
      }).pipe(Effect.provide(layer))
    }))

  it.effect("cancelling a login probe preserves an acceptance still reading credentials", () =>
    Effect.gen(function*() {
      const { layer, pause } = yield* withCredentialGate
      yield* Effect.gen(function*() {
        const auth = yield* AuthStatus
        assert.strictEqual((yield* auth.current).state, "unauthenticated")
        const updates: Array<string> = []
        yield* auth.listen((status) => Effect.sync(() => {
          updates.push(status.state)
        }))
        const accepted = yield* pause(auth.accepted)
        const login = yield* pause(auth.signedIn)
        yield* login.cancel
        yield* accepted.finish
        assert.deepStrictEqual(updates, ["authenticated"])
      }).pipe(Effect.provide(layer))
    }))

  it.effect("a login cancelled while waiting to publish leaves an older notification eligible", () =>
    Effect.gen(function*() {
      const { layer, pause } = yield* withCredentialGate
      yield* Effect.gen(function*() {
        const auth = yield* AuthStatus
        yield* auth.current
        const updates: Array<string> = []
        const waiting = yield* Deferred.make<void>()
        let block = true
        yield* auth.listen((status, isCurrent) => Effect.suspend(() => {
          if (block) {
            block = false
            return Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))
          }
          if (isCurrent()) updates.push(status.state)
          return Effect.void
        }))
        const accepted = yield* pause(auth.accepted)
        const login = yield* Effect.forkChild(auth.signedIn)
        yield* Deferred.await(waiting)
        yield* Fiber.interrupt(login)
        yield* accepted.finish
        assert.deepStrictEqual(updates, ["authenticated"])
      }).pipe(Effect.provide(layer))
    }))

  it.effect("a newer published login suppresses a slow earlier announcement", () =>
    Effect.gen(function*() {
      const { layer, pause } = yield* withCredentialGate
      yield* Effect.gen(function*() {
        const auth = yield* AuthStatus
        yield* auth.current
        const updates: Array<string> = []
        yield* auth.listen((status) => Effect.sync(() => {
          updates.push(status.state)
        }))
        const accepted = yield* pause(auth.accepted)
        yield* auth.signedIn
        yield* accepted.finish
        assert.deepStrictEqual(updates, ["authenticated"])
      }).pipe(Effect.provide(layer))
    }))

  it.effect("a cancelled status query leaves the queued sign-in notification current", () =>
    Effect.gen(function*() {
      const { layer, pause } = yield* withCredentialGate
      yield* Effect.gen(function*() {
        const auth = yield* AuthStatus
        yield* auth.current
        const queued = yield* Deferred.make<void>()
        const send = yield* Deferred.make<void>()
        const updates: Array<string> = []
        yield* auth.listen((status, isCurrent) => Effect.gen(function*() {
          yield* Deferred.succeed(queued, undefined)
          yield* Deferred.await(send)
          if (isCurrent()) updates.push(status.state)
        }))
        const login = yield* Effect.forkChild(auth.signedIn)
        yield* Deferred.await(queued)
        yield* (yield* pause(auth.current)).cancel
        yield* Deferred.succeed(send, undefined)
        yield* Fiber.join(login)
        assert.deepStrictEqual(updates, ["unauthenticated"])
      }).pipe(Effect.provide(layer))
    }))

  it.effect("a late refusal cannot overwrite sign-in, and restart lock time counts toward the deadline", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const reading = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const restarting = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      let block = false
      const server = LettaAppServer.of({
        connection: Effect.succeed(fake.connection),
        warmup: Effect.void,
        cli: fake.cli,
        runtime: Effect.gen(function*() {
          if (block) {
            block = false
            yield* Deferred.succeed(reading, undefined)
            yield* Deferred.await(release)
          }
          return Option.some("node" as const)
        }),
        restart: Deferred.succeed(restarting, undefined).pipe(Effect.andThen(Deferred.await(resume)))
      })
      const layer = AuthStatus.layer.pipe(
        Layer.provide(Layer.succeed(LettaAppServer, server)),
        Layer.provide(Host.layerTest()),
        Layer.provide(LacpConfig.layerTest()),
        Layer.provide(NodeServices.layer)
      )
      yield* Effect.gen(function*() {
        const auth = yield* AuthStatus
        yield* auth.current
        const updates: Array<string> = []
        yield* auth.listen((status) =>
          Effect.sync(() => {
            updates.push(status.state)
          })
        )
        block = true
        const old = yield* auth.refused.pipe(Effect.forkChild)
        yield* Deferred.await(reading)
        const login = yield* auth.signedIn.pipe(Effect.forkChild)
        yield* Deferred.await(restarting)
        const request = yield* auth.current.pipe(Effect.forkChild)
        yield* TestClock.adjust("11 seconds")
        assert.strictEqual((yield* Fiber.join(request)).state, "unknown")
        yield* Deferred.succeed(resume, undefined)
        yield* Fiber.join(login)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(old)
        assert.deepStrictEqual(updates, ["not_required"])

        // Simulate a notification queued behind the RPC's publication lock.
        const queued = yield* Deferred.make<void>()
        const send = yield* Deferred.make<void>()
        yield* auth.listen((status, isCurrent) => Effect.gen(function*() {
          yield* Deferred.succeed(queued, undefined)
          yield* Deferred.await(send)
          if (isCurrent()) updates.push(status.state)
        }))
        const delayed = yield* auth.signedIn.pipe(Effect.forkChild)
        yield* Deferred.await(queued)
        yield* auth.current
        yield* Deferred.succeed(send, undefined)
        yield* Fiber.join(delayed)
        assert.deepStrictEqual(updates, ["not_required"])
      }).pipe(Effect.provide(layer))
    }))

  it.live("restarts backend discovery without cancelling an auth/status request", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const entered = yield* Deferred.make<void>()
      const holding = yield* Ref.make(false)
      const client = yield* startWith(
        Layer.succeed(
          LettaAppServer,
          LettaAppServer.of({
            connection: Effect.gen(function*() {
              if (yield* Ref.get(holding)) {
                yield* Deferred.succeed(entered, undefined)
                return yield* Effect.never
              }
              return fake.connection
            }),
            warmup: Effect.void,
            cli: fake.cli,
            runtime: Effect.succeedSome("node"),
            restart: Ref.set(holding, false).pipe(Effect.andThen(fake.restart))
          })
        ),
        { config: { agentId: Option.some(Fake.AGENT_ID) }, host: { home: "/nonexistent-home", cwd: "/work" } }
      )
      yield* connect(client, initializeTerminal)
      yield* lettaAnswers(fake, REJECTED)
      assert.strictEqual((yield* newSession(client)).error?.code, -32000)
      yield* Ref.set(holding, true)
      const waiting = yield* client.start("auth/status")
      yield* Deferred.await(entered)
      assert.deepStrictEqual((yield* client.request("auth/login", { methodId: "letta-setup" })).result, {})
      assert.strictEqual((yield* waiting.response).result.state, "not_required")
      assert.strictEqual(yield* Ref.get(fake.restarts), 1)
    }))

  it.effect("answers unknown while Letta Code is slow to start, then sends what it turns out to be", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const up = yield* Deferred.make<LettaConnection>()
      const attempts = yield* Ref.make(0)
      const client = yield* startWith(
        Layer.succeed(
          LettaAppServer,
          LettaAppServer.of({
            connection: Ref.update(attempts, Num.increment).pipe(Effect.andThen(Deferred.await(up))),
            warmup: Effect.void,
            cli: fake.cli,
            runtime: Effect.succeedSome("node"),
            restart: fake.restart
          })
        ),
        { config: { agentId: Option.some(Fake.AGENT_ID) }, host: { home: "/nonexistent-home", cwd: "/work" } }
      )
      yield* client.request("initialize", initializeHybrid)
      const asked = yield* client.start("auth/status")
      const concurrent = yield* client.start("auth/status")
      const tick = Effect.yieldNow.pipe(Effect.andThen(TestClock.adjust("1 second")))
      const status = yield* Effect.raceFirst(asked.response, Effect.forever(tick))
      assert.deepStrictEqual(status.result, { state: "unknown" })
      const second = yield* Effect.raceFirst(concurrent.response, Effect.forever(tick))
      assert.deepStrictEqual(second.result, status.result)
      assert.strictEqual(yield* Ref.get(attempts), 1)

      const update = yield* Effect.forkChild(client.next((m) => m.method === "auth/status_update"))
      yield* Effect.yieldNow
      yield* Deferred.succeed(up, fake.connection)
      const sent: Message = yield* Effect.raceFirst(Fiber.join(update), Effect.forever(tick))
      assert.deepStrictEqual(sent.params, { state: "not_required" })
    }))
})

describe("auth/login and auth/logout", () => {
  it.live("auth/login after a refusal starts Letta Code again and reports what is there now", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const home = yield* makeHome(STORED_LOGIN)
      const client = yield* serve(fake, { host: { home } })
      yield* connect(client, initializeTerminal)

      // Nothing to look at again while Letta has refused nothing.
      assert.deepStrictEqual((yield* client.request("auth/login", { methodId: "letta-setup" })).result, {})
      assert.strictEqual(yield* Ref.get(fake.restarts), 0)

      yield* lettaAnswers(fake, REJECTED)
      assert.strictEqual((yield* newSession(client)).error?.code, -32000)
      assert.strictEqual((yield* client.request("auth/status")).result.state, "unauthenticated")

      // The user signed in again in the same place: only `auth/login` says so.
      assert.deepStrictEqual((yield* client.request("auth/login", { methodId: "letta-setup" })).result, {})
      assert.strictEqual(yield* Ref.get(fake.restarts), 1)
      assert.deepStrictEqual(
        Arr.last(yield* statusUpdates(client)),
        Option.some({
          state: "authenticated",
          accounts: [LOGIN_ACCOUNT]
        })
      )

      // An unknown method is refused and changes nothing.
      assert.strictEqual((yield* client.request("auth/login", { methodId: "other" })).error?.code, -32602)
      assert.strictEqual(yield* Ref.get(fake.restarts), 1)
    }))

  it.live("auth/login does not report a sign-in that did not happen", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const client = yield* serve(fake, { config: { auth: "cloud-oauth" }, host: { home: yield* makeHome() } })
      yield* connect(client, initializeTerminal)
      yield* lettaAnswers(fake, MISSING)
      assert.strictEqual((yield* newSession(client)).error?.code, -32000)
      assert.deepStrictEqual((yield* client.request("auth/login", { methodId: "letta-setup" })).result, {})
      assert.deepStrictEqual((yield* client.request("auth/status")).result, { state: "unauthenticated" })
      assert.deepStrictEqual(yield* statusUpdates(client), [])
    }))

  it.live("auth/logout is refused: lacp signs nobody out, and says so", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const home = yield* makeHome(STORED_LOGIN)
      const client = yield* serve(fake, { host: { home } })
      const { status } = yield* connect(client, initializeTerminal)
      const logout = yield* client.request("auth/logout", {})
      assert.strictEqual(logout.error?.code, -32603)
      assert.include(logout.error?.message, "did not sign you out")
      assert.deepStrictEqual(logout.error?.data, { signedOut: false })
      // The login is where it was, and the status says so.
      assert.deepStrictEqual((yield* client.request("auth/status")).result, status.result)
      assert.deepStrictEqual(yield* Effect.provide(Login.storedSettings(home), NodeServices.layer), {
        login: true,
        baseUrl: Option.none()
      })
      assert.deepStrictEqual(yield* statusUpdates(client), [])
      assert.strictEqual(yield* Ref.get(fake.restarts), 0)
    }))
})

describe("ACP v1 is as it was", () => {
  it.live("has no status capability or method, and a refusal restarts and sends nothing", () =>
    Effect.gen(function*() {
      const fake = yield* Fake.make
      const home = yield* makeHome()
      const client = yield* serve(fake, { config: { auth: "cloud-oauth" }, host: { home } })
      const init = yield* client.request("initialize", {
        ...initializeV1,
        clientCapabilities: { ...initializeV1.clientCapabilities, auth: { terminal: true } }
      })
      assert.isUndefined(init.result.agentCapabilities.auth)
      assert.strictEqual(init.result.authMethods[0].id, "letta-setup")
      assert.strictEqual((yield* client.request("auth/status")).error?.code, -32601)
      assert.strictEqual((yield* client.request("auth/logout", {})).error?.code, -32601)

      yield* lettaAnswers(fake, MISSING)
      const refused = yield* client.request("session/new", { cwd: "/work", mcpServers: [] })
      assert.strictEqual(refused.error?.code, -32000)
      yield* writeSettings(home, STORED_LOGIN)
      assert.deepStrictEqual((yield* client.request("authenticate", { methodId: "letta-setup" })).result, {})
      yield* lettaAnswers(fake, undefined)
      assert.isDefined((yield* client.request("session/new", { cwd: "/work", mcpServers: [] })).result.sessionId)
      assert.strictEqual(yield* Ref.get(fake.restarts), 0)
      assert.deepStrictEqual(yield* client.agentNotifications, [])
    }))
})

describe("credentials stay out of frames and logs", () => {
  it.live("an API key and a stored token reach no ACP frame and no log line, at any log level", () =>
    Effect.gen(function*() {
      const lines: Array<string> = []
      const frames: Array<Message> = []
      const logged = Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void lines.push(line))])
      const text = Effect.map(encodeJson(frames), (encoded) => `${encoded}\n${Arr.join(lines, "\n")}`)

      const session = (served: Served) =>
        Effect.gen(function*() {
          const fake = yield* Fake.make
          const client = yield* serve(fake, served)
          const call = (method: string, params?: unknown) =>
            Effect.tap(client.request(method, params), (reply) => Effect.sync(() => void frames.push(reply)))
          yield* call("initialize", initializeTerminal)
          yield* call("auth/status")
          yield* lettaAnswers(fake, REJECTED)
          yield* call("session/new", { cwd: "/work" })
          yield* call("auth/login", { methodId: "letta-setup" })
          yield* call("auth/logout", {})
          yield* lettaAnswers(fake, undefined)
          yield* call("session/new", { cwd: "/work" })
          yield* call("auth/status")
          frames.push(...(yield* client.agentNotifications))
        })

      yield* Effect.gen(function*() {
        yield* session({ config: { auth: "api-key", apiKey: Option.some(Redacted.make(SECRET_KEY)) } })
        yield* session({ host: { env: { LETTA_API_KEY: SECRET_KEY } } })
        yield* session({ host: { home: yield* makeHome({ ...STORED_LOGIN, env: { LETTA_API_KEY: SECRET_KEY } }) } })
      }).pipe(Effect.provide(logged), Effect.provideService(References.MinimumLogLevel, "All"))

      const all = yield* text
      // The check sees what it claims to: status frames, updates, and lacp's own log lines.
      assert.include(all, "auth/status_update")
      assert.include(all, "LETTA_API_KEY from the environment")
      assert.include(all, "ACP v2 negotiated")
      assert.include(all, "Restarting the Letta Code App Server")
      assert.isFalse(Str.includes(all, SECRET_KEY))
      assert.isFalse(Str.includes(all, SECRET_TOKEN))
      assert.isFalse(Str.includes(all, "SECRET"))
    }))
})
