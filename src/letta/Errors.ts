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

/**
 * Letta Code: `Agent <id> not found`. Letta Cloud wraps the same detail in an
 * HTTP envelope (`404 {"detail":"Agent with ID <id> not found"}`). The id must
 * be the one we asked for; a bare 404 or an auth string that merely contains
 * "agent" and "not found" is not a missing-agent decision.
 */
const agentNotFoundPattern = /\bagent(?: with ID)? (\S+) not found\b/i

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

/**
 * Letta names a rejected model or effort in quotes, after a colon, or as
 * `Model not found. Provide a valid model_id...` from the App Server. BYOK
 * effort uses `letta model set`, which fails as `CliFailure` with
 * `Invalid reasoning effort '…'`.
 */
const rejectedValue =
  /^(?:(?:unsupported|invalid|unknown|unrecognized) (?:model|reasoning effort|effort)(?:[.!]?|: .+| (?:'[^']+'|"[^"]+")[.!]?)|model not found\b.*)$/i

const isModelSetCli = (command: string) => /(^|\s)model set(\s|$)/.test(command)

export const isSettingRejected = (error: LettaError): boolean => {
  if (error._tag !== "LettaRequestFailed" || isAuthFailure(error) || !rejectedValue.test(error.message)) {
    return false
  }
  if (error.reason === "Rejected") {
    return error.command === "update_model" || error.command === "conversation_update"
  }
  return error.reason === "CliFailure" && isModelSetCli(error.command)
}
