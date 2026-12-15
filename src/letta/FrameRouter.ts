/** Scope-owned subscriptions for unsolicited App Server frames. */
import { Effect, Option, PubSub } from "effect"
import type { Frame } from "./AppServer.ts"

export const make = Effect.sync(() => {
  type Channel = PubSub.PubSub<Frame>
  // New conversations have no id until runtime_start answers. During
  // startup they still need to see early replay and device status.
  const pending = new Set<Channel>()
  const conversations = new Map<string, Set<Channel>>()

  const watch = Effect.fnUntraced(function*(target: Option.Option<string>) {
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
      Option.match(target, {
        onNone: () =>
          Effect.sync(() => {
            pending.add(channel)
          }),
        onSome: bind
      }),
      () => Effect.sync(() => {
        closed = true
        remove()
      })
    )
    return { subscription, bind }
  })

  const publish = (frame: Frame) => Effect.suspend(() => {
    const id = frame.header.runtime?.conversation_id ?? frame.header.conversation_id
    const targets = id === undefined ? undefined : conversations.get(id)
    // Snapshot both sets before yielding so a concurrent bind cannot
    // duplicate delivery or leave a gap between startup and normal routing.
    const channels = [...pending, ...targets ?? []]
    return Effect.forEach(channels, (channel) => PubSub.publish(channel, frame), { discard: true })
  })
  return {
    publish,
    watch,
    subscribe: watch(Option.none()).pipe(Effect.map((listener) => listener.subscription))
  }
})
export type FrameRouter = Effect.Success<typeof make>
