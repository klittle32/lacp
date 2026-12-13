/**
 * The agent's surface as a list of features: each one pairs what `initialize`
 * advertises with the handlers that implement it.
 *
 * The advertised capabilities and the registered methods are both read from
 * the same list, so a capability cannot be advertised without its handlers,
 * and removing a feature removes both.
 */
import { Array as Arr, Function as Fn } from "effect"
import * as Method from "../jsonrpc/Method.ts"

export interface Feature<Capabilities> {
  /** Adds this feature's part to the advertised capabilities. */
  readonly advertise: (capabilities: Capabilities) => Capabilities
  /** The methods that implement it. */
  readonly handlers: Arr.NonEmptyReadonlyArray<Method.Handler>
}

/** A capability and the handlers behind it. */
export const advertised = <Capabilities>(
  advertise: (capabilities: Capabilities) => Capabilities,
  handlers: Arr.NonEmptyReadonlyArray<Method.Handler>
): Feature<Capabilities> => ({ advertise, handlers })

/** Methods every client of the protocol version may call: the protocol has no capability for them. */
export const baseline = <Capabilities>(
  handlers: Arr.NonEmptyReadonlyArray<Method.Handler>
): Feature<Capabilities> => ({ advertise: Fn.identity, handlers })

export interface Surface<Capabilities> {
  readonly capabilities: Capabilities
  readonly dispatcher: Method.Dispatcher
}

/** The capabilities to advertise and the dispatcher to serve, for one set of features. */
export const surface = <Capabilities>(
  none: Capabilities,
  features: ReadonlyArray<Feature<Capabilities>>
): Surface<Capabilities> => ({
  capabilities: Arr.reduce(features, none, (capabilities, feature) => feature.advertise(capabilities)),
  dispatcher: Method.router(Arr.flatMap(features, (feature) => feature.handlers))
})
