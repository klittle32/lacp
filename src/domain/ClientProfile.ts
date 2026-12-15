/**
 * The client on the other end of the connection, resolved once at
 * `initialize`: the negotiated protocol version, what the client said it
 * supports, and the quirks of clients known by name.
 *
 * The shape is version-neutral. `acp/V1.ts` and `acp/V2.ts` each read their
 * own `initialize` request into it, so the core and the projectors can ask
 * "does this client support X" without knowing the wire version.
 */
import { Option, Record as Rec, String as Str } from "effect"

export type ProtocolVersion = 1 | 2

export interface ClientInfo {
  readonly name: string
  readonly version: string
}

/** What the client said it supports, in `initialize`. */
export interface ClientCapabilities {
  /** The client can run a terminal auth method (it re-runs the agent with the method's arguments). */
  readonly terminalAuth: boolean
  /** The client's protocol version has `notice` updates and the client did not rule them out. */
  readonly notices: boolean
  /** The elicitation modes the client can present. */
  readonly elicitation: { readonly form: boolean; readonly url: boolean }
}

interface QuirkRule {
  /** Why lacp treats this client differently. */
  readonly reason: string
  /** The protocol version the quirk was observed on; it does not apply on another. */
  readonly protocolVersion: ProtocolVersion
  /** Whether a client of this name has the quirk. */
  readonly appliesTo: (clientName: string) => boolean
}

/**
 * Every behaviour lacp changes because of who the client is, not because of
 * what it advertised. A new name check belongs here, with its reason.
 */
export const QUIRKS = {
  /** Send each notice as a finished tool call instead of a `notice` update. */
  noticesAsToolCalls: {
    reason: "The v2 draft needs no capability for `notice` updates, but T3 Code, built on an earlier draft, "
      + "shows each one as an \"Unsupported ACP update\" row without its text.",
    protocolVersion: 2,
    appliesTo: (name) => name === "t3-code"
  },
  requiresPromptUpdate: {
    reason: "T3 Code ignores idle until a user message marks the turn accepted. With prompt echoes off, "
      + "send just the message id so the next prompt can start.",
    protocolVersion: 2,
    appliesTo: (name) => name === "t3-code"
  },
  /** Offer one session's config options with every model's choices. */
  everyModelOptions: {
    reason: "T3 Code (as `t3-code` and the `t3-code-provider-*` connections it checks providers with) opens a "
      + "session per provider and offers its options with every model in its picker, before a thread's own "
      + "session exists.",
    protocolVersion: 2,
    appliesTo: Str.startsWith("t3-code")
  }
} as const satisfies Record<string, QuirkRule>

export type Quirk = keyof typeof QUIRKS

/** Which quirks apply to this client. */
export type Quirks = { readonly [K in Quirk]: boolean }

export interface ClientProfile {
  readonly protocolVersion: ProtocolVersion
  /** The client's name and version. A v1 client may leave them out. */
  readonly client: Option.Option<ClientInfo>
  readonly capabilities: ClientCapabilities
  readonly quirks: Quirks
}

/** Resolves the profile of a client: its quirks follow from its name and protocol version. */
export const make = (
  client: {
    readonly protocolVersion: ProtocolVersion
    readonly client: Option.Option<ClientInfo>
    readonly capabilities: ClientCapabilities
  }
): ClientProfile => ({
  protocolVersion: client.protocolVersion,
  client: client.client,
  capabilities: client.capabilities,
  quirks: Rec.map(
    QUIRKS,
    (rule: QuirkRule) =>
      rule.protocolVersion === client.protocolVersion
      && Option.exists(client.client, (info) => rule.appliesTo(info.name))
  )
})

/** Whether `notice` updates reach the user as notices on this client. */
export const presentsNotices = (profile: ClientProfile): boolean =>
  profile.capabilities.notices && !profile.quirks.noticesAsToolCalls

/**
 * Whether the agent's questions reach the user as a form on this client: a v2
 * client that advertised form elicitation. A v1 client is never asked, whatever
 * it advertised.
 */
export const presentsForms = (profile: ClientProfile): boolean =>
  profile.protocolVersion === 2 && profile.capabilities.elicitation.form
