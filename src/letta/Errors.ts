import { Schema } from "effect"

/** No usable `letta` executable was found on this host. */
export class LettaNotFound
  extends Schema.TaggedError<LettaNotFound, { readonly brand: unique symbol }>()("LettaNotFound", {
    message: Schema.String,
    searched: Schema.Array(Schema.String)
  })
{}

/** A `letta` executable was found but is too old or failed its version probe. */
export class LettaUnsupported
  extends Schema.TaggedError<LettaUnsupported, { readonly brand: unique symbol }>()("LettaUnsupported", {
    message: Schema.String,
    command: Schema.String
  })
{}

/** The App Server could not be started or reached. */
export class LettaStartFailed
  extends Schema.TaggedError<LettaStartFailed, { readonly brand: unique symbol }>()("LettaStartFailed", {
    message: Schema.String,
    output: Schema.optionalKey(Schema.String)
  })
{}

/** The App Server connection dropped or the process exited. */
export class LettaDisconnected
  extends Schema.TaggedError<LettaDisconnected, { readonly brand: unique symbol }>()("LettaDisconnected", {
    message: Schema.String
  })
{}

/** A request failed. Only an explicit rejection establishes that the argument was refused. */
export class LettaRequestFailed
  extends Schema.TaggedError<LettaRequestFailed, { readonly brand: unique symbol }>()("LettaRequestFailed", {
    command: Schema.String,
    reason: Schema.Literals(["Rejected", "Timeout", "InvalidResponse", "CliFailure"]),
    message: Schema.String
  })
{}

export type LettaError = LettaNotFound | LettaUnsupported | LettaStartFailed | LettaDisconnected | LettaRequestFailed

const authPattern = /\b(unauthori[sz]ed|401|api key|not logged in|login|credentials|authenticat)/i

const agentNotFoundPattern = /^agent (?:with ID )?(\S+) not found[.!]?$/i

/**
 * Does this failure mean Letta does not have the agent? Letta Code reports only
 * a message (`Agent <id> not found`, on Letta Cloud `Agent with ID <id> not
 * found`), so anything else, a bare 404 included, counts as a failure to look it up.
 */
export const isAgentNotFound = (error: LettaError, agentId: string): boolean =>
  error._tag === "LettaRequestFailed" && error.reason === "Rejected" &&
  agentNotFoundPattern.exec(error.message)?.[1] === agentId

/** Heuristic: does this Letta failure mean the user needs to sign in? */
export const isAuthFailure = (error: LettaError): boolean =>
  (error._tag === "LettaStartFailed" ||
    (error._tag === "LettaRequestFailed" && error.reason !== "Timeout" && error.reason !== "InvalidResponse")) &&
  authPattern.test(`${error.message} ${"output" in error ? error.output ?? "" : ""}`)

// Letta can name the rejected value in quotes or after a colon. A rejected
// read or an "invalid model endpoint" error says nothing about the value.
const rejectedValue =
  /^(?:unsupported|invalid|unknown|unrecognized) (?:model|reasoning effort|effort)(?:[.!]?|: .+| (?:'[^']+'|"[^"]+")[.!]?)$/i

export const isSettingRejected = (error: LettaError): boolean =>
  error._tag === "LettaRequestFailed" && error.reason === "Rejected" &&
  (error.command === "update_model" || error.command === "conversation_update") &&
  !isAuthFailure(error) && rejectedValue.test(error.message)
