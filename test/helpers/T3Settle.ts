/**
 * T3 Code's turn settlement, replayed over a recorded ACP v2 wire (#75).
 *
 * T3 Code's ACP adapter (`packages/provider-acp/src/server/adapter.ts` in
 * pingdotgg/t3code at c6ee9f7, nightly 0.1.17-nightly.20261215) follows the
 * agent's work state for every registry agent that negotiates ACP v2
 * (`followAgentWorkState`), lacp included. The `session/prompt` response does
 * not end a turn. `settleIdleWork` does, and only when every gate holds:
 *
 * - the agent negotiated protocol 2,
 * - the turn is not finalized,
 * - a `user_message` or `user_message_chunk` marked the work accepted,
 * - the agent's last `state_update` is `idle`,
 * - no `session/request_permission` or `elicitation/create` is open. One
 *   closes only when the client answers it: T3 Code ignores `$/cancel_request`.
 *
 * It checks on each idle and each answered request. A user message also sets
 * the work back to `running`. Output, a user message or `running` with no
 * turn open starts a continuation run, which needs an idle of its own.
 */
import type { Message, WireMessage } from "./AcpClient.ts"

export type Status = "completed" | "failed" | "cancelled"

export interface Settled {
  /** The id of the `session/prompt` that began the turn. */
  readonly prompt: Message["id"]
  readonly status: Status
  /** The wire index of the message that settled it. */
  readonly at: number
}

export interface T3View {
  readonly settled: ReadonlyArray<Settled>
  /** The turn T3 Code would still show as working, and which gates kept it open. */
  readonly open?: {
    readonly prompt: Message["id"]
    readonly workAccepted: boolean
    readonly agentWork: string | undefined
    readonly openRequests: number
  }
  /** Wire indices of updates that would start a continuation run after a turn settled. */
  readonly reopened: ReadonlyArray<number>
}

const HELD = new Set(["session/request_permission", "elicitation/create"])
const FAILED = new Set(["error", "refusal", "max_tokens", "max_turn_requests"])
const OUTPUT = new Set(["tool_call", "tool_call_update", "plan", "plan_update", "agent_message", "agent_thought"])

const isOutput = (update: any) =>
  OUTPUT.has(update.sessionUpdate)
  || ((update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk")
    && (update.content?.text ?? "").length > 0)

const isUserMessage = (update: any) =>
  update.sessionUpdate === "user_message" || update.sessionUpdate === "user_message_chunk"

const statusOf = (stopReason: string | undefined): Status =>
  stopReason === "cancelled" ? "cancelled" : FAILED.has(stopReason ?? "") ? "failed" : "completed"

export const replay = (wire: ReadonlyArray<WireMessage>): T3View => {
  const requests = new Set<Message["id"]>()
  const settled: Array<Settled> = []
  const reopened: Array<number> = []
  const created = new Set<Message["id"]>()
  let initialize: Message["id"]
  let follows = false
  let session: string | undefined
  let agentWork: any
  let turn: { readonly prompt: Message["id"]; workAccepted: boolean } | undefined

  const settle = (at: number) => {
    if (!follows || turn === undefined || !turn.workAccepted || agentWork?.state !== "idle" || requests.size > 0) {
      return
    }
    settled.push({ prompt: turn.prompt, status: statusOf(agentWork.stopReason), at })
    turn = undefined
  }

  for (let at = 0; at < wire.length; at++) {
    const { from, message } = wire[at]!
    if (from === "client") {
      if (message.method === "initialize") initialize = message.id
      if (message.method === "session/new") created.add(message.id)
      if (message.method === "session/resume" || message.method === "session/load") {
        session = message.params.sessionId
        agentWork = undefined
      }
      // T3 Code opens its turn before it sends the prompt.
      if (message.method === "session/prompt") turn = { prompt: message.id, workAccepted: false }
      if (message.method === undefined && requests.delete(message.id)) settle(at)
      continue
    }
    if (message.method === undefined) {
      if (message.id === initialize) follows = message.result?.protocolVersion === 2
      if (created.has(message.id) && message.result !== undefined) {
        session = message.result.sessionId
        agentWork = undefined
      }
      continue
    }
    if (HELD.has(message.method) && message.id !== undefined) {
      requests.add(message.id)
      continue
    }
    if (message.method !== "session/update" || message.params.sessionId !== session) continue
    const update = message.params.update
    if (update.sessionUpdate === "state_update") agentWork = update
    if (isUserMessage(update)) {
      agentWork = { sessionUpdate: "state_update", state: "running" }
      if (turn !== undefined) {
        turn.workAccepted = true
        continue
      }
    }
    if (turn !== undefined && update.sessionUpdate === "state_update" && update.state === "idle") settle(at)
    else if (
      turn === undefined
      && (isOutput(update) || isUserMessage(update)
        || (update.sessionUpdate === "state_update" && update.state === "running"))
    ) reopened.push(at)
  }

  return {
    settled,
    reopened,
    ...(turn === undefined ? {} : {
      open: {
        prompt: turn.prompt,
        workAccepted: turn.workAccepted,
        agentWork: agentWork?.state,
        openRequests: requests.size
      }
    })
  }
}
