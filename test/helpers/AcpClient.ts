/**
 * A scripted ACP client for tests: it talks JSON-RPC to the server over an
 * in-memory transport, records every `session/update`, and answers the
 * agent's own requests (permissions) with a configurable policy.
 */
import { NodePath, NodeServices } from "@effect/platform-node"
import {
  Array as Arr,
  type Cause,
  Chunk,
  Context,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  pipe,
  PubSub,
  Queue,
  Ref,
  Schema
} from "effect"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { FetchHttpClient } from "effect/http"
import { AcpServer } from "../../src/agent/AcpServer.ts"
import { Agent } from "../../src/agent/Agent.ts"
import { AgentResolver } from "../../src/agent/AgentResolver.ts"
import { AuthStatus } from "../../src/agent/AuthStatus.ts"
import { AcpClient } from "../../src/agent/Client.ts"
import { SessionIds } from "../../src/agent/SessionIds.ts"
import { Settings } from "../../src/agent/Settings.ts"
import { LacpConfig, type LacpConfigShape } from "../../src/Config.ts"
import type { ClientProfile } from "../../src/domain/ClientProfile.ts"
import { Host, type HostShape } from "../../src/Host.ts"
import { JsonRpcPeer } from "../../src/jsonrpc/Peer.ts"
import { Transport } from "../../src/jsonrpc/Transport.ts"
import { LettaAppServer } from "../../src/letta/AppServer.ts"
import { McpBridges } from "../../src/mcp/Bridge.ts"
import { AGENT_ID, type FakeLetta } from "./FakeLetta.ts"

/** What an App Server layer may depend on in tests. */
type LettaAppServerDeps = LacpConfig | Host | NodeServices.NodeServices

const Json = Schema.fromJsonString(Schema.Unknown)

export interface Message {
  readonly jsonrpc: "2.0"
  readonly id?: number | string | null
  readonly method?: string
  readonly params?: any
  readonly result?: any
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown }
}

export interface StartedRequest {
  readonly id: number
  readonly response: Effect.Effect<Message>
}

/** One JSON-RPC message on the connection: `agent` is what lacp wrote, `client` what this client wrote. */
export interface WireMessage {
  readonly from: "agent" | "client"
  readonly message: Message
}

export type PermissionPolicy = (params: any) => unknown

export interface TestClient {
  /** The agent core behind the server, for what it reports that the wire does not carry. */
  readonly agent: Agent["Service"]
  request(method: string, params?: unknown): Effect.Effect<Message>
  /**
   * Sends a request now, so that it reaches the server before anything sent
   * later, and returns its id and a way to await its response.
   */
  start(method: string, params?: unknown): Effect.Effect<StartedRequest>
  /** Returns once the server has read and dispatched everything sent so far. */
  readonly dispatched: Effect.Effect<void>
  notify(method: string, params?: unknown): Effect.Effect<void>
  /** Answers a request of the agent that the policy left unanswered. */
  respond(id: Message["id"], result: unknown): Effect.Effect<void>
  /** Sends a raw line. */
  raw(line: string): Effect.Effect<void>
  /** The next message the server wrote that matches. */
  next(predicate: (message: Message) => boolean): Effect.Effect<Message>
  /** All `session/update` payloads so far. */
  readonly updates: Effect.Effect<ReadonlyArray<any>>
  /** Waits for a `session/update` whose `update` matches, at or after index `from`. */
  update(predicate: (update: any) => boolean, from?: number): Effect.Effect<any>
  /** Agent-to-client requests received so far. */
  readonly agentRequests: Effect.Effect<ReadonlyArray<Message>>
  /** Agent-to-client notifications other than `session/update` received so far (`$/cancel_request`). */
  readonly agentNotifications: Effect.Effect<ReadonlyArray<Message>>
  /** Every message either side wrote, in the order the client saw or sent it. */
  readonly wire: Effect.Effect<ReadonlyArray<WireMessage>>
  setPermissionPolicy(policy: PermissionPolicy): Effect.Effect<void>
  /** The client profile the server resolved at `initialize` (none before it). */
  readonly profile: Effect.Effect<Option.Option<ClientProfile>>
}

/** What a policy returns to leave the agent's request unanswered. */
export const UNANSWERED = Symbol.for("lacp/test/unanswered")

/** Leaves every permission request open. */
export const unanswered: PermissionPolicy = () => UNANSWERED

export const allowOnce: PermissionPolicy = (params) => ({
  outcome: { outcome: "selected", optionId: params.options.find((o: any) => o.kind === "allow_once").optionId }
})

/** Starts a full server (real AcpServer/Agent/peer) wired to `fake`, set up (as usual) with an agent to talk to. */
export const start = (fake: FakeLetta, config: Partial<LacpConfigShape> = {}, host: Partial<HostShape> = {}) =>
  startWith(LettaAppServer.layerConnection(fake.connection, fake.cli, fake.restart), {
    // A test that holds an answer back is not to be read as Letta dropping it (see `letta/Dropped.ts`).
    config: { agentId: Option.some(AGENT_ID), droppedAnswerGrace: Option.some(Duration.hours(1)), ...config },
    host: { home: "/nonexistent-home", cwd: "/work", ...host }
  })

/** Starts a full server on any App Server layer. */
export const startWith = <E>(
  appServer: Layer.Layer<LettaAppServer, E, Exclude<LettaAppServerDeps, never>>,
  options: { readonly config?: Partial<LacpConfigShape>; readonly host?: Partial<HostShape> }
) =>
  Effect.gen(function*() {
    const input = yield* Queue.unbounded<string, Cause.Done>()
    const output = yield* Queue.unbounded<string>()
    const messages = yield* PubSub.unbounded<Message>()
    const updates = yield* Ref.make(Chunk.empty<any>())
    const agentRequests = yield* Ref.make(Chunk.empty<Message>())
    const agentNotifications = yield* Ref.make(Chunk.empty<Message>())
    const wire = yield* Ref.make(Chunk.empty<WireMessage>())
    const policy = yield* Ref.make<PermissionPolicy>(allowOnce)
    const pending = new Map<number, Deferred.Deferred<Message>>()
    let nextId = 1000

    const layer = AcpServer.layer.pipe(
      Layer.provideMerge(Agent.layer),
      Layer.provide(Settings.layer),
      Layer.provide(SessionIds.layer),
      Layer.provide(AgentResolver.layer),
      Layer.provide(McpBridges.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(AuthStatus.layer),
      Layer.provide(appServer),
      Layer.provideMerge(AcpClient.layer),
      Layer.provide(JsonRpcPeer.layer),
      Layer.provide(Transport.layerQueues({ input, output })),
      Layer.provide(LacpConfig.layerTest(options.config ?? {})),
      Layer.provide(Host.layerTest(options.host ?? {})),
      // Paths follow the described host (POSIX `/work` by default), whatever platform runs the tests.
      Layer.provide(options.host?.platform === "win32" ? NodePath.layerWin32 : NodePath.layerPosix),
      Layer.provide(NodeServices.layer),
      Layer.provide(SecureRandom.layerWebCrypto),
      Layer.provide(Digest.layerWebCrypto)
    )
    const context = yield* Layer.build(layer)
    const server = Context.get(context, AcpServer)
    yield* Effect.forkScoped(server.serve)

    const write = (message: Message) =>
      Schema.encodeEffect(Json)(message).pipe(
        Effect.orDie,
        Effect.tap(() => Ref.update(wire, Chunk.append<WireMessage>({ from: "client", message }))),
        Effect.flatMap((encoded) => Queue.offer(input, encoded)),
        Effect.asVoid
      )

    yield* Effect.forkScoped(
      Effect.forever(
        Effect.gen(function*() {
          const line = yield* Queue.take(output)
          const message = (yield* Schema.decodeEffect(Json)(line).pipe(Effect.orDie)) as Message
          // Subscribers can inspect history immediately after waking. Never
          // publish a request before it is recorded or after answering it.
          yield* Ref.update(wire, Chunk.append<WireMessage>({ from: "agent", message }))
          if (message.method === "session/update") {
            yield* Ref.update(updates, Chunk.append(message.params))
          } else if (message.method !== undefined && message.id !== undefined) {
            yield* Ref.update(agentRequests, Chunk.append(message))
          } else if (message.method !== undefined) {
            yield* Ref.update(agentNotifications, Chunk.append(message))
          }
          yield* PubSub.publish(messages, message)
          if (message.method !== undefined && message.id !== undefined) {
            const answer = (yield* Ref.get(policy))(message.params)
            if (answer !== UNANSWERED) yield* write({ jsonrpc: "2.0", id: message.id, result: answer })
          } else if (message.method === undefined && typeof message.id === "number") {
            const waiter = pending.get(message.id)
            pending.delete(message.id)
            if (waiter !== undefined) yield* Deferred.succeed(waiter, message)
          }
        })
      )
    )

    const startRequest = (method: string, params?: unknown): Effect.Effect<StartedRequest> =>
      Effect.gen(function*() {
        const id = nextId++
        const waiter = yield* Deferred.make<Message>()
        pending.set(id, waiter)
        yield* write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })
        return { id, response: Deferred.await(waiter) }
      })

    const client: TestClient = {
      agent: Context.get(context, Agent),
      request: (method, params) => startRequest(method, params).pipe(Effect.flatMap((started) => started.response)),
      start: startRequest,
      // The server reads requests in order and answers an unknown method without doing anything.
      dispatched: startRequest("test/dispatched").pipe(
        Effect.flatMap((started) => started.response),
        Effect.asVoid
      ),
      notify: (method, params) => write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }),
      respond: (id, result) =>
        id === undefined
          ? Effect.die(new Error("respond needs an id"))
          : write({ jsonrpc: "2.0", id, result }),
      raw: (line) => Queue.offer(input, line).pipe(Effect.asVoid),
      next: (predicate) =>
        Effect.gen(function*() {
          const subscription = yield* PubSub.subscribe(messages)
          while (true) {
            const message = yield* PubSub.take(subscription)
            if (predicate(message)) return message
          }
        }).pipe(Effect.scoped),
      updates: Ref.get(updates).pipe(Effect.map((all) => Arr.map(Chunk.toReadonlyArray(all), (p) => p.update))),
      update: (predicate, from = 0) =>
        Effect.gen(function*() {
          const subscription = yield* PubSub.subscribe(messages)
          // An update may already be recorded when its notification arrives. Only the history
          // determines which updates the cursor includes. Publication just wakes the reader.
          let cursor = from
          while (true) {
            const history = yield* Ref.get(updates)
            const found = pipe(history, Chunk.drop(cursor), Chunk.findFirst((params) => predicate(params.update)))
            if (Option.isSome(found)) return found.value.update
            cursor = Math.max(cursor, history.length)
            yield* PubSub.take(subscription)
          }
        }).pipe(Effect.scoped),
      agentRequests: Ref.get(agentRequests).pipe(Effect.map(Chunk.toReadonlyArray)),
      agentNotifications: Ref.get(agentNotifications).pipe(Effect.map(Chunk.toReadonlyArray)),
      wire: Ref.get(wire).pipe(Effect.map(Chunk.toReadonlyArray)),
      setPermissionPolicy: (p) => Ref.set(policy, p),
      profile: Context.get(context, AcpClient).profile
    }
    return client
  })

export const initializeV1 = {
  protocolVersion: 1,
  clientInfo: { name: "test-client", version: "1.0.0" },
  clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true }
}

/** A new empty directory. */
export const projectDir = Effect.flatMap(
  FileSystem.FileSystem,
  (fs) => fs.makeTempDirectory({ prefix: "lacp-project-" })
).pipe(Effect.provide(NodeServices.layer))

/** T3 Code's hybrid request: v2 fields plus v1 fields. */
export const initializeHybrid = {
  protocolVersion: 2,
  info: { name: "t3-code", version: "0.0.0" },
  capabilities: { elicitation: { form: {}, url: {} } },
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "t3-code", version: "0.0.0" }
}

/** A prompt of one text block. */
export const text = (value: string) => [{ type: "text", text: value }]

/** A command Letta received that submits a prompt. */
export const isInput = (c: any) => c.type === "input" && c.payload.kind === "create_message"

/** The `state_update` that ends a turn. */
export const idle = (u: any) => u.sessionUpdate === "state_update" && u.state === "idle"

/**
 * T3 Nightly's `settleIdleWork` inputs when `followAgentWorkState` is on
 * (`provider-acp` adapter). Idle alone is not enough: T3 also needs
 * `workAccepted` (from `user_message` / `user_message_chunk`) or
 * `interrupted`, and no open agent requests (permissions / elicitation).
 */
export interface T3SettleState {
  readonly workAccepted: boolean
  readonly interrupted: boolean
  readonly finalized: boolean
  readonly agentWork: { readonly state: string; readonly stopReason?: string } | null
  readonly openAgentRequests: number
}

/** Whether T3 would finalize the turn under `settleIdleWork`. */
export const t3WouldSettle = (s: T3SettleState): boolean =>
  !s.finalized
  && (s.workAccepted || s.interrupted)
  && s.agentWork?.state === "idle"
  && s.openAgentRequests === 0

/**
 * Folds ACP `session/update` payloads the way T3's follow-agent-work path
 * does: `user_message` sets `workAccepted` and forces `running` (T3 returns
 * without settling), and a later `idle` is what settle reads. If `idle`
 * arrives before any user message, settle stays closed even after a late
 * `user_message` rewrites work to `running`.
 */
export const foldT3Settle = (
  updates: ReadonlyArray<any>,
  openAgentRequests = 0
): T3SettleState => {
  let workAccepted = false
  let agentWork: T3SettleState["agentWork"] = null
  for (const update of updates) {
    if (update.sessionUpdate === "user_message" || update.sessionUpdate === "user_message_chunk") {
      workAccepted = true
      agentWork = { state: "running" }
      continue
    }
    if (update.sessionUpdate === "state_update") {
      agentWork = update.state === "idle"
        ? { state: "idle", stopReason: update.stopReason }
        : { state: update.state }
    }
  }
  return {
    workAccepted,
    interrupted: false,
    finalized: false,
    agentWork,
    openAgentRequests
  }
}

/** The commands of `type` sent to Letta so far. */
export const sent = (fake: FakeLetta, type: string) =>
  Ref.get(fake.commands).pipe(Effect.map((all) => Arr.filter(all, (c) => c.type === type) as Array<any>))

/** A started server with a v1 client and one new session. */
export const setupV1 = (fake: FakeLetta, config: Partial<LacpConfigShape> = {}) =>
  Effect.gen(function*() {
    const client = yield* start(fake, config)
    yield* client.request("initialize", initializeV1)
    const created = yield* client.request("session/new", { cwd: "/work", mcpServers: [] })
    return { client, sessionId: created.result.sessionId as string, created }
  })

/** A started server with a v2 (T3 Code) client and one new session. */
export const setupV2 = (fake: FakeLetta, config: Partial<LacpConfigShape> = {}) =>
  Effect.gen(function*() {
    const client = yield* start(fake, config)
    yield* client.request("initialize", initializeHybrid)
    const created = yield* client.request("session/new", { cwd: "/work" })
    return { client, sessionId: created.result.sessionId as string, created }
  })
