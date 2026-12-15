import { assert, describe, it } from "@effect/vitest"
import { Option } from "effect"
import { onAcceptance, onFinish, onStart, Phase } from "../src/agent/Turn.ts"
import type { TurnFinished } from "../src/letta/Protocol.ts"

const finish: TurnFinished = {
  type: "turn_finished",
  runtime: { conversation_id: "conversation", agent_id: "agent" },
  stop_reason: "end_turn"
}

describe("turn phase transitions", () => {
  it("keeps an early finish through a start before acknowledgement", () => {
    const initial = Phase.Submitted({ started: false, early: Option.none() })
    const early = onFinish(initial, finish)
    assert.isFalse(early.handle)
    const started = onStart(early.next)
    assert.deepStrictEqual(started, Phase.Submitted({ started: true, early: Option.some(finish) }))
    assert.strictEqual(onAcceptance(started, true)._tag, "Running")
  })

  it("only handles a finish after dequeue or immediate acceptance", () => {
    const initial = Phase.Submitted({ started: false, early: Option.none() })
    const queued = onAcceptance(initial, true)
    assert.strictEqual(queued._tag, "Queued")
    assert.isFalse(onFinish(queued, finish).handle)
    assert.isTrue(onFinish(onStart(queued), finish).handle)
    assert.isTrue(onFinish(onAcceptance(initial, false), finish).handle)
  })

  it("preserves a held result through late start and acceptance signals", () => {
    const held = Phase.Held({ result: { stopReason: "end_turn", error: Option.none() }, followUp: false })
    assert.strictEqual(onAcceptance(onStart(held), false), held)
    assert.isTrue(onFinish(held, finish).handle)
  })
})
