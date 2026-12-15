import { assert, describe, it } from "@effect/vitest"
import { Option } from "effect"
import { onAcceptance, onFinish, onStart, Phase } from "../src/agent/Turn.ts"
import type { TurnFinished } from "../src/letta/Protocol.ts"

const finish: TurnFinished = {
  type: "turn_finished",
  runtime: { conversation_id: "conversation", agent_id: "agent" },
  stop_reason: "end_turn"
}

const initial = Phase.Submitted({ started: false, early: Option.none() })

describe("turn phase transitions", () => {
  it("does not give a queued prompt the finish that preceded its start", () => {
    const early = onFinish(initial, finish)
    assert.isFalse(early.handle)
    assert.deepStrictEqual(onAcceptance(early.next, true), { next: Phase.Queued(), early: Option.none() })
    const accepted = onAcceptance(onStart(early.next), true)
    assert.deepStrictEqual(accepted, { next: Phase.Running(), early: Option.none() })
    assert.isTrue(onFinish(accepted.next, finish).handle)
  })

  it("keeps the queued prompt's own finish across another start signal and consumes it once", () => {
    const earlier = onFinish(initial, { ...finish, stop_reason: "cancelled" })
    const own = onFinish(onStart(earlier.next), finish)
    assert.isFalse(own.handle)
    const accepted = onAcceptance(onStart(own.next), true)
    assert.deepStrictEqual(accepted, { next: Phase.Running(), early: Option.some(finish) })
    assert.isTrue(Option.isNone(onAcceptance(accepted.next, true).early))
  })

  it("allows immediate acceptance to own a finish without a separate start signal", () => {
    const accepted = onAcceptance(onFinish(initial, finish).next, false)
    assert.deepStrictEqual(accepted, { next: Phase.Running(), early: Option.some(finish) })
  })

  it("only handles a finish after dequeue or immediate acceptance", () => {
    const queued = onAcceptance(initial, true).next
    assert.strictEqual(queued._tag, "Queued")
    assert.isFalse(onFinish(queued, finish).handle)
    assert.isTrue(onFinish(onStart(queued), finish).handle)
    assert.isTrue(onFinish(onAcceptance(initial, false).next, finish).handle)
  })

  it("preserves a held result through late start and acceptance signals", () => {
    const held = Phase.Held({ result: { stopReason: "end_turn", error: Option.none() }, followUp: false })
    assert.strictEqual(onAcceptance(onStart(held), false).next, held)
    assert.isTrue(onFinish(held, finish).handle)
  })
})
