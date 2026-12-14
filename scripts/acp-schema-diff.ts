/**
 * Compares lacp's hand-written ACP v2 schemas with the upstream JSON Schema.
 *
 * Both sides are reduced to one small model ({@link Shape}): upstream from its
 * JSON Schema (`schemas/acp/v2/`), lacp from the AST of the real `Schema`
 * values that `src/acp/V2.ts` exports. {@link compare} walks the two models
 * together and returns {@link Finding}s; {@link render} prints them.
 *
 * It is a review aid for a schema bump (docs/development/acp-schema-review.md),
 * not a gate: lacp implements a subset on purpose, so differences are expected.
 */
import {
  Array as Arr,
  Effect,
  FileSystem,
  Option,
  Order,
  Path,
  pipe,
  Predicate,
  Record as Rec,
  Schema,
  SchemaAST,
  String as Str
} from "effect"
import * as V2 from "../src/acp/V2.ts"

// ---------------------------------------------------------------------------
// The model both sides are reduced to
// ---------------------------------------------------------------------------

export interface Field {
  readonly required: boolean
  readonly nullable: boolean
  readonly shape: Shape
}

export type Shape =
  /** An object. `merged` marks one folded from an untagged union of objects: a field is required only if every alternative requires it. */
  | {
    readonly kind: "struct"
    readonly name: string | undefined
    readonly fields: { readonly [name: string]: Field }
    readonly merged: boolean
  }
  /** Objects told apart by a literal field. `open` means a catch-all variant accepts unknown tags. */
  | {
    readonly kind: "union"
    readonly name: string | undefined
    readonly discriminator: string
    readonly variants: { readonly [tag: string]: Shape }
    readonly others: ReadonlyArray<Shape>
    readonly open: boolean
  }
  /** String literals. `open` means any other string is accepted too. */
  | {
    readonly kind: "enum"
    readonly name: string | undefined
    readonly members: ReadonlyArray<string>
    readonly open: boolean
  }
  | { readonly kind: "array"; readonly item: Shape }
  | { readonly kind: "scalar"; readonly type: "string" | "number" | "boolean" }
  | { readonly kind: "null" }
  /** Unconstrained: `unknown`, a free-form object, a recursive reference. */
  | { readonly kind: "any" }
  /** A union this tool cannot key, such as `string | boolean`. */
  | { readonly kind: "mixed" }

type Struct = Extract<Shape, { readonly kind: "struct" }>
type Enum = Extract<Shape, { readonly kind: "enum" }>

interface Resolved {
  readonly shape: Shape
  readonly nullable: boolean
}

const ANY: Shape = { kind: "any" }
const NULL: Shape = { kind: "null" }
const STRING: Shape = { kind: "scalar", type: "string" }

const literal = (value: string): Shape => ({ kind: "enum", name: undefined, members: [value], open: false })

const isStruct = (shape: Shape): shape is Struct => shape.kind === "struct"
const isString = (shape: Shape): boolean => shape.kind === "scalar" && shape.type === "string"
const isStringLike = (shape: Shape): boolean => shape.kind === "enum" || isString(shape)

const named = (shape: Shape, name: string): Shape =>
  shape.kind === "struct" || shape.kind === "union" || shape.kind === "enum" ? { ...shape, name } : shape

/** The tags a struct carries in `field`: its literals, or `None` when the field is absent, optional or not a closed enum. */
const tagsOf = (struct: Struct, field: string): Option.Option<Enum> => {
  const found = struct.fields[field]
  return found !== undefined && found.required && found.shape.kind === "enum" && !found.shape.open
    ? Option.some(found.shape)
    : Option.none()
}

/** A catch-all variant: `field` is a required plain string. */
const isCatchAll = (struct: Struct, field: string): boolean => {
  const found = struct.fields[field]
  return found !== undefined && found.required && isString(found.shape)
}

/** The variant for "no tag": `field` is absent or optional. Upstream writes one for a tag that may be left out. */
const isUntagged = (struct: Struct, field: string): boolean => !(struct.fields[field]?.required ?? false)

/** The tag of the variant that leaves the discriminator out. */
export const NO_TAG = "(none)"

const distinctTags = (structs: ReadonlyArray<Struct>, field: string): number =>
  pipe(
    Arr.flatMap(
      structs,
      (struct) => Option.match(tagsOf(struct, field), { onNone: () => [], onSome: (tags) => tags.members })
    ),
    Arr.dedupe
  ).length

/**
 * The field that holds a literal in every object. One object may be a
 * catch-all (any string) and, when at least two carry a literal, one may leave
 * the field out. Of several such fields the one with the fewest distinct tags
 * wins: an outer tag (`sessionUpdate`) splits coarser than the tag nested under
 * one of its variants (`state`), whatever order the fields come in.
 */
const findDiscriminator = (
  structs: ReadonlyArray<Struct>,
  exclude: ReadonlyArray<string>
): Option.Option<string> =>
  pipe(
    Arr.flatMap(structs, (struct) => Rec.keys(struct.fields)),
    Arr.dedupe,
    Arr.filter((field) => !Arr.contains(exclude, field)),
    Arr.filter((field) => {
      const literals = Arr.filter(structs, (struct) => Option.isSome(tagsOf(struct, field))).length
      const catchAlls = Arr.filter(structs, (struct) => isCatchAll(struct, field)).length
      const untagged = Arr.filter(structs, (struct) => isUntagged(struct, field)).length
      return literals + catchAlls + untagged === structs.length && literals > 0 &&
        (untagged === 0 || (untagged === 1 && literals > 1))
    }),
    Arr.sortBy(Order.mapInput(Order.Number, (field: string) => distinctTags(structs, field))),
    Arr.head
  )

/** Folds objects that no literal tells apart into one object. */
const mergeStructs = (structs: ReadonlyArray<Struct>): Struct => {
  const fields: { [name: string]: Field } = {}
  for (const field of Arr.dedupe(Arr.flatMap(structs, (struct) => Rec.keys(struct.fields)))) {
    const found = Arr.filter(Arr.map(structs, (struct) => struct.fields[field]), Predicate.isNotUndefined)
    const first = found[0]
    if (first === undefined) continue
    fields[field] = {
      required: found.length === structs.length && Arr.every(found, (entry) => entry.required),
      nullable: Arr.some(found, (entry) => entry.nullable),
      shape: first.shape
    }
  }
  return { kind: "struct", name: undefined, fields, merged: true }
}

/** The alternatives of a union, with nested tagged unions opened up so an outer tag can regroup them. */
const flatten = (options: ReadonlyArray<Shape>): ReadonlyArray<Shape> =>
  Arr.flatMap(
    options,
    (option) => option.kind === "union" ? flatten([...Rec.values(option.variants), ...option.others]) : [option]
  )

/**
 * A tagged union as one object, for comparing with a side that models it as
 * one: every variant's fields, and the discriminator as an enum of the tags.
 */
const fold = (union: Extract<Shape, { readonly kind: "union" }>): Struct => {
  const merged = mergeStructs(Arr.filter(flatten([union]), isStruct))
  const members = Arr.filter(Rec.keys(union.variants), (tag) => tag !== NO_TAG)
  return {
    ...merged,
    name: union.name,
    fields: {
      ...merged.fields,
      [union.discriminator]: {
        required: members.length === Rec.keys(union.variants).length,
        nullable: merged.fields[union.discriminator]?.nullable ?? false,
        shape: { kind: "enum", name: undefined, members, open: union.open }
      }
    }
  }
}

/**
 * Reduces the alternatives of a union to one shape. `null` becomes the
 * `nullable` flag; string literals become an enum; objects are keyed by the
 * first field that holds a literal in every one of them.
 */
export const alternatives = (options: ReadonlyArray<Shape>, exclude: ReadonlyArray<string> = []): Resolved => {
  const flat = flatten(options)
  const nullable = Arr.some(flat, (option) => option.kind === "null")
  const rest = Arr.filter(flat, (option) => option.kind !== "null")
  const [first] = rest
  if (first === undefined) return { shape: nullable ? NULL : ANY, nullable }
  if (Arr.some(rest, (option) => option.kind === "any")) return { shape: ANY, nullable }
  if (rest.length === 1) return { shape: first, nullable }
  if (Arr.every(rest, isStringLike)) {
    const members = Arr.dedupe(Arr.flatMap(rest, (option) => option.kind === "enum" ? option.members : []))
    const open = Arr.some(rest, (option) => isString(option) || (option.kind === "enum" && option.open))
    return { shape: members.length === 0 ? STRING : { kind: "enum", name: undefined, members, open }, nullable }
  }
  const structs = Arr.filter(rest, isStruct)
  if (structs.length === rest.length) return { shape: tagged(structs, exclude), nullable }
  if (Arr.every(rest, (option) => option.kind === "scalar" && first.kind === "scalar" && option.type === first.type)) {
    return { shape: first, nullable }
  }
  const items = Arr.flatMap(rest, (option) => option.kind === "array" ? [option.item] : [])
  if (items.length === rest.length) return { shape: { kind: "array", item: alternatives(items).shape }, nullable }
  return { shape: { kind: "mixed" }, nullable }
}

const tagged = (structs: ReadonlyArray<Struct>, exclude: ReadonlyArray<string>): Shape => {
  const discriminator = findDiscriminator(structs, exclude)
  if (Option.isNone(discriminator)) return mergeStructs(structs)
  const field = discriminator.value
  const groups: { [tag: string]: Array<Struct> } = {}
  const others: Array<Shape> = []
  for (const struct of structs) {
    const tags = tagsOf(struct, field)
    if (Option.isNone(tags)) {
      if (isCatchAll(struct, field)) others.push(struct)
      else groups[NO_TAG] = [...(groups[NO_TAG] ?? []), struct]
      continue
    }
    for (const tag of tags.value.members) {
      // A variant listing several literals counts once per literal, narrowed to it.
      const narrowed: Struct = {
        ...struct,
        fields: { ...struct.fields, [field]: { required: true, nullable: false, shape: literal(tag) } }
      }
      groups[tag] = [...(groups[tag] ?? []), narrowed]
    }
  }
  const variants = Rec.map(groups, (group) => {
    const [only] = group
    return only !== undefined && group.length === 1 ? only : tagged(group, [...exclude, field])
  })
  return { kind: "union", name: undefined, discriminator: field, variants, others, open: others.length > 0 }
}

// ---------------------------------------------------------------------------
// Upstream: JSON Schema
// ---------------------------------------------------------------------------

/** The JSON Schema keywords the upstream files use and this tool reads. */
export interface JsonSchemaNode {
  readonly $ref?: string | undefined
  readonly type?: string | ReadonlyArray<string> | undefined
  readonly const?: unknown
  readonly enum?: ReadonlyArray<unknown> | undefined
  readonly properties?: { readonly [name: string]: JsonSchemaNode } | undefined
  readonly required?: ReadonlyArray<string> | undefined
  readonly items?: JsonSchemaNode | undefined
  readonly allOf?: ReadonlyArray<JsonSchemaNode> | undefined
  readonly anyOf?: ReadonlyArray<JsonSchemaNode> | undefined
  readonly oneOf?: ReadonlyArray<JsonSchemaNode> | undefined
  readonly "x-method"?: string | undefined
  readonly "x-side"?: string | undefined
}

const NodeRef = Schema.suspend((): Schema.Codec<JsonSchemaNode> => NodeCodec)

const NodeCodec: Schema.Codec<JsonSchemaNode> = Schema.Struct({
  $ref: Schema.optional(Schema.String),
  type: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  const: Schema.optional(Schema.Unknown),
  enum: Schema.optional(Schema.Array(Schema.Unknown)),
  properties: Schema.optional(Schema.Record(Schema.String, NodeRef)),
  required: Schema.optional(Schema.Array(Schema.String)),
  items: Schema.optional(NodeRef),
  allOf: Schema.optional(Schema.Array(NodeRef)),
  anyOf: Schema.optional(Schema.Array(NodeRef)),
  oneOf: Schema.optional(Schema.Array(NodeRef)),
  "x-method": Schema.optional(Schema.String),
  "x-side": Schema.optional(Schema.String)
})

export interface JsonSchemaDocument {
  readonly $defs: { readonly [name: string]: JsonSchemaNode }
}

export const DocumentCodec: Schema.Codec<JsonSchemaDocument> = Schema.Struct({
  $defs: Schema.Record(Schema.String, NodeCodec)
})

/** `meta.json`: method names by side (`agentMethods`, `clientMethods`, ...), next to a numeric `version`. */
export const MethodNames = Schema.Record(
  Schema.String,
  Schema.Union([Schema.Record(Schema.String, Schema.String), Schema.Unknown])
)

const StringRecord = Schema.is(Schema.Record(Schema.String, Schema.String))

/** Every method name a `meta.json` lists. */
export const metaMethodNames = (meta: typeof MethodNames.Type): ReadonlyArray<string> =>
  pipe(Rec.values(meta), Arr.filter(StringRecord), Arr.flatMap(Rec.values), Arr.dedupe)

const pickSpecific = (a: Shape, b: Shape): Shape => {
  if (a.kind === "any") return b
  if (b.kind === "any") return a
  if (isString(a) && b.kind === "enum") return b
  return a
}

const intersectStructs = (a: Struct, b: Struct): Struct => {
  const fields: { [name: string]: Field } = { ...a.fields }
  for (const [name, right] of Rec.toEntries(b.fields)) {
    const left = fields[name]
    fields[name] = left === undefined ? right : {
      required: left.required || right.required,
      nullable: left.nullable && right.nullable,
      shape: pickSpecific(left.shape, right.shape)
    }
  }
  return { kind: "struct", name: a.name ?? b.name, fields, merged: a.merged || b.merged }
}

/** `allOf`: what satisfies both shapes. An object distributes over the variants of a tagged union. */
const intersect = (a: Shape, b: Shape): Shape => {
  if (a.kind === "any") return b
  if (b.kind === "any") return a
  if (a.kind === "struct" && b.kind === "struct") return intersectStructs(a, b)
  if (a.kind === "struct" && b.kind === "union") return intersect(b, a)
  if (a.kind === "union" && b.kind === "struct") {
    return {
      ...a,
      name: a.name ?? b.name,
      variants: Rec.map(a.variants, (variant) => intersect(variant, b)),
      others: Arr.map(a.others, (other) => intersect(other, b))
    }
  }
  return pickSpecific(a, b)
}

const scalarOf = (type: string): Option.Option<Shape> => {
  if (type === "string") return Option.some(STRING)
  if (type === "integer" || type === "number") return Option.some({ kind: "scalar", type: "number" })
  if (type === "boolean") return Option.some({ kind: "scalar", type: "boolean" })
  return Option.none()
}

const ofValue = (value: unknown): Shape => {
  if (Predicate.isString(value)) return literal(value)
  if (Predicate.isNumber(value)) return { kind: "scalar", type: "number" }
  if (Predicate.isBoolean(value)) return { kind: "scalar", type: "boolean" }
  return Predicate.isNull(value) ? NULL : ANY
}

const refName = (ref: string): string => pipe(Str.split(ref, "/"), Arr.lastNonEmpty)

/** The shape of an upstream JSON Schema node. `$ref`s are followed; a reference back into itself becomes `any`. */
export const fromJsonSchema = (
  document: JsonSchemaDocument,
  node: JsonSchemaNode,
  stack: ReadonlyArray<string> = []
): Resolved => {
  const from = (child: JsonSchemaNode, within: ReadonlyArray<string> = stack) => fromJsonSchema(document, child, within)
  const parts: Array<Shape> = []
  const types = node.type === undefined ? [] : Predicate.isString(node.type) ? [node.type] : node.type
  let nullable = Arr.contains(types, "null")

  if (node.$ref !== undefined) {
    const name = refName(node.$ref)
    const target = document.$defs[name]
    if (target !== undefined && !Arr.contains(stack, name)) {
      const resolved = from(target, [...stack, name])
      parts.push(named(resolved.shape, name))
      nullable ||= resolved.nullable
    }
  }

  if (node.const !== undefined) {
    parts.push(ofValue(node.const))
  } else if (node.enum !== undefined) {
    parts.push(alternatives(Arr.map(node.enum, ofValue)).shape)
    nullable ||= Arr.some(node.enum, Predicate.isNull)
  } else if (node.properties !== undefined) {
    const required = node.required ?? []
    parts.push({
      kind: "struct",
      name: undefined,
      merged: false,
      fields: Rec.map(node.properties, (property, name) => {
        const resolved = from(property)
        return { required: Arr.contains(required, name), nullable: resolved.nullable, shape: resolved.shape }
      })
    })
  } else if (Arr.contains(types, "array")) {
    parts.push({ kind: "array", item: node.items === undefined ? ANY : from(node.items).shape })
  } else {
    parts.push(...Arr.getSomes(Arr.map(types, scalarOf)))
  }

  for (const member of node.allOf ?? []) {
    const resolved = from(member)
    parts.push(resolved.shape)
    nullable ||= resolved.nullable
  }

  for (const union of [node.anyOf, node.oneOf]) {
    if (union === undefined) continue
    const resolved = alternatives(Arr.flatMap(union, (option) => {
      const inner = from(option)
      return inner.nullable ? [inner.shape, NULL] : [inner.shape]
    }))
    parts.push(resolved.shape)
    nullable ||= resolved.nullable
  }

  const real = Arr.filter(parts, (part) => part.kind !== "null")
  const [first, ...more] = real
  if (first === undefined) return { shape: parts.length > 0 || types.length === 1 && nullable ? NULL : ANY, nullable }
  return { shape: Arr.reduce(more, first, intersect), nullable: nullable || real.length < parts.length }
}

// ---------------------------------------------------------------------------
// lacp: Effect Schema AST
// ---------------------------------------------------------------------------

const fromEncodedAst = (ast: SchemaAST.AST, seen: ReadonlyArray<SchemaAST.AST>): Resolved => {
  if (SchemaAST.isObjects(ast)) {
    if (ast.propertySignatures.length === 0 && ast.indexSignatures.length > 0) return { shape: ANY, nullable: false }
    const fields: { [name: string]: Field } = {}
    for (const signature of ast.propertySignatures) {
      if (!Predicate.isString(signature.name)) continue
      const resolved = fromEncodedAst(signature.type, seen)
      fields[signature.name] = {
        required: !SchemaAST.isOptional(signature.type),
        nullable: resolved.nullable,
        shape: resolved.shape
      }
    }
    return { shape: { kind: "struct", name: undefined, fields, merged: false }, nullable: false }
  }
  if (SchemaAST.isUnion(ast)) {
    // `undefined` never reaches the wire: `Schema.optional` adds it, and JSON drops it.
    const members = Arr.filter(ast.types, (member) => !SchemaAST.isUndefined(member))
    return alternatives(Arr.flatMap(members, (member) => {
      const resolved = fromEncodedAst(member, seen)
      return resolved.nullable ? [resolved.shape, NULL] : [resolved.shape]
    }))
  }
  if (SchemaAST.isArrays(ast)) {
    const [item] = ast.rest
    return {
      shape: { kind: "array", item: item === undefined ? ANY : fromEncodedAst(item, seen).shape },
      nullable: false
    }
  }
  if (SchemaAST.isSuspend(ast)) {
    return Arr.contains(seen, ast) ? { shape: ANY, nullable: false } : fromEncodedAst(ast.thunk(), [...seen, ast])
  }
  if (SchemaAST.isLiteral(ast)) return { shape: ofValue(ast.literal), nullable: false }
  if (SchemaAST.isString(ast) || SchemaAST.isTemplateLiteral(ast)) return { shape: STRING, nullable: false }
  if (SchemaAST.isNumber(ast)) return { shape: { kind: "scalar", type: "number" }, nullable: false }
  if (SchemaAST.isBoolean(ast)) return { shape: { kind: "scalar", type: "boolean" }, nullable: false }
  if (SchemaAST.isNull(ast)) return { shape: NULL, nullable: true }
  return { shape: ANY, nullable: false }
}

/** The shape of what an Effect `Schema` puts on the wire (its encoded side). */
export const fromSchema = (schema: Schema.Top): Shape => fromEncodedAst(SchemaAST.toEncoded(schema.ast), []).shape

// ---------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------

export interface MethodShape {
  readonly kind: "request" | "notification"
  readonly name: string
  /** Who handles it, upstream's `x-side` (`agent`, `client`, ...). Empty for lacp. */
  readonly sides: ReadonlyArray<string>
  readonly params: Shape
  readonly result: Shape | undefined
}

export interface Surface {
  readonly methods: ReadonlyArray<MethodShape>
  /** Named types: upstream's definitions, lacp's exported schemas. Compared where both sides have the name. */
  readonly types: { readonly [name: string]: Shape }
  /** Things the surface could not be built from, to print rather than guess at. */
  readonly notes: ReadonlyArray<string>
}

const methodKey = (method: Pick<MethodShape, "kind" | "name">): string => `${method.kind} ${method.name}`

/**
 * Upstream's methods. A definition carries `x-method` and `x-side`; whether it
 * is the params or the result is in its name (`...Request`, `...Response`,
 * `...Notification`), which is how upstream's generator names them.
 */
export const upstreamSurface = (
  document: JsonSchemaDocument,
  metaNames: ReadonlyArray<string> = []
): Surface => {
  const methods: { [key: string]: MethodShape } = {}
  const notes: Array<string> = []
  const results: Array<{ readonly name: string; readonly shape: Shape }> = []
  for (const [definition, node] of Rec.toEntries(document.$defs)) {
    const name = node["x-method"]
    if (name === undefined) continue
    const shape = named(fromJsonSchema(document, node, [definition]).shape, definition)
    if (Str.endsWith(definition, "Response")) {
      results.push({ name, shape })
      continue
    }
    const kind = Str.endsWith(definition, "Request")
      ? "request"
      : Str.endsWith(definition, "Notification")
      ? "notification"
      : undefined
    if (kind === undefined) {
      notes.push(`${definition} has x-method ${name} but is not named ...Request, ...Response or ...Notification`)
      continue
    }
    const key = methodKey({ kind, name })
    const sides = Arr.dedupe([...(methods[key]?.sides ?? []), ...Arr.fromNullishOr(node["x-side"])])
    methods[key] = { kind, name, sides, params: shape, result: methods[key]?.result }
  }
  for (const { name, shape } of results) {
    const key = methodKey({ kind: "request", name })
    const method = methods[key]
    if (method === undefined) notes.push(`${name} has a response definition and no request definition`)
    else methods[key] = { ...method, result: shape }
  }
  const defined = Arr.map(Rec.values(methods), (method) => method.name)
  for (const name of metaNames) {
    if (!Arr.contains(defined, name)) {
      notes.push(`meta lists ${name} and the schema has no definition with that x-method`)
    }
  }
  for (const name of Arr.dedupe(defined)) {
    if (metaNames.length > 0 && !Arr.contains(metaNames, name)) {
      notes.push(`the schema defines ${name} and meta does not list it`)
    }
  }
  const types = Rec.map(document.$defs, (node, name) => named(fromJsonSchema(document, node, [name]).shape, name))
  return { methods: Rec.values(methods), types, notes }
}

interface Descriptor {
  readonly _tag: "RequestMethod" | "NotificationMethod"
  readonly name: string
  readonly params: Schema.Top
  readonly result?: Schema.Top
}

const isDescriptor = (value: unknown): value is Descriptor =>
  (Predicate.isTagged(value, "RequestMethod") || Predicate.isTagged(value, "NotificationMethod")) &&
  Predicate.hasProperty(value, "name") && Predicate.isString(value.name) &&
  Predicate.hasProperty(value, "params") && Schema.isSchema(value.params)

/**
 * lacp's surface: every `request(...)` and `notification(...)` descriptor among
 * a module's exports (`src/jsonrpc/Method.ts`), and every exported `Schema` by
 * its export name.
 */
export const lacpSurface = (exports: { readonly [name: string]: unknown }): Surface => ({
  notes: [],
  types: Rec.map(Rec.filter(exports, Schema.isSchema), fromSchema),
  methods: pipe(
    Rec.values(exports),
    Arr.filter(isDescriptor),
    Arr.map((descriptor): MethodShape => ({
      kind: descriptor._tag === "RequestMethod" ? "request" : "notification",
      name: descriptor.name,
      sides: [],
      params: fromSchema(descriptor.params),
      result: descriptor.result === undefined ? undefined : fromSchema(descriptor.result)
    }))
  )
})

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

export type Side = "upstream" | "lacp"

export type Category =
  /** `side` has the field, the other side does not. */
  | "field"
  /** `side` requires the field, the other side treats it as optional. */
  | "required"
  /** `side` accepts `null` for the field, the other side does not. Only reported for upstream. */
  | "null"
  /** `side` has the union variant. */
  | "variant"
  /** `side` has the enum member. */
  | "member"
  /** `side` accepts unknown variants or members, the other side is closed. */
  | "open"
  /** The two sides model the value differently, so nothing below it was compared. */
  | "shape"

export interface Finding {
  readonly category: Category
  readonly side: Side
  /** Where it is, named after the nearest upstream definition (`NewSessionRequest.cwd`). */
  readonly anchor: string
  /** The field, tag or member; for `shape`, both models. */
  readonly subject: string
  /** For `variant`: the discriminating field. For `field`: `required` or `optional`. For `shape`: what was done about it. */
  readonly detail: string
  /** Every place it was seen, from a method down (`session/new params.cwd`). */
  readonly paths: ReadonlyArray<string>
}

export interface Comparison {
  readonly upstreamOnly: ReadonlyArray<MethodShape>
  readonly lacpOnly: ReadonlyArray<MethodShape>
  readonly shared: ReadonlyArray<string>
  readonly findings: ReadonlyArray<Finding>
  readonly notes: ReadonlyArray<string>
}

const describe = (shape: Shape): string => {
  if (shape.kind === "struct") return "object"
  if (shape.kind === "union") {
    return `union on ${shape.discriminator} (${Arr.join(Rec.keys(shape.variants), ", ")}${shape.open ? ", ..." : ""})`
  }
  if (shape.kind === "enum") return `enum (${Arr.join(shape.members, ", ")}${shape.open ? ", ..." : ""})`
  if (shape.kind === "array") return `array of ${describe(shape.item)}`
  if (shape.kind === "scalar") return shape.type
  if (shape.kind === "null") return "null"
  return shape.kind === "any" ? "anything" : "untagged union"
}

const FOLDED = "fields compared with the variants folded into one object"

interface Position {
  readonly anchor: string
  readonly path: string
}

const down = (position: Position, step: string): Position => ({
  anchor: `${position.anchor}${step}`,
  path: `${position.path}${step}`
})

export const findingKey = (finding: Pick<Finding, "category" | "side" | "anchor" | "subject">): string =>
  Arr.join([finding.category, finding.side, finding.anchor, finding.subject], "|")

/** Collects findings, keeping one per `(category, side, anchor, subject)` with every path it was seen at. */
class Findings {
  private readonly byKey = new Map<string, Finding>()

  add(category: Category, side: Side, position: Position, subject: string, detail = ""): void {
    const key = findingKey({ category, side, anchor: position.anchor, subject })
    const known = this.byKey.get(key)
    this.byKey.set(key, {
      category,
      side,
      anchor: position.anchor,
      subject,
      detail,
      paths: Arr.dedupe([...(known?.paths ?? []), position.path])
    })
  }

  all(): ReadonlyArray<Finding> {
    return [...this.byKey.values()]
  }
}

const onlyIn = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): ReadonlyArray<string> =>
  Arr.filter(left, (entry) => !Arr.contains(right, entry))

const compareShapes = (findings: Findings, upstream: Shape, lacp: Shape, at: Position): void => {
  const name = upstream.kind === "struct" || upstream.kind === "union" || upstream.kind === "enum"
    ? upstream.name
    : undefined
  const here: Position = name === undefined ? at : { anchor: name, path: at.path }

  if (upstream.kind === "any" && lacp.kind === "any") return

  if (upstream.kind === "struct" && lacp.kind === "struct") {
    for (const [field, theirs] of Rec.toEntries(upstream.fields)) {
      const ours = lacp.fields[field]
      if (ours === undefined) {
        findings.add("field", "upstream", here, field, theirs.required ? "required" : "optional")
        continue
      }
      // "Required" has no single meaning for an object folded from alternatives.
      if (!upstream.merged && !lacp.merged && theirs.required !== ours.required) {
        findings.add("required", theirs.required ? "upstream" : "lacp", here, field)
      }
      if (theirs.nullable && !ours.nullable && ours.shape.kind !== "any") findings.add("null", "upstream", here, field)
      compareShapes(findings, theirs.shape, ours.shape, down(here, `.${field}`))
    }
    for (const [field, ours] of Rec.toEntries(lacp.fields)) {
      if (upstream.fields[field] === undefined) {
        findings.add("field", "lacp", here, field, ours.required ? "required" : "optional")
      }
    }
    return
  }

  if (upstream.kind === "union" && lacp.kind === "union" && upstream.discriminator === lacp.discriminator) {
    const theirs = Rec.keys(upstream.variants)
    const ours = Rec.keys(lacp.variants)
    for (const tag of onlyIn(theirs, ours)) findings.add("variant", "upstream", here, tag, upstream.discriminator)
    for (const tag of onlyIn(ours, theirs)) findings.add("variant", "lacp", here, tag, upstream.discriminator)
    if (upstream.open !== lacp.open) {
      findings.add("open", upstream.open ? "upstream" : "lacp", here, `${upstream.discriminator} variants`)
    }
    for (const [tag, variant] of Rec.toEntries(upstream.variants)) {
      const other = lacp.variants[tag]
      if (other !== undefined) {
        compareShapes(findings, variant, other, down(here, `<${upstream.discriminator}=${tag}>`))
      }
    }
    return
  }

  if (upstream.kind === "enum" && lacp.kind === "enum") {
    for (const member of onlyIn(upstream.members, lacp.members)) findings.add("member", "upstream", here, member)
    for (const member of onlyIn(lacp.members, upstream.members)) findings.add("member", "lacp", here, member)
    if (upstream.open !== lacp.open) findings.add("open", upstream.open ? "upstream" : "lacp", here, "members")
    return
  }

  if (upstream.kind === "array" && lacp.kind === "array") {
    compareShapes(findings, upstream.item, lacp.item, down(here, "[]"))
    return
  }

  if (upstream.kind === "scalar" && lacp.kind === "scalar" && upstream.type === lacp.type) return
  if (upstream.kind === "null" && lacp.kind === "null") return

  const models = `upstream: ${describe(upstream)}; V2.ts: ${describe(lacp)}`
  // One side tags its objects and the other has a single object: compare the fields anyway.
  if (upstream.kind === "union" && lacp.kind === "struct") {
    findings.add("shape", "upstream", here, models, FOLDED)
    compareShapes(findings, { ...fold(upstream), name: undefined }, lacp, here)
    return
  }
  if (upstream.kind === "struct" && lacp.kind === "union") {
    findings.add("shape", "upstream", here, models, FOLDED)
    compareShapes(findings, { ...upstream, name: undefined, merged: true }, fold(lacp), here)
    return
  }
  findings.add("shape", "upstream", here, models, "not compared below this point")
}

const byKey = Order.mapInput(Order.String, methodKey)

/** Compares upstream's surface with lacp's. */
export const compare = (upstream: Surface, lacp: Surface): Comparison => {
  const findings = new Findings()
  const ours = new Map(Arr.map(lacp.methods, (method) => [methodKey(method), method] as const))
  const theirs = new Map(Arr.map(upstream.methods, (method) => [methodKey(method), method] as const))
  const shared: Array<string> = []
  for (const method of Arr.sort(upstream.methods, byKey)) {
    const other = ours.get(methodKey(method))
    if (other === undefined) continue
    shared.push(methodKey(method))
    const params = `${method.name} params`
    compareShapes(findings, method.params, other.params, { anchor: params, path: params })
    if (method.result !== undefined && other.result !== undefined) {
      const result = `${method.name} result`
      compareShapes(findings, method.result, other.result, { anchor: result, path: result })
    }
  }
  // Exported schemas that share a name with an upstream definition, reached by a method or not.
  const unmatched: Array<string> = []
  for (const [name, shape] of Rec.toEntries(lacp.types)) {
    const definition = upstream.types[name]
    if (definition === undefined) unmatched.push(name)
    else compareShapes(findings, definition, shape, { anchor: name, path: `export ${name}` })
  }
  const notes = unmatched.length === 0 ? [] : [
    `V2.ts exports with no upstream definition of the same name, compared only where a method reaches them: ${
      Arr.join(Arr.sort(unmatched, Order.String), ", ")
    }`
  ]
  return {
    upstreamOnly: Arr.sort(Arr.filter(upstream.methods, (method) => !ours.has(methodKey(method))), byKey),
    lacpOnly: Arr.sort(Arr.filter(lacp.methods, (method) => !theirs.has(methodKey(method))), byKey),
    shared,
    findings: findings.all(),
    notes: [...upstream.notes, ...lacp.notes, ...notes]
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

/** The field that tells `session/update` variants apart. */
const SESSION_UPDATE = "sessionUpdate"

export interface RenderOptions {
  readonly title: string
  /** Findings already printed for another schema; they are counted, not repeated. */
  readonly omit?: ReadonlyArray<Finding>
  /** Method keys of another schema; an upstream-only method outside it is marked. */
  readonly baseline?: { readonly label: string; readonly methods: ReadonlyArray<string> }
}

const place = (finding: Finding): string => {
  const [first] = finding.paths
  const more = finding.paths.length - 1
  return `${first ?? ""}${more > 0 ? ` (+${more} more)` : ""}`
}

const section = (heading: string, lines: ReadonlyArray<string>): ReadonlyArray<string> => [
  "",
  `${heading} (${lines.length})`,
  ...(lines.length === 0 ? ["  none"] : Arr.map(Arr.sort(lines, Order.String), (line) => `  ${line}`))
]

const methodLine = (method: MethodShape, options: RenderOptions): string => {
  const side = method.sides.length === 0 ? "" : `  handled by ${Arr.join(method.sides, ", ")}`
  const beyond = options.baseline !== undefined && !Arr.contains(options.baseline.methods, methodKey(method))
    ? `  [not in ${options.baseline.label}]`
    : ""
  return `${Str.padEnd(method.kind, 13)}${method.name}${side}${beyond}`
}

/** The report for one upstream schema, as text. */
export const render = (comparison: Comparison, options: RenderOptions): string => {
  const omitted = new Set(Arr.map(options.omit ?? [], findingKey))
  const findings = Arr.filter(comparison.findings, (finding) => !omitted.has(findingKey(finding)))
  const skipped = comparison.findings.length - findings.length
  const pick = (category: Category, side: Side, keep: (finding: Finding) => boolean = () => true) =>
    Arr.filter(findings, (finding) => finding.category === category && finding.side === side && keep(finding))
  const isUpdate = (finding: Finding) => finding.detail === SESSION_UPDATE
  const isNotUpdate = (finding: Finding) => !isUpdate(finding)
  const at = (finding: Finding) => `${finding.anchor}.${finding.subject}  at ${place(finding)}`
  const fieldLine = (finding: Finding) =>
    `${finding.anchor}.${finding.subject}  ${finding.detail}  at ${place(finding)}`
  const variantLine = (finding: Finding) =>
    `${finding.anchor} <${finding.detail}=${finding.subject}>  at ${place(finding)}`
  const memberLine = (finding: Finding) => `${finding.anchor}: ${finding.subject}  at ${place(finding)}`

  return Arr.join([
    options.title,
    Str.repeat(options.title.length)("="),
    `Methods and notifications: ${comparison.shared.length} on both sides, ` +
    `${comparison.upstreamOnly.length} upstream only, ${comparison.lacpOnly.length} V2.ts only.`,
    ...(skipped === 0 ? [] : [
      `${skipped} differences are the same as in the previous report and are not repeated; ` +
      `${findings.length} are listed here.`
    ]),
    ...section(
      "Methods and notifications upstream has that V2.ts lacks",
      Arr.map(comparison.upstreamOnly, (method) => methodLine(method, options))
    ),
    ...section(
      "Methods and notifications V2.ts has that upstream lacks",
      Arr.map(comparison.lacpOnly, (method) => methodLine(method, options))
    ),
    ...section(
      "Session update variants upstream has that V2.ts lacks",
      Arr.map(pick("variant", "upstream", isUpdate), (finding) => finding.subject)
    ),
    ...section(
      "Session update variants V2.ts has that upstream lacks",
      Arr.map(pick("variant", "lacp", isUpdate), (finding) => finding.subject)
    ),
    ...section("Fields upstream has that V2.ts lacks", Arr.map(pick("field", "upstream"), fieldLine)),
    ...section("Fields V2.ts has that upstream lacks", Arr.map(pick("field", "lacp"), fieldLine)),
    ...section("Fields upstream requires that V2.ts treats as optional", Arr.map(pick("required", "upstream"), at)),
    ...section("Fields V2.ts requires that upstream treats as optional", Arr.map(pick("required", "lacp"), at)),
    ...section("Fields where upstream allows null and V2.ts does not", Arr.map(pick("null", "upstream"), at)),
    ...section(
      "Other union variants upstream has that V2.ts lacks",
      Arr.map(pick("variant", "upstream", isNotUpdate), variantLine)
    ),
    ...section(
      "Other union variants V2.ts has that upstream lacks",
      Arr.map(pick("variant", "lacp", isNotUpdate), variantLine)
    ),
    ...section("Enum members upstream has that V2.ts lacks", Arr.map(pick("member", "upstream"), memberLine)),
    ...section("Enum members V2.ts has that upstream lacks", Arr.map(pick("member", "lacp"), memberLine)),
    ...section(
      "Unions and enums upstream leaves open (unknown values allowed) that V2.ts closes",
      Arr.map(pick("open", "upstream"), memberLine)
    ),
    ...section(
      "Unions and enums V2.ts leaves open that upstream closes",
      Arr.map(pick("open", "lacp"), memberLine)
    ),
    ...section(
      "Modelled differently",
      Arr.map(
        pick("shape", "upstream"),
        (finding) => `${finding.anchor}: ${finding.subject} (${finding.detail})  at ${place(finding)}`
      )
    ),
    ...(comparison.notes.length === 0 ? [] : section("Notes", comparison.notes))
  ], "\n")
}

/** What the comparison does not see. Printed at the end of every run. */
export const LIMITS: ReadonlyArray<string> = [
  "Not compared, read these by hand:",
  "  - Behavior: ordering rules, MUST and SHOULD requirements, what a client does with a message.",
  "  - Which side handles a method. V2.ts descriptors carry no direction; methods are matched by name and kind.",
  "  - Number constraints (integer against number, minimum, maximum, format) and string patterns.",
  "  - JSON Schema if/then rules and the x-* annotations (x-state, x-scope, x-deserialize-*).",
  "  - null acceptance where V2.ts is the looser side. V2.ts takes null for most optional fields.",
  "  - Requiredness inside an untagged union of objects. The alternatives are folded into one object",
  "    whose field is required only if every alternative requires it.",
  "  - Anything below a 'Modelled differently' line marked 'not compared', and fields V2.ts decodes as unknown.",
  "  - Recursive upstream definitions below the point where they refer back to themselves.",
  "  - Schemas V2.ts exports that no request(...) or notification(...) descriptor reaches, unless the export",
  "    has the name of an upstream definition. The Notes of each report list the ones without a match."
]

// ---------------------------------------------------------------------------
// The vendored schemas
// ---------------------------------------------------------------------------

/** Where the upstream files are vendored, from the repository root. */
export const VENDORED = "schemas/acp/v2"

const decodeDocument = Schema.decodeEffect(Schema.fromJsonString(DocumentCodec))
const decodeMeta = Schema.decodeEffect(Schema.fromJsonString(MethodNames))

/** Reads one vendored schema and its method names and compares it with `src/acp/V2.ts`. */
const compareVendored = Effect.fnUntraced(function*(directory: string, schema: string, meta: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const document = yield* decodeDocument(yield* fs.readFileString(path.join(directory, schema)))
  const names = metaMethodNames(yield* decodeMeta(yield* fs.readFileString(path.join(directory, meta))))
  return compare(upstreamSurface(document, names), lacpSurface(V2))
})

/**
 * The whole report against the vendored files: the stable schema, then what
 * the unstable schema adds to it.
 */
export const checkVendored = Effect.gen(function*() {
  const path = yield* Path.Path
  const script = yield* path.fromFileUrl(new URL(import.meta.url))
  const directory = path.join(path.dirname(path.dirname(script)), VENDORED)
  const stable = yield* compareVendored(directory, "schema.json", "meta.json")
  const unstable = yield* compareVendored(directory, "schema.unstable.json", "meta.unstable.json")
  return Arr.join([
    render(stable, { title: `Upstream stable schema (${VENDORED}/schema.json) against src/acp/V2.ts` }),
    "",
    "",
    render(unstable, {
      title: `Upstream unstable schema (${VENDORED}/schema.unstable.json) against src/acp/V2.ts`,
      omit: stable.findings,
      baseline: {
        label: "the stable schema",
        methods: [...stable.shared, ...Arr.map(stable.upstreamOnly, methodKey)]
      }
    }),
    "",
    "",
    ...LIMITS
  ], "\n")
})
