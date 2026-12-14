// A scripted OpenAI-compatible model for the end-to-end tests, served on a free
// port (printed on stdout). Letta Code reaches it as an LM Studio endpoint.
//
// - "SPAWN_WORKER" makes the agent start a background subagent with the Agent tool. It sends no
//   subagent_type: Letta Code 0.34.54 rejects "general-purpose" and uses its default harness when omitted.
// - The subagent ("WORKER_TASK") answers after SCRIPTED_MODEL_WORKER_MS (default 1500).
// - The follow-up turn Letta runs with the subagent's <task-notification> reports.
// - "FAIL_ONCE" fails the first request for it with HTTP 503 (Letta retries), then answers.
// - "THINK_ALOUD" answers with reasoning ("Thinking it over.") and then text ("Thought about it.").
// - "SLOW_ANSWER" answers "Slow answer." after SCRIPTED_MODEL_SLOW_MS (default 3000), so a test can act
//   while the turn is running.
// - "ASK_USER" makes the agent ask the user one question with the AskUserQuestion tool, when Letta offers
//   it ("No question tool was offered." otherwise). After the tool's receipt the agent says it is waiting.
// - The turn Letta runs for the answer (a <task-notification> with an <ask-user-question-response>)
//   reports it: "ANSWER answered: {...}" with the answers by question, or "ANSWER dismissed".
// - "CALL_TOOL {"name": …, "args": {…}}" (the JSON runs to the end of its line) makes the agent call that
//   tool once, and then report what it returned: "TOOL_RETURNED: …" (its first 400 characters).
//   "No such tool was offered: NAME (offered: …)" when Letta does not offer it.
// - "QUOTE_CONTEXT needle" answers with every line of the request's system prompt and user messages that
//   contains the needle, or "NOT_IN_CONTEXT". It is how a test reads what the model was told; what the
//   model said itself and what its tools returned are left out.
// - "DESCRIBE_INPUT" answers "INPUT_PARTS " and a JSON list of the content parts of the last user message
//   as this endpoint received them: "text" for a text part, and any other part whole, with every long
//   string cut to its length (`data:image/png;base64,<N chars>` for a data URL). It is how a test sees
//   which media reached the model, without the media.
// - Anything else (titles, reflection) gets "ok".
//
// It serves two models. Letta Code's LM Studio provider reads `type` from `/api/v0/models`: "vlm" makes
// a model take images ("mock-vision-model"), and any other makes it text only ("mock-model"). Letta Code
// 0.34.98 replaces an image for a text-only model with the text "(image omitted: model does not support
// images)" before the request, so this endpoint sees a "text" part in its place.
import http from "node:http"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const textOf = (message) =>
  typeof message?.content === "string"
    ? message.content
    : Array.isArray(message?.content)
    ? message.content.map((part) => part.text ?? "").join("")
    : ""

const clipped = (value) =>
  typeof value === "string"
    ? value.length <= 48
      ? value
      : value.startsWith("data:") && value.includes(",")
      ? `${value.slice(0, value.indexOf(",") + 1)}<${value.length - value.indexOf(",") - 1} chars>`
      : `<${value.length} chars>`
    : Array.isArray(value)
    ? value.map(clipped)
    : value !== null && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, clipped(inner)]))
    : value

/** The parts of a message's content, without their text or media (see "DESCRIBE_INPUT"). */
const partsOf = (message) =>
  Array.isArray(message?.content)
    ? message.content.map((part) => (part?.type === "text" ? "text" : clipped(part)))
    : ["text"]

const chunk = (delta, finish = null) =>
  `data: ${
    JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })
  }\n\n`

let failedOnce = false

const QUESTIONS = [{
  question: "Which library should we use?",
  header: "Library",
  options: [
    { label: "Effect", description: "Typed effects" },
    { label: "Plain promises", description: "No dependency" }
  ]
}]

/** The reply inside the notification that answers a question: `{ status, answers? }`. */
const questionReply = (text) => {
  const body = text.split("<ask-user-question-response>")[1]?.split("</ask-user-question-response>")[0]
  if (body === undefined) return undefined
  return JSON.parse(body.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"))
}

const reply = async (body) => {
  const messages = body.messages ?? []
  const last = messages.at(-1)
  const lastUser = [...messages].reverse().find((m) => m.role === "user")
  const user = textOf(lastUser)
  if (user.includes("DESCRIBE_INPUT")) return [{ content: `INPUT_PARTS ${JSON.stringify(partsOf(lastUser))}` }]
  if (user.includes("FAIL_ONCE")) {
    if (failedOnce) return [{ content: "Recovered after a retry." }]
    failedOnce = true
    return { status: 503, error: "The scripted model is overloaded" }
  }
  const answered = questionReply(user)
  if (answered !== undefined) {
    return [{
      content: answered.status === "answered"
        ? `ANSWER answered: ${JSON.stringify(answered.answers)}`
        : `ANSWER ${answered.status}`
    }]
  }
  if (user.includes("ASK_USER")) {
    if (last?.role === "tool") return [{ content: "Asked; waiting for the answer." }]
    if (!(body.tools ?? []).some((t) => t.function?.name === "AskUserQuestion")) {
      return [{ content: "No question tool was offered." }]
    }
    return [{
      tool_calls: [{
        index: 0,
        id: `call_ask_${Date.now()}`,
        type: "function",
        function: { name: "AskUserQuestion", arguments: JSON.stringify({ questions: QUESTIONS }) }
      }]
    }]
  }
  if (user.includes("CALL_TOOL ")) {
    if (last?.role === "tool") return [{ content: `TOOL_RETURNED: ${textOf(last).slice(0, 400)}` }]
    const call = JSON.parse(user.split("CALL_TOOL ")[1].split("\n")[0])
    const offered = (body.tools ?? []).map((t) => t.function?.name)
    if (!offered.includes(call.name)) {
      return [{ content: `No such tool was offered: ${call.name} (offered: ${offered.join(", ")})` }]
    }
    return [{
      tool_calls: [{
        index: 0,
        id: `call_tool_${Date.now()}`,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) }
      }]
    }]
  }
  if (user.includes("QUOTE_CONTEXT ")) {
    const needle = user.split("QUOTE_CONTEXT ")[1].split("\n")[0].trim()
    const lines = messages
      .filter((m) => m.role !== "assistant" && m.role !== "tool")
      .flatMap((m) => textOf(m).split("\n"))
      .filter((line) => line.includes(needle) && !line.includes("QUOTE_CONTEXT"))
    return [{ content: lines.length > 0 ? lines.join("\n") : "NOT_IN_CONTEXT" }]
  }
  if (last?.role === "tool") return [{ content: "Started a worker; it will report back." }]
  if (user.includes("<task-notification>")) {
    return [{ reasoning_content: "The worker finished." }, { content: "Here is the listing: a.txt b.txt" }]
  }
  if (user.includes("WORKER_TASK")) {
    await sleep(Number(process.env.SCRIPTED_MODEL_WORKER_MS ?? 1500))
    return [{ content: "a.txt b.txt" }]
  }
  if (user.includes("SPAWN_WORKER")) {
    const tool = (body.tools ?? []).some((t) => t.function?.name === "Agent") ? "Agent" : "Task"
    const args = {
      description: "List directory",
      prompt: "WORKER_TASK list the directory"
    }
    return [{
      tool_calls: [{
        index: 0,
        id: "call_agent_1",
        type: "function",
        function: { name: tool, arguments: JSON.stringify(args) }
      }]
    }]
  }
  if (user.includes("SLOW_ANSWER")) {
    await sleep(Number(process.env.SCRIPTED_MODEL_SLOW_MS ?? 3000))
    return [{ content: "Slow answer." }]
  }
  if (user.includes("THINK_ALOUD")) {
    return [{ reasoning_content: "Thinking it over." }, { content: "Thought about it." }]
  }
  return [{ content: "ok" }]
}

const server = http.createServer(async (req, res) => {
  let raw = ""
  for await (const part of req) raw += part
  if (req.method === "GET" && req.url.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" })
    return res.end(JSON.stringify({
      object: "list",
      data: [
        { id: "mock-model", object: "model", type: "llm" },
        { id: "mock-vision-model", object: "model", type: "vlm" }
      ]
    }))
  }
  if (req.method !== "POST" || !req.url.includes("/chat/completions")) {
    res.writeHead(404)
    return res.end()
  }
  const deltas = await reply(JSON.parse(raw))
  if (!Array.isArray(deltas)) {
    res.writeHead(deltas.status, { "content-type": "application/json" })
    return res.end(JSON.stringify({ error: { message: deltas.error, type: "server_error" } }))
  }
  res.writeHead(200, { "content-type": "text/event-stream" })
  for (const delta of deltas) res.write(chunk({ role: "assistant", ...delta }))
  res.write(chunk({}, deltas.some((d) => d.tool_calls) ? "tool_calls" : "stop"))
  res.end("data: [DONE]\n\n")
})
server.listen(0, "127.0.0.1", () => console.log(server.address().port))
