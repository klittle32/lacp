/**
 * `scripts/acp-schema-diff.ts`: the comparison behind `npm run acp:check`, on
 * small hand-made schemas, and once against the vendored upstream files.
 */
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import {
  type Category,
  checkVendored,
  compare,
  type Comparison,
  type Finding,
  type JsonSchemaDocument,
  type JsonSchemaNode,
  lacpSurface,
  render,
  type Side,
  upstreamSurface
} from "../scripts/acp-schema-diff.ts"
import { notification, request } from "../src/jsonrpc/Method.ts"

const ref = (name: string): JsonSchemaNode => ({ $ref: `#/$defs/${name}` })
const constant = (value: string): JsonSchemaNode => ({ type: "string", const: value })
const object = (
  properties: { readonly [name: string]: JsonSchemaNode },
  required: ReadonlyArray<string> = []
): JsonSchemaNode => ({ type: "object", properties, required })

/** A tagged variant the way upstream's generator writes one: the tag, then the body by reference. */
const variant = (field: string, tag: string, body: string): JsonSchemaNode => ({
  ...object({ [field]: constant(tag) }, [field]),
  allOf: [ref(body)]
})

/** The catch-all variant upstream adds to every open union. */
const other = (field: string): JsonSchemaNode => object({ [field]: { type: "string" } }, [field])

const method = (name: string, node: JsonSchemaNode, side = "agent"): JsonSchemaNode => ({
  ...node,
  "x-method": name,
  "x-side": side
})

const Empty = Schema.Struct({})

const run = (
  defs: { readonly [name: string]: JsonSchemaNode },
  exports: { readonly [name: string]: unknown }
): Comparison => {
  const document: JsonSchemaDocument = { $defs: defs }
  return compare(upstreamSurface(document), lacpSurface(exports))
}

const subjects = (comparison: Comparison, category: Category, side: Side): ReadonlyArray<string> =>
  Arr.map(
    Arr.filter(comparison.findings, (finding) => finding.category === category && finding.side === side),
    (finding: Finding) => `${finding.anchor}.${finding.subject}`
  )

describe("acp schema diff", () => {
  it("lists methods and notifications each side lacks", () => {
    const comparison = run({
      PingRequest: method("ping", object({})),
      PingResponse: method("ping", object({})),
      ForkRequest: method("session/fork", object({})),
      ForkResponse: method("session/fork", object({})),
      DoneNotification: method("done", object({}), "client")
    }, {
      Ping: request("ping", Empty, Empty),
      Local: request("local/only", Empty, Empty),
      // The same name as a notification is another method: upstream has it as a request.
      Fork: notification("session/fork", Empty)
    })

    assert.deepStrictEqual(comparison.shared, ["request ping"])
    assert.deepStrictEqual(
      Arr.map(comparison.upstreamOnly, (entry) => `${entry.kind} ${entry.name} ${Arr.join(entry.sides, ",")}`),
      ["notification done client", "request session/fork agent"]
    )
    assert.deepStrictEqual(
      Arr.map(comparison.lacpOnly, (entry) => `${entry.kind} ${entry.name}`),
      ["notification session/fork", "request local/only"]
    )
    assert.deepStrictEqual(comparison.findings, [])
  })

  it("lists session update variants each side lacks, under their own heading", () => {
    const comparison = run({
      UpdateNotification: method("session/update", object({ update: ref("SessionUpdate") }, ["update"]), "client"),
      SessionUpdate: {
        anyOf: [
          variant("sessionUpdate", "message", "Message"),
          variant("sessionUpdate", "plan_removed", "PlanRemoved"),
          other("sessionUpdate")
        ]
      },
      Message: object({ text: { type: "string" } }, ["text"]),
      PlanRemoved: object({ planId: { type: "string" } }, ["planId"])
    }, {
      Update: notification(
        "session/update",
        Schema.Struct({
          update: Schema.Union([
            Schema.Struct({ sessionUpdate: Schema.Literal("message"), text: Schema.String }),
            Schema.Struct({ sessionUpdate: Schema.Literal("legacy"), text: Schema.String })
          ])
        })
      )
    })

    assert.deepStrictEqual(subjects(comparison, "variant", "upstream"), ["SessionUpdate.plan_removed"])
    assert.deepStrictEqual(subjects(comparison, "variant", "lacp"), ["SessionUpdate.legacy"])
    // Upstream's catch-all variant makes its union open; lacp's is closed.
    assert.deepStrictEqual(subjects(comparison, "open", "upstream"), ["SessionUpdate.sessionUpdate variants"])

    const report = render(comparison, { title: "test" })
    assert.include(report, "Session update variants upstream has that V2.ts lacks (1)\n  plan_removed")
    assert.include(report, "Session update variants V2.ts has that upstream lacks (1)\n  legacy")
    assert.include(report, "Other union variants upstream has that V2.ts lacks (0)")
  })

  it("lists fields each side lacks and where required and optional disagree", () => {
    const comparison = run({
      NewRequest: method(
        "session/new",
        object({
          cwd: { type: "string" },
          title: { type: "string" },
          systemPrompt: { type: ["string", "null"] },
          tags: { type: ["array", "null"], items: { type: "string" } },
          count: { type: "integer" }
        }, ["cwd", "count"])
      ),
      NewResponse: method("session/new", object({ sessionId: { type: "string" } }, ["sessionId"]))
    }, {
      NewSession: request(
        "session/new",
        Schema.Struct({
          cwd: Schema.optional(Schema.String),
          title: Schema.String,
          tags: Schema.optional(Schema.Array(Schema.String)),
          count: Schema.Int,
          mine: Schema.optional(Schema.String)
        }),
        Schema.Struct({ sessionId: Schema.String, extra: Schema.String })
      )
    })

    assert.deepStrictEqual(subjects(comparison, "field", "upstream"), ["NewRequest.systemPrompt"])
    assert.deepStrictEqual(subjects(comparison, "field", "lacp"), ["NewRequest.mine", "NewResponse.extra"])
    assert.deepStrictEqual(subjects(comparison, "required", "upstream"), ["NewRequest.cwd"])
    assert.deepStrictEqual(subjects(comparison, "required", "lacp"), ["NewRequest.title"])
    // `Schema.optional` accepts a missing key, not `null`; upstream's `tags` may be `null`.
    assert.deepStrictEqual(subjects(comparison, "null", "upstream"), ["NewRequest.tags"])
    assert.deepStrictEqual(subjects(comparison, "shape", "upstream"), [])

    const missing = Arr.findFirst(comparison.findings, (finding) => finding.subject === "systemPrompt")
    assert.deepStrictEqual(
      Option.map(missing, (finding) => [finding.detail, finding.paths]),
      Option.some(["optional", ["session/new params"]])
    )
  })

  it("lists enum members each side lacks, and open against closed enums", () => {
    const comparison = run({
      CallRequest: method(
        "call",
        object({ status: ref("Status"), kind: ref("Kind"), severity: ref("Kind") }, ["status", "kind", "severity"])
      ),
      CallResponse: method("call", object({})),
      Status: { anyOf: [constant("pending"), constant("paused"), constant("done"), { type: "string" }] },
      Kind: { type: "string", enum: ["read", "edit"] }
    }, {
      Call: request(
        "call",
        Schema.Struct({
          status: Schema.Literals(["pending", "done", "failed"]),
          kind: Schema.Literals(["read", "edit"]),
          severity: Schema.String
        }),
        Empty
      )
    })

    assert.deepStrictEqual(subjects(comparison, "member", "upstream"), ["Status.paused"])
    assert.deepStrictEqual(subjects(comparison, "member", "lacp"), ["Status.failed"])
    assert.deepStrictEqual(subjects(comparison, "open", "upstream"), ["Status.members"])
    // An enum against a plain string is a different model, not a list of missing members.
    assert.deepStrictEqual(
      subjects(comparison, "shape", "upstream"),
      ["Kind.upstream: enum (read, edit); V2.ts: string"]
    )
  })

  it("matches a variant that lists several literals with upstream's nested union", () => {
    const comparison = run({
      UpdateNotification: method("session/update", object({ update: ref("SessionUpdate") }, ["update"]), "client"),
      SessionUpdate: { anyOf: [variant("sessionUpdate", "state_update", "StateUpdate")] },
      StateUpdate: {
        anyOf: [
          variant("state", "running", "Running"),
          variant("state", "requires_action", "Running"),
          variant("state", "idle", "Idle")
        ]
      },
      Running: object({}),
      Idle: object({ stopReason: { type: ["string", "null"] } })
    }, {
      Update: notification(
        "session/update",
        Schema.Struct({
          update: Schema.Union([
            Schema.Struct({
              sessionUpdate: Schema.Literal("state_update"),
              state: Schema.Literals(["running", "requires_action"])
            }),
            Schema.Struct({ sessionUpdate: Schema.Literal("state_update"), state: Schema.Literal("idle") })
          ])
        })
      )
    })

    assert.deepStrictEqual(subjects(comparison, "variant", "upstream"), [])
    assert.deepStrictEqual(subjects(comparison, "variant", "lacp"), [])
    assert.deepStrictEqual(subjects(comparison, "field", "upstream"), ["Idle.stopReason"])
  })

  it("reports a shared definition once, with every place it was reached", () => {
    const comparison = run({
      ARequest: method("a", object({ block: ref("Block"), blocks: { type: "array", items: ref("Block") } })),
      AResponse: method("a", object({})),
      Block: object({ text: { type: "string" }, icons: { type: "array" } }, ["text"])
    }, {
      A: request(
        "a",
        Schema.Struct({
          block: Schema.optional(Schema.Struct({ text: Schema.String })),
          blocks: Schema.optional(Schema.Array(Schema.Struct({ text: Schema.String })))
        }),
        Empty
      ),
      // An exported schema with the name of an upstream definition is compared too.
      Block: Schema.Struct({ text: Schema.String })
    })

    assert.strictEqual(comparison.findings.length, 1)
    assert.deepStrictEqual(comparison.findings[0]?.paths, ["a params.block", "a params.blocks[]", "export Block"])
    assert.include(render(comparison, { title: "test" }), "Block.icons  optional  at a params.block (+2 more)")
  })

  it("compares a tagged union with a single object by folding the variants", () => {
    const comparison = run({
      SetRequest: method("set", {
        ...object({ id: { type: "string" } }, ["id"]),
        anyOf: [variant("type", "boolean", "BooleanValue"), variant("type", "id", "IdValue"), other("type")]
      }),
      SetResponse: method("set", object({})),
      BooleanValue: object({ value: { type: "boolean" } }, ["value"]),
      IdValue: object({ value: { type: "string" }, group: { type: "string" } }, ["value"])
    }, {
      Set: request("set", Schema.Struct({ id: Schema.String, type: Schema.String, value: Schema.Boolean }), Empty)
    })

    assert.deepStrictEqual(subjects(comparison, "field", "upstream"), ["SetRequest.group"])
    assert.isTrue(
      Arr.some(
        comparison.findings,
        (finding) => finding.category === "shape" && Str.includes(finding.subject, "union on type (boolean, id, ...)")
      )
    )
  })

  it.effect("runs against the vendored upstream schemas", () =>
    Effect.gen(function*() {
      const report = yield* checkVendored

      assert.include(report, "Upstream stable schema (schemas/acp/v2/schema.json) against src/acp/V2.ts")
      assert.include(report, "Upstream unstable schema (schemas/acp/v2/schema.unstable.json) against src/acp/V2.ts")
      // Every method V2.ts declares exists upstream, and upstream's files agree with their own method list.
      assert.include(report, "Methods and notifications V2.ts has that upstream lacks (0)")
      assert.notInclude(report, "meta lists")
      assert.notInclude(report, "does not list it")
      assert.notInclude(report, "is not named")
      assert.include(report, "Not compared, read these by hand:")
    }).pipe(Effect.provide(NodeServices.layer)))
})
