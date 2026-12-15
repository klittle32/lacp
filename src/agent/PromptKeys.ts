/**
 * Idempotency keys of prompts: the message id a key stands for.
 *
 * A client may send a prompt with a key and send it again with the same key
 * when it does not know whether the first attempt arrived. The key's prompt is
 * inserted once, and every attempt is answered with the same message id.
 *
 * The message id is derived from the session and the key (a UUIDv5), so the id
 * is all lacp has to remember: Letta stores it with the user message (as its
 * `otid`), and the session's record lists the ids of the keyed prompts Letta
 * accepted. The session record and Letta receive only the derived id. Opt-in raw ACP traces include the original request.
 */
import { Array as Arr, Effect, pipe, String as Str } from "effect"
import * as Digest from "effect/crypto/Digest"
import * as Hex from "effect/encoding/Hex"

/** lacp's UUIDv5 namespace (0cc91594-6515-4e56-beb3-c23b204f3342). Changing it makes every stored key a new one. */
const NAMESPACE = Uint8Array.of(
  0x0c,
  0xc9,
  0x15,
  0x94,
  0x65,
  0x15,
  0x4e,
  0x56,
  0xbe,
  0xb3,
  0xc2,
  0x3b,
  0x20,
  0x4f,
  0x33,
  0x42
)

/** How many keyed prompts a session's record remembers: the latest ones. */
export const RECORDED_PROMPTS = 4096

const encoder = new TextEncoder()

/** The UUIDv5 (RFC 9562) of `name` in `namespace`, as its 16 bytes. */
const uuidV5 = Effect.fnUntraced(function*(digest: Digest.Digest["Service"], namespace: Uint8Array, name: string) {
  const named = encoder.encode(name)
  const data = new Uint8Array(namespace.length + named.length)
  data.set(namespace)
  data.set(named, namespace.length)
  const uuid = (yield* digest.digest(Digest.sha1, data)).slice(0, 16)
  uuid[6] = ((uuid[6] ?? 0) & 0x0f) | 0x50
  uuid[8] = ((uuid[8] ?? 0) & 0x3f) | 0x80
  return uuid
})

const format = (uuid: Uint8Array) => {
  const hex = Hex.encode(uuid)
  const part = (start: number, end: number) => pipe(hex, Str.slice(start, end))
  return `${part(0, 8)}-${part(8, 12)}-${part(12, 16)}-${part(16, 20)}-${part(20, 32)}`
}

/**
 * The id of the user message a key inserts in a session. Keys are scoped to
 * their session: the same key in another session is another message.
 */
export const messageId = Effect.fnUntraced(function*(
  digest: Digest.Digest["Service"],
  sessionId: string,
  key: string
) {
  const session = yield* uuidV5(digest, NAMESPACE, sessionId)
  return format(yield* uuidV5(digest, session, key))
})

/** `ids` with `id` as the latest, without the oldest beyond {@link RECORDED_PROMPTS}. */
export const remember = (ids: ReadonlyArray<string>, id: string): ReadonlyArray<string> =>
  Arr.contains(ids, id) ? ids : Arr.takeRight([...ids, id], RECORDED_PROMPTS)
