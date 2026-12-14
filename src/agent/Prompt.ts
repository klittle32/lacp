/**
 * Converts ACP prompt content into a Letta `MessageCreate` content payload,
 * and recognises Letta slash commands typed into the prompt.
 */
import { Array as Arr, Match, Option, pipe, Result, String as Str } from "effect"
import type { ContentBlock } from "../acp/Content.ts"
import type { Command } from "../domain/Events.ts"
import type { MessageContentPart } from "../letta/Protocol.ts"

const fileUriPath = (
  uri: string
) => (Str.startsWith(uri, "file://") ? decodeURIComponent(Str.slice(uri, "file://".length)) : uri)

/**
 * A block lacp sends on. An `audio` block is not one: Letta Code 0.34.98 takes it and drops it without a
 * word (the model request and the stored message keep the text only), so lacp does not advertise the
 * `audio` prompt capability and answers a prompt that has one with an error (`unsupported`).
 */
export type SupportedBlock = Exclude<ContentBlock, { readonly type: "audio" }>

const isSupported = (block: ContentBlock): block is SupportedBlock => block.type !== "audio"

/** The blocks of a prompt lacp can send on, or the content type of the first one it cannot. */
export const supported = (
  blocks: ReadonlyArray<ContentBlock>
): Result.Result<ReadonlyArray<SupportedBlock>, ContentBlock["type"]> => {
  const accepted = Arr.filter(blocks, isSupported)
  return pipe(
    Arr.findFirst(blocks, (block) => !isSupported(block)),
    Option.match({ onNone: () => Result.succeed(accepted), onSome: (block) => Result.fail(block.type) })
  )
}

/**
 * Renders one block for the model. Images become image parts; everything else becomes text.
 *
 * An image is sent whatever the session's model is. Letta Code 0.34.98 tells a model that takes no images
 * that one was omitted, keeps the image in the stored message, and reports no model's input types, so there
 * is nothing here to refuse on (#35).
 */
const part: (block: SupportedBlock) => MessageContentPart = Match.type<SupportedBlock>().pipe(
  Match.discriminatorsExhaustive("type")({
    text: (block): MessageContentPart => ({ type: "text", text: block.text }),
    image: (block): MessageContentPart => ({
      type: "image",
      source: { type: "base64", media_type: block.mimeType, data: block.data }
    }),
    resource_link: (block): MessageContentPart => ({ type: "text", text: `@${fileUriPath(block.uri)}` }),
    resource: (block): MessageContentPart => {
      const path = fileUriPath(block.resource.uri)
      return "text" in block.resource
        ? { type: "text", text: `<file path="${path}">\n${block.resource.text}\n</file>` }
        : { type: "text", text: `[A binary attachment was omitted: ${path}]` }
    }
  })
)

/** Letta accepts a plain string or content parts; plain text stays a string. */
export const toLettaContent = (blocks: ReadonlyArray<SupportedBlock>): string | ReadonlyArray<MessageContentPart> => {
  const parts = Arr.map(blocks, part)
  if (Arr.every(parts, (p) => p.type === "text")) {
    return pipe(
      parts,
      Arr.map((p) => ("text" in p ? p.text : "")),
      Arr.join("\n\n")
    )
  }
  return parts
}

/**
 * Puts a `<system-reminder>` of lacp's before a prompt, as its own text part.
 * Letta Code puts its own reminders before a user message the same way, and
 * every reader of the stored message drops them (`Translator.stripInjected`).
 */
export const withReminder = (
  reminder: string,
  content: string | ReadonlyArray<MessageContentPart>
): ReadonlyArray<MessageContentPart> => [
  { type: "text", text: reminder },
  ...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content)
]

/** The prompt as plain text (for slash-command detection). */
export const plainText = (blocks: ReadonlyArray<ContentBlock>) =>
  pipe(
    blocks,
    Arr.flatMap((b) => (b.type === "text" ? [b.text] : [])),
    Arr.join("\n"),
    Str.trim
  )

/** `/name rest` where `name` is an advertised command. */
export const slashCommand = (
  text: string,
  commands: ReadonlyArray<Command>
): Option.Option<{ readonly name: string; readonly args: string }> => {
  const match = /^\/([\w:.-]+)(?:\s+([\s\S]*))?$/.exec(text)
  const name = match?.[1]
  if (name === undefined || !Arr.some(commands, (c) => c.name === name)) return Option.none()
  return Option.some({ name, args: Str.trim(match?.[2] ?? "") })
}
