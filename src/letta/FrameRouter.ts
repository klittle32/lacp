/** Scope-owned subscriptions for unsolicited App Server frames. */
import { Effect, PubSub } from "effect"
import type { Frame } from "./AppServer.ts"

export const make = Effect.sync(() => {
  type Channel = PubSub.PubSub<Frame>
  // The authoritative conversation id arrives after early replay and device status.
  const pending = new Set<Channel>()
  const conversations = new Map<string, Set<Channel>>()

  const watch = Effect.gen(function*() {
    const channel = yield* PubSub.unbounded<Frame>()
    const subscription = yield* PubSub.subscribe(channel)
    let current: string | undefined
    let closed = false
    const remove = () => {
      if (current === undefined) {
        pending.delete(channel)
        return
      }
      const group = conversations.get(current)
      if (group === undefined) return
      group.delete(channel)
      if (group.size === 0) conversations.delete(current)
    }
    const bind = (id: string) => Effect.sync(() => {
      if (closed || id === current) return
      remove()
      current = id
      const group = conversations.get(id) ?? new Set<Channel>()
      group.add(channel)
      conversations.set(id, group)
    })
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        pending.add(channel)
      }),
      () => Effect.sync(() => {
        closed = true
        remove()
      })
    )
    return { subscription, bind }
  })

  const publish = (frame: Frame) => Effect.sync(() => {
    const id = frame.header.runtime?.conversation_id ?? frame.header.conversation_id
    const targets = id === undefined ? undefined : conversations.get(id)
    // All channels are unbounded. Deliver to both disjoint sets in one step so a
    // concurrent bind, scope closure or interruption cannot split a broadcast.
    // A woken subscriber can bind synchronously. Snapshot before the first wake-up.
    const listeners = [...pending, ...targets ?? []]
    for (const channel of listeners) PubSub.publishUnsafe(channel, frame)
  })
  return {
    publish,
    watch,
    subscribe: watch.pipe(Effect.map((listener) => listener.subscription))
  }
})
export type FrameRouter = Effect.Success<typeof make>
