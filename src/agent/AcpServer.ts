/**
 * The ACP agent surface: version negotiation plus the v1 and v2 method sets,
 * both thin adapters over the version-neutral {@link Agent} core.
 *
 * Each version's surface is a list of features (see `Features.ts`): the
 * capabilities `initialize` advertises and the methods it serves both come
 * from that list.
 *
 * Negotiation follows the v2 rules (which also satisfy v1 clients): the agent
 * selects the highest version it supports that is at or below the requested
 * one. A client that asks for v2 but sends a v1-shaped request is answered as
 * v1, which keeps hybrid clients working.
 */
import { Array as Arr, Context, Effect, Layer, Match, Option, Path, Ref, Result, Schema, SynchronizedRef } from "effect"
import * as Mcp from "../acp/Mcp.ts"
import * as ProjectV1 from "../acp/ProjectV1.ts"
import * as ProjectV2 from "../acp/ProjectV2.ts"
import * as V1 from "../acp/V1.ts"
import * as V2 from "../acp/V2.ts"
import { LacpConfig } from "../Config.ts"
import type { ClientProfile } from "../domain/ClientProfile.ts"
import type { ConfigOption } from "../domain/Events.ts"
import { ErrorCode, RpcError } from "../jsonrpc/JsonRpc.ts"
import * as Method from "../jsonrpc/Method.ts"
import { JsonRpcPeer } from "../jsonrpc/Peer.ts"
import { AGENT_NAME, AGENT_TITLE, VERSION } from "../Version.ts"
import { Agent, type SessionSummary } from "./Agent.ts"
import { AuthStatus, type AuthStatusReport } from "./AuthStatus.ts"
import { AcpClient } from "./Client.ts"
import type { AgentError } from "./Errors.ts"
import * as Features from "./Features.ts"
import { MODE_CONFIG_ID, MODEL_CONFIG_ID } from "./Settings.ts"
import * as Workspace from "./Workspace.ts"

/** The terminal-auth method: the client re-runs `lacp setup`, which runs the host's `letta setup`. */
const SETUP_METHOD_ID = "letta-setup"
const SETUP_NAME = "Sign in to Letta"
const SETUP_DESCRIPTION = "Runs `letta setup` in a terminal to sign in to Letta (once per machine)."

/** Why `auth/logout` is refused. */
const LOGOUT_REFUSED = "lacp did not sign you out. The Letta login belongs to Letta Code on this machine and every "
  + "Letta Code session shares it. To sign out, run `letta` and use /logout."

const agentInfo = { name: AGENT_NAME, title: AGENT_TITLE, version: VERSION }

const InitializeHeader = Schema.Struct({ protocolVersion: Schema.Int })
const decodeHeader = Schema.decodeUnknownEffect(InitializeHeader)
const decodeV1Initialize = Schema.decodeUnknownOption(V1.InitializeRequest)
const decodeV2Initialize = Schema.decodeUnknownOption(V2.InitializeRequest)
const encodeV1Initialize = Schema.encodeEffect(V1.InitializeResponse)
const encodeV2Initialize = Schema.encodeEffect(V2.InitializeResponse)

/** Maps agent-core failures onto JSON-RPC errors. */
const toRpcError: (error: AgentError) => RpcError = Match.type<AgentError>().pipe(
  Match.tagsExhaustive({
    SessionNotFound: (e) => RpcError.resourceNotFound(`Session not found: ${e.sessionId}`, { sessionId: e.sessionId }),
    SessionNotDeleted: (e) => RpcError.internal(e.message),
    AgentNotFound: (e) => RpcError.resourceNotFound(e.message),
    AgentUnavailable: (e) => (e.auth ? RpcError.authRequired(e.message) : RpcError.internal(e.message)),
    InvalidConfigValue: (e) => RpcError.invalidParams({ configId: e.configId, value: e.value }),
    PromptRejected: (e) => RpcError.internal(e.message),
    // The message explains, because a client may show nothing else. It names the type and holds no content.
    UnsupportedContent: (e) =>
      RpcError.of(
        ErrorCode.InvalidParams,
        `Unsupported prompt content: ${e.contentType}. Letta Code has no ${e.contentType} input, so lacp does not `
          + `advertise the ${e.contentType} prompt capability. Nothing was sent to the agent.`,
        { contentType: e.contentType }
      ),
    PromptCancelled: () => RpcError.cancelled()
  })
)

const rpc = <A>(effect: Effect.Effect<A, AgentError>) => Effect.mapError(effect, toRpcError)

const summary = (s: SessionSummary) => ({
  sessionId: s.sessionId,
  cwd: s.cwd,
  title: Option.getOrUndefined(s.title),
  updatedAt: Option.getOrUndefined(s.updatedAt)
})

/** `session/set_model`: removed from the schema in 0.13.5, still sent by some v1 clients. */
const LegacySetModel = Method.request(
  "session/set_model",
  Schema.Struct({ sessionId: Schema.String, modelId: Schema.String }),
  Schema.Struct({})
)

const v1Options = (options: ReadonlyArray<ConfigOption>) => ({
  configOptions: ProjectV1.configOptions(options),
  modes: ProjectV1.modeState(options)
})

export class AcpServer extends Context.Service<AcpServer, {
  /** Serves ACP on the peer's transport until the client disconnects. */
  readonly serve: Effect.Effect<void>
}>()("lacp/agent/AcpServer") {
  static readonly layer = Layer.effect(
    AcpServer,
    Effect.gen(function*() {
      const peer = yield* JsonRpcPeer
      const client = yield* AcpClient
      const agent = yield* Agent
      const config = yield* LacpConfig
      const auth = yield* AuthStatus
      const path = yield* Path.Path
      const surface = yield* Ref.make(Option.none<Method.Dispatcher>())

      /** Terminal auth is only offered where it can work: a terminal-capable client and an interactive login. */
      const offerSetup = (terminalAuth: boolean) =>
        terminalAuth && (config.auth === "host" || config.auth === "cloud-oauth")

      // --- shared by v1 and v2 ---------------------------------------------

      const authenticate = ({ methodId }: { readonly methodId: string }) =>
        methodId === SETUP_METHOD_ID ? Effect.succeed({}) : Effect.fail(RpcError.invalidParams({ methodId }))

      /**
       * `additionalDirectories` says whether a session's roots are reported: v2 advertises them, v1 does not.
       * `run` maps the core's failures, and on v2 also notes what they say about the login.
       */
      const listSessions =
        (additionalDirectories: boolean, run: typeof rpc) =>
        (
          params: { readonly cwd?: string | null | undefined; readonly cursor?: string | null | undefined }
        ) =>
          run(
            agent.listSessions({ cwd: Option.fromNullishOr(params.cwd), cursor: Option.fromNullishOr(params.cursor) })
          )
            .pipe(Effect.map((r) => ({
              sessions: Arr.map(r.sessions, (s) => ({
                ...summary(s),
                ...(additionalDirectories && s.additionalDirectories.length > 0
                  ? { additionalDirectories: s.additionalDirectories }
                  : {})
              })),
              nextCursor: Option.getOrUndefined(r.nextCursor)
            })))

      const closeSession = ({ sessionId }: { readonly sessionId: string }) =>
        agent.closeSession(sessionId).pipe(Effect.as({}))

      // --- v1 ---------------------------------------------------------------

      /** v1 does not advertise `additionalDirectories`, so a v1 session has its directory and nothing else. */
      const NO_ROOTS: ReadonlyArray<string> = []

      /** `session/load` (with the history replayed first) and `session/resume`. */
      const loadV1 = (replay: boolean) => (params: typeof V1.LoadSessionRequest.Type) =>
        Mcp.fromWire(1, params.mcpServers).pipe(
          Effect.flatMap((mcpServers) =>
            rpc(agent.loadSession({
              sessionId: params.sessionId,
              cwd: params.cwd,
              roots: NO_ROOTS,
              replay,
              mcpServers
            }))
          ),
          Effect.map((setup) => v1Options(setup.configOptions))
        )

      /** The v1 surface: each capability is advertised by the feature that handles it. */
      const v1 = Features.surface<V1.AgentCapabilities>({}, [
        Features.advertised((c) => ({ ...c, loadSession: true }), [Method.handle(V1.LoadSession, loadV1(true))]),
        Features.advertised(
          (c) => ({ ...c, promptCapabilities: { image: true, audio: false, embeddedContext: true } }),
          [
            Method.handle(
              V1.Prompt,
              // `$/cancel_request` interrupts this. While the prompt can still be withdrawn,
              // `Agent.prompt` lets it; once the prompt is on its way to Letta it finishes
              // inserting it, and the interrupt is seen here, with the turn's handle in hand,
              // so the turn Letta took is cancelled instead of left running with no owner.
              ({ prompt, sessionId }) =>
                Effect.uninterruptibleMask((restore) =>
                  Effect.gen(function*() {
                    const handle = yield* rpc(agent.prompt(sessionId, prompt))
                    const result = yield* restore(handle.completion).pipe(Effect.onInterrupt(() => handle.cancel))
                    if (result.stopReason === "error") {
                      const error = Option.getOrElse(
                        result.error,
                        () => ({ code: ErrorCode.InternalError, message: "Letta Code failed" })
                      )
                      return yield* RpcError.of(error.code, error.message)
                    }
                    return { stopReason: result.stopReason }
                  })
                )
            ),
            // v1 has no rule for prompts sent during a turn, and its clients may queue a
            // follow-up that way and expect it to run: a v1 cancel ends the running turn only.
            Method.handleNotification(V1.Cancel, ({ sessionId }) => agent.cancel(sessionId, "keep"))
          ]
        ),
        Features.advertised((c) => ({ ...c, mcpCapabilities: { http: true, sse: false } }), [
          Method.handle(V1.NewSession, (params) =>
            Mcp.fromWire(1, params.mcpServers).pipe(
              Effect.flatMap((mcpServers) => rpc(agent.newSession({ cwd: params.cwd, roots: NO_ROOTS, mcpServers }))),
              Effect.map((setup) => ({
                sessionId: setup.sessionId,
                ...v1Options(setup.configOptions)
              }))
            ))
        ]),
        Features.advertised((c) => ({ ...c, sessionCapabilities: { ...c.sessionCapabilities, list: {} } }), [
          Method.handle(V1.ListSessions, listSessions(false, rpc))
        ]),
        Features.advertised((c) => ({ ...c, sessionCapabilities: { ...c.sessionCapabilities, resume: {} } }), [
          Method.handle(V1.ResumeSession, loadV1(false))
        ]),
        Features.advertised((c) => ({ ...c, sessionCapabilities: { ...c.sessionCapabilities, close: {} } }), [
          Method.handle(V1.CloseSession, closeSession)
        ]),
        Features.baseline([
          Method.handle(V1.Authenticate, authenticate),
          Method.handle(
            V1.SetSessionMode,
            ({ modeId, sessionId }) => rpc(agent.setConfigOption(sessionId, MODE_CONFIG_ID, modeId)).pipe(Effect.as({}))
          ),
          Method.handle(
            LegacySetModel,
            ({ modelId, sessionId }) =>
              rpc(agent.setConfigOption(sessionId, MODEL_CONFIG_ID, modelId)).pipe(Effect.as({}))
          ),
          Method.handle(V1.SetSessionConfigOption, (params) =>
            "type" in params
              ? Effect.fail(
                RpcError.invalidParams({ configId: params.configId, reason: "boolean options are not supported" })
              )
              : rpc(agent.setConfigOption(params.sessionId, params.configId, params.value)).pipe(
                Effect.map((options) => ({ configOptions: ProjectV1.configOptions(options) }))
              ))
        ])
      ])

      // --- v2 ---------------------------------------------------------------

      /** v2 `session/resume` must report the current foreground state before responding. */
      const snapshot = (sessionId: string) =>
        agent.foreground(sessionId).pipe(
          Effect.flatMap((state) => client.emit(sessionId, { _tag: "State", state }))
        )

      /**
       * A v2 request's `additionalDirectories` as the session's roots. A path
       * that is not absolute is `-32602`, and nothing is opened: the spec says
       * each MUST be absolute, and a relative one names no directory.
       */
      const rootsOf = (directories: ReadonlyArray<string> | null | undefined) =>
        Result.match(Workspace.fromWire(path, directories), {
          onFailure: (invalid) =>
            Effect.fail(RpcError.invalidParams({ additionalDirectories: invalid.path, reason: invalid.reason })),
          onSuccess: (roots) => Effect.succeed(roots)
        })

      // Authentication status (v2 only). It is the whole connection's, and lacp only reads it:
      // the login belongs to the host's Letta Code (see AuthStatus.ts).

      /** The last status this client was sent. None until it asks: a client that never asks is sent no update. */
      const authSent = yield* SynchronizedRef.make(Option.none<V2.AuthStatusSnapshot>())
      const sameAuthStatus = Schema.toEquivalence(V2.AuthStatusSnapshot)

      const authSnapshot = (status: AuthStatusReport): V2.AuthStatusSnapshot => ({
        state: status.state,
        ...(status.accounts.length > 0 ? { accounts: status.accounts } : {})
      })

      /** `auth/status_update`, when the status differs from the last one sent. */
      const sendAuthUpdate = (status: AuthStatusReport, isCurrent: () => boolean, markPublished: Effect.Effect<void>) =>
        SynchronizedRef.updateEffect(authSent, (last) => {
          // A status query can supersede this notification while it waits for the lock.
          if (!isCurrent()) return Effect.succeed(last)
          const next = authSnapshot(status)
          const sent = Option.isNone(last) || sameAuthStatus(last.value, next)
            ? Effect.succeed(last)
            : peer.notify(V2.AuthStatusUpdate, next).pipe(Effect.as(Option.some(next)))
          return sent.pipe(Effect.tap(markPublished))
        })

      /** `auth/status`. From the first one on, lacp follows the status for this client. */
      const authStatus = auth.listen(sendAuthUpdate).pipe(
        Effect.andThen(SynchronizedRef.modifyEffect(
          authSent,
          () => Effect.map(auth.current, (status) => [authSnapshot(status), Option.some(authSnapshot(status))] as const)
        ))
      )

      /** {@link rpc} for a v2 request that needs Letta: a refusal for want of a credential is noted. */
      const observed = <A>(effect: Effect.Effect<A, AgentError>) =>
        auth.settle.pipe(
          Effect.andThen(effect),
          Effect.tapError((error) => error._tag === "AgentUnavailable" && error.auth ? auth.refused : Effect.void),
          Effect.mapError(toRpcError)
        )

      /** {@link observed} for a request that starts a session, which Letta does only with a credential it accepts. */
      const started = <A>(effect: Effect.Effect<A, AgentError>) =>
        observed(effect).pipe(Effect.tap(() => auth.accepted))

      /** The v2 surface for one client: its profile says whether it shows one session's options for all models. */
      const v2 = (profile: ClientProfile) => {
        const everyModel = profile.quirks.everyModelOptions
        return Features.surface<V2.AgentCapabilities>({}, [
          Features.advertised(
            (c) => ({ ...c, session: { ...c.session, prompt: { image: {}, embeddedContext: {} } } }),
            [
              Method.handle(V2.Prompt, ({ idempotencyKey, prompt, sessionId }) =>
                // Once inserted, a v2 prompt must not be answered with an error, so the
                // receipt is produced uninterruptibly. What the prompt waits for before it is
                // sent stays interruptible (see Agent.prompt), so it can be withdrawn.
                // A retry of a key gets the receipt of the key's first prompt; the key
                // itself is never sent back.
                //
                // A `$/cancel_request` that lands while the prompt is on its way to Letta has
                // been answered `-32800` by the peer already. The turn Letta took is then
                // cancelled, so the client is not left with a turn it believes it withdrew.
                Effect.uninterruptibleMask((restore) =>
                  rpc(agent.prompt(sessionId, prompt, Option.fromNullishOr(idempotencyKey))).pipe(
                    Effect.tap((handle) => restore(Effect.void).pipe(Effect.onInterrupt(() => handle.cancel))),
                    Effect.map((handle) => ({ messageId: handle.messageId }))
                  )
                )),
              // v2: a cancel also covers the prompts received before it that are not inserted
              // yet. They are answered with -32800 and never reach Letta.
              Method.handleNotification(V2.Cancel, ({ sessionId }) => agent.cancel(sessionId, "reject"))
            ]
          ),
          // Session setup carries two capabilities: the client's MCP servers, and its additional
          // directories, which lacp tells the agent and those servers about and grants nothing for
          // (see Workspace.ts).
          Features.advertised((c) => ({
            ...c,
            session: { ...c.session, mcp: { stdio: {}, http: {} }, additionalDirectories: {} }
          }), [
            Method.handle(
              V2.NewSession,
              (params) =>
                Effect.all([Mcp.fromWire(2, params.mcpServers), rootsOf(params.additionalDirectories)]).pipe(
                  Effect.flatMap(([mcpServers, roots]) =>
                    started(agent.newSession({ cwd: params.cwd, roots, mcpServers }))
                  ),
                  Effect.map((setup) => ({
                    sessionId: setup.sessionId,
                    configOptions: ProjectV2.configOptions(setup.configOptions, everyModel),
                    availableCommands: ProjectV2.commands(setup.commands)
                  }))
                )
            ),
            Method.handle(V2.ResumeSession, (params) => {
              const replayFrom = params.replayFrom
              if (replayFrom !== undefined && replayFrom !== null && replayFrom.type !== "start") {
                return Effect.fail(RpcError.invalidParams({ replayFrom }))
              }
              return Effect.all([Mcp.fromWire(2, params.mcpServers), rootsOf(params.additionalDirectories)]).pipe(
                Effect.flatMap(([mcpServers, roots]) =>
                  started(agent.loadSession({
                    sessionId: params.sessionId,
                    cwd: params.cwd,
                    roots,
                    replay: replayFrom?.type === "start",
                    mcpServers
                  }))
                ),
                Effect.tap((setup) => snapshot(setup.sessionId)),
                Effect.map((setup) => ({
                  configOptions: ProjectV2.configOptions(setup.configOptions, everyModel),
                  availableCommands: ProjectV2.commands(setup.commands)
                }))
              )
            })
          ]),
          // Forget only: the session leaves `session/list` and no longer opens here. Its Letta
          // conversation is not deleted, archived or changed (see `Agent.deleteSession`).
          Features.advertised((c) => ({ ...c, session: { ...c.session, delete: {} } }), [
            Method.handle(V2.DeleteSession, ({ sessionId }) => rpc(agent.deleteSession(sessionId)).pipe(Effect.as({})))
          ]),
          // Head forks only: the child is a new session on a copy Letta makes of the conversation
          // (see `Agent.forkSession`). No cursors are announced, so every cut point is refused.
          Features.advertised((c) => ({ ...c, session: { ...c.session, fork: {} } }), [
            Method.handle(V2.ForkSession, (params) => {
              const cutPoint = V2.forkCutPoint(params)
              if (Option.isSome(cutPoint)) {
                return Effect.fail(RpcError.invalidParams({
                  field: cutPoint.value,
                  reason: "lacp forks a session at its latest position only and announces no cursors to fork at"
                }))
              }
              return Effect.all([
                Mcp.fromWire(2, params.mcpServers ?? undefined),
                rootsOf(params.additionalDirectories)
              ]).pipe(
                Effect.flatMap(([mcpServers, roots]) =>
                  started(agent.forkSession({ sessionId: params.sessionId, cwd: params.cwd, roots, mcpServers }))
                ),
                Effect.map((setup) => ({
                  sessionId: setup.sessionId,
                  configOptions: ProjectV2.configOptions(setup.configOptions, everyModel),
                  availableCommands: ProjectV2.commands(setup.commands)
                }))
              )
            })
          ]),
          // Read-only: which credential Letta Code would use and what Letta last said about it.
          // Answering never asks Letta to check the credential, and is never `-32000`.
          Features.advertised((c) => ({ ...c, auth: { ...c.auth, status: {} } }), [
            Method.handle(V2.AuthStatus, () => authStatus)
          ]),
          Features.baseline([
            // The client ran `lacp setup` in its terminal and says it is done. lacp looks again.
            Method.handle(V2.Login, (params) => authenticate(params).pipe(Effect.tap(() => auth.signedIn))),
            // Refused, not answered: lacp signs nobody out. The login is Letta Code's own and every
            // other Letta Code session on the machine uses it, so `{}` would report a sign-out
            // that did not happen.
            Method.handle(V2.Logout, () =>
              Effect.logInfo("auth/logout refused: lacp does not sign out of Letta").pipe(
                Effect.andThen(Effect.fail(RpcError.internal(LOGOUT_REFUSED, { signedOut: false })))
              )),
            Method.handle(V2.ListSessions, listSessions(true, observed)),
            Method.handle(V2.CloseSession, closeSession),
            Method.handle(
              V2.SetSessionConfigOption,
              (params) =>
                params.type !== "id" || typeof params.value !== "string"
                  ? Effect.fail(RpcError.invalidParams({ configId: params.configId, type: params.type }))
                  : rpc(agent.setConfigOption(params.sessionId, params.configId, params.value)).pipe(
                    Effect.map((options) => ({ configOptions: ProjectV2.configOptions(options, everyModel) }))
                  )
            )
          ])
        ])
      }

      // --- initialize -------------------------------------------------------

      const initialize = Effect.fnUntraced(function*(raw: unknown): Effect.fn.Return<unknown, RpcError> {
        if (Option.isSome(yield* Ref.get(surface))) {
          return yield* RpcError.invalidRequest({ reason: "already initialized" })
        }
        const { protocolVersion: requested } = yield* decodeHeader(raw ?? {}).pipe(
          Effect.mapError((e) => RpcError.invalidParams({ reason: e.message }))
        )
        const v2Request = config.maxAcpVersion >= 2 && requested >= 2 ? decodeV2Initialize(raw) : Option.none()

        if (Option.isSome(v2Request)) {
          const profile = V2.clientProfile(v2Request.value)
          const { capabilities, dispatcher } = v2(profile)
          yield* client.select(profile)
          yield* Ref.set(surface, Option.some(dispatcher))
          yield* Effect.logInfo(`ACP v2 negotiated with ${v2Request.value.info.name} ${v2Request.value.info.version}`)
          yield* agent.warmup
          return yield* encodeV2Initialize({
            protocolVersion: V2.PROTOCOL_VERSION,
            info: agentInfo,
            capabilities,
            authMethods: offerSetup(profile.capabilities.terminalAuth)
              ? [{
                type: "terminal",
                methodId: SETUP_METHOD_ID,
                name: SETUP_NAME,
                description: SETUP_DESCRIPTION,
                args: ["setup"]
              }]
              : []
          }).pipe(Effect.mapError((e) => RpcError.internal(e.message)))
        }

        if (requested < 1 && config.maxAcpVersion >= 2) {
          return yield* RpcError.of(ErrorCode.UnsupportedProtocolVersion, "Unsupported protocol version", {
            requested,
            supported: [1, 2]
          })
        }

        const v1Request = Option.getOrElse(
          decodeV1Initialize(raw),
          (): V1.InitializeRequest => ({ protocolVersion: requested })
        )
        const profile = V1.clientProfile(v1Request)
        yield* client.select(profile)
        yield* Ref.set(surface, Option.some(v1.dispatcher))
        const name = v1Request.clientInfo?.name ?? "an unnamed client"
        yield* Effect.logInfo(`ACP v1 negotiated with ${name} (requested v${requested})`)
        yield* agent.warmup
        return yield* encodeV1Initialize({
          protocolVersion: V1.PROTOCOL_VERSION,
          agentCapabilities: v1.capabilities,
          authMethods: offerSetup(profile.capabilities.terminalAuth)
            ? [{
              type: "terminal",
              id: SETUP_METHOD_ID,
              name: SETUP_NAME,
              description: SETUP_DESCRIPTION,
              args: ["setup"]
            }]
            : [],
          agentInfo
        }).pipe(Effect.mapError((e) => RpcError.internal(e.message)))
      })

      const dispatcher: Method.Dispatcher = {
        request: (method) =>
          Option.some((params: unknown) =>
            method === V1.Initialize.name
              ? initialize(params)
              : Ref.get(surface).pipe(
                Effect.flatMap(Option.match({
                  onNone: () => Effect.fail(RpcError.invalidRequest({ reason: "the connection is not initialized" })),
                  onSome: (d) =>
                    Option.match(d.request(method), {
                      onNone: () => Effect.fail(RpcError.methodNotFound(method)),
                      onSome: (run) => run(params)
                    })
                }))
              )
          ),
        notification: (method) =>
          Option.some((params: unknown) =>
            Ref.get(surface).pipe(
              Effect.flatMap(Option.match({
                onNone: () => Effect.logDebug(`Ignoring ${method} before initialize`),
                onSome: (d) =>
                  Option.match(d.notification(method), {
                    onNone: () => Effect.logDebug(`Ignoring unknown notification ${method}`),
                    onSome: (run) => run(params)
                  })
              }))
            )
          )
      }

      return AcpServer.of({ serve: peer.serve(dispatcher) })
    })
  )
}
