/**
 * The agent core's errors, as the ACP server maps them onto JSON-RPC errors.
 */
import { Schema } from "effect"
import { isAgentNotFound, isAuthFailure, type LettaError } from "../letta/Errors.ts"

export class SessionNotFound extends Schema.TaggedError<SessionNotFound, { readonly brand: unique symbol }>()(
  "SessionNotFound",
  { sessionId: Schema.String }
) {}

/** Letta Code could not be reached; `auth` marks failures that need a sign-in. */
export class AgentUnavailable extends Schema.TaggedError<AgentUnavailable, { readonly brand: unique symbol }>()(
  "AgentUnavailable",
  { message: Schema.String, auth: Schema.Boolean }
) {}

/** There is no agent to talk to, or Letta does not have the one asked for. lacp never creates agents. */
export class AgentNotFound extends Schema.TaggedError<AgentNotFound, { readonly brand: unique symbol }>()(
  "AgentNotFound",
  { message: Schema.String }
) {}

export class InvalidConfigValue extends Schema.TaggedError<InvalidConfigValue, { readonly brand: unique symbol }>()(
  "InvalidConfigValue",
  { configId: Schema.String, value: Schema.String }
) {}

export class PromptRejected extends Schema.TaggedError<PromptRejected, { readonly brand: unique symbol }>()(
  "PromptRejected",
  { message: Schema.String }
) {}

/**
 * A prompt with a content type lacp does not take (it advertises the ones it does). Nothing of the prompt
 * was sent to Letta. The error names the type and never carries the content.
 */
export class UnsupportedContent extends Schema.TaggedError<UnsupportedContent, { readonly brand: unique symbol }>()(
  "UnsupportedContent",
  { contentType: Schema.String }
) {}

/**
 * A prompt lacp was still holding (not yet sent to Letta) when its session was
 * cancelled or closed. It never ran.
 */
export class PromptCancelled extends Schema.TaggedError<PromptCancelled, { readonly brand: unique symbol }>()(
  "PromptCancelled",
  { sessionId: Schema.String }
) {}

/**
 * `session/delete` could not record that the session is forgotten, so it is
 * not: it is still listed and can still be opened.
 */
export class SessionNotDeleted extends Schema.TaggedError<SessionNotDeleted, { readonly brand: unique symbol }>()(
  "SessionNotDeleted",
  { sessionId: Schema.String, message: Schema.String }
) {}

export type AgentError =
  | SessionNotFound
  | SessionNotDeleted
  | AgentUnavailable
  | AgentNotFound
  | InvalidConfigValue
  | PromptRejected
  | UnsupportedContent
  | PromptCancelled

export const unavailable = (error: LettaError) =>
  new AgentUnavailable({ message: error.message, auth: isAuthFailure(error) })

/** A failed request about `agentId`: Letta not having the agent, or any other failure. */
export const agentFailure = (agentId: string, hint = "") => (error: LettaError) =>
  isAgentNotFound(error) ? new AgentNotFound({ message: `Letta has no agent ${agentId}${hint}` }) : unavailable(error)

// A rejected request may be a failed read or a backend error. Only blame a value when
// a settings write explicitly rejects the model or its reasoning level.
const rejectedValue = /^(?:unsupported|invalid|unknown|unrecognized) (?:model|reasoning effort|effort)(?:[.!]?|: .+)$/i

export const configFailure = (configId: string, value: string) => (error: LettaError) =>
  error._tag === "LettaRequestFailed" && error.reason === "Rejected" && !isAuthFailure(error) &&
    (error.command === "update_model" || error.command === "conversation_update") && rejectedValue.test(error.message)
    ? new InvalidConfigValue({ configId, value })
    : unavailable(error)
