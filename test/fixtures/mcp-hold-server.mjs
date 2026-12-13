#!/usr/bin/env node
// A stdio MCP server whose tool calls stay in flight until a test ends them
// (newline-delimited JSON-RPC).
//
// Tools: `hold` (answers only once `release` is called with the same key),
// `release` (ends a held call), and `cancelled` (the keys of the held calls
// the client cancelled with notifications/cancelled, as a JSON array).
import { createInterface } from "node:readline"

const tools = [
  {
    name: "hold",
    description: "Answer once released",
    inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] }
  },
  {
    name: "release",
    description: "End a held call",
    inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] }
  },
  { name: "cancelled", description: "List the cancelled calls", inputSchema: { type: "object" } }
]
/** Held calls: key -> request id. */
const held = new Map()
const cancelled = []
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n")
const text = (value) => ({ content: [{ type: "text", text: value }] })

const handle = (message) => {
  const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result })
  switch (message.method) {
    case "initialize":
      return reply({
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "hold", version: "1.0.0" }
      })
    case "ping":
      return reply({})
    case "tools/list":
      return reply({ tools })
    case "notifications/cancelled": {
      for (const [key, id] of held) {
        if (id !== message.params.requestId) continue
        held.delete(key)
        cancelled.push(key)
      }
      return
    }
    case "tools/call": {
      const { name, arguments: args = {} } = message.params
      if (name === "hold") return held.set(args.key, message.id)
      if (name === "release") {
        const id = held.get(args.key)
        held.delete(args.key)
        if (id !== undefined) send({ jsonrpc: "2.0", id, result: text(`released ${args.key}`) })
        return reply(text(id === undefined ? "not held" : "ok"))
      }
      if (name === "cancelled") return reply(text(JSON.stringify(cancelled)))
      return reply({ ...text(`unknown tool ${name}`), isError: true })
    }
    default:
      if (message.id !== undefined) {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } })
      }
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() !== "") handle(JSON.parse(line))
})
