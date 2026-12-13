/**
 * The ACP client, as seen by the agent core.
 *
 * The core emits version-neutral events and asks for permission; this service
 * projects both onto whichever protocol version `initialize` negotiated.
 */
import { Context, Effect, Layer, Option, Ref } from "effect"
import { SecureRandom } from "effect/crypto/SecureRandom"
import * as ProjectV1 from "../acp/ProjectV1.ts"
import * as ProjectV2 from "../acp/ProjectV2.ts"
import * as V1 from "../acp/V1.ts"
import * as V2 from "../acp/V2.ts"
import { LacpConfig } from "../Config.ts"
import type { ClientProfile } from "../domain/ClientProfile.ts"
import type { PermissionDecision, PermissionRequest, SessionEvent } from "../domain/Events.ts"
import { JsonRpcPeer } from "../jsonrpc/Peer.ts"

type Selected =
  | { readonly version: 1; readonly profile: ClientProfile; readonly projector: ProjectV1.ProjectorV1 }
  | { readonly version: 2; readonly profile: ClientProfile; readonly projector: ProjectV2.ProjectorV2 }

export class AcpClient extends Context.Service<AcpClient, {
  /** Fixes the client's profile, and with it the protocol surface, at `initialize`. */
  select(profile: ClientProfile): Effect.Effect<void>
  /**
   * The profile `initialize` resolved (none before it): the protocol version,
   * the client's capabilities and its known quirks. Read it to decide whether
   * this client supports a feature.
   */
  readonly profile: Effect.Effect<Option.Option<ClientProfile>>
  emit(sessionId: string, event: SessionEvent): Effect.Effect<void>
  requestPermission(sessionId: string, request: PermissionRequest): Effect.Effect<PermissionDecision>
}>()("lacp/agent/AcpClient") {
  static readonly layer = Layer.effect(
    AcpClient,
    Effect.gen(function*() {
      const peer = yield* JsonRpcPeer
      const config = yield* LacpConfig
      const crypto = yield* SecureRandom
      const selected = yield* Ref.make(Option.none<Selected>())

      const decision = (outcome: { readonly outcome: string; readonly optionId?: string }): PermissionDecision =>
        outcome.outcome === "selected" && outcome.optionId !== undefined
          ? { _tag: "Selected", optionId: outcome.optionId }
          : { _tag: "Cancelled" }

      return AcpClient.of({
        select: Effect.fnUntraced(function*(profile) {
          const projector: Selected = profile.protocolVersion === 1
            ? { version: 1, profile, projector: ProjectV1.makeProjector(ProjectV1.features(profile)) }
            : {
              version: 2,
              profile,
              projector: ProjectV2.makeProjector(ProjectV2.features(profile, {
                echoPrompts: config.echoPrompts,
                noticeIdPrefix: `notice-${yield* crypto.uuidV4()}`
              }))
            }
          yield* Ref.set(selected, Option.some(projector))
        }),
        profile: Effect.map(Ref.get(selected), Option.map((s) => s.profile)),
        emit: Effect.fnUntraced(function*(sessionId, event) {
          const surface = yield* Ref.get(selected)
          if (Option.isNone(surface)) return
          if (surface.value.version === 1) {
            for (const update of surface.value.projector.project(sessionId, event)) {
              yield* peer.notify(V1.Update, { sessionId, update })
            }
          } else {
            for (const update of surface.value.projector.project(event)) {
              yield* peer.notify(V2.Update, { sessionId, update })
            }
          }
        }),
        requestPermission: Effect.fnUntraced(function*(sessionId, request) {
          const surface = yield* Ref.get(selected)
          if (Option.isNone(surface)) return { _tag: "Cancelled" } as const
          const response = surface.value.version === 1
            ? yield* peer.request(
              V1.RequestPermission,
              ProjectV1.permissionParams(surface.value.projector, sessionId, request)
            )
            : yield* peer.request(V2.RequestPermission, ProjectV2.permissionParams(sessionId, request))
          return decision(response.outcome)
        }, (effect) =>
          effect.pipe(
            Effect.catch((error) =>
              Effect.logWarning(`session/request_permission failed: ${error.message}`).pipe(
                Effect.as<PermissionDecision>({ _tag: "Cancelled" })
              )
            )
          ))
      })
    })
  )
}
