// A view's stored rewrite tree, read for the facts the plan cannot state: the column
// names of each `WITH` query, the base column each of the view's own columns came from,
// and the relation each range-table alias names.
//
// PostgreSQL keeps the analysed body of a view in `pg_rewrite.ev_action`, a
// `pg_node_tree`: the node tree printed by the server's own `outfuncs`, bracketed and
// labelled by field name. It is not SQL and no grammar is parsed here — the text is
// walked bracket by bracket, and only fields this reader needs are taken, by name, in
// place of everything else. The format is internal and carries no cross-version promise,
// so the whole tree is read closed by default: everything this walk does not recognise
// fails it, and a failed tree yields nothing rather than a partial answer, which the
// caller turns into a named refusal (see `plan-origins.ts`). `__tests__` reads the lab
// views through it on every run, so a major-version change to the format fails a case.
//
// Four questions it answers:
//
//   * `:ctename` and `:ctecolnames` give, for every `WITH` query, its column names in
//     select-list order. That is the map a `CTE Scan` in the plan does not print, and
//     it is what lets `plan-origins.ts` read a `WITH` query's column off the subplan
//     that computes it. A `WITH` query referenced once is inlined and leaves no CTE at
//     all; a materialized one is the wall this map takes down. A name two `WITH`
//     queries share — the same name at two query levels, which the plan does not tell
//     apart — is dropped, so neither is read.
//   * `:resname`, `:resorigtbl`, `:resorigcol` give, per column of the view, the base
//     relation and column the parser traced it to (`markTargetListOrigins`). It is a
//     fact frozen at the view's creation and carried through subqueries, joins and
//     `WITH` queries; it is `0` for a column that is an expression or an aggregate, and
//     it names an inner view rather than a base table where the column came through one.
//     A set operation's own entry records `0` too, so its column is read at the same
//     position of every branch (`:setOperations`). This reader takes it only as a
//     fallback source for a relation, where the plan's own reading did not reach.
//   * `:rtable` gives, per range-table alias, the relation it names (`:rtekind 0`,
//     `:relid`). A `Subquery Scan` in the plan is spelled with its range-table entry's
//     name, which is the alias where the query wrote one (`FROM deposit.v bank_range`);
//     this is what turns that alias back into the relation. The same table, with the
//     `varno` of each column's expression, says which columns this view reads from a
//     `WITH` query whose columns a plan may spell either way (`:rtekind 6`, inlined and
//     not simple) — the columns refused rather than read. A subquery entry whose query is
//     a row-preserving fence (`OFFSET 0`, no `LIMIT`) gives, by its `:eref` name, the
//     column names and origins a kept `Subquery Scan` over it is crossed by.
//   * Each of the view's own select-list entries, for the shapes whose SQL definition
//     makes them never NULL — `EXISTS`, `NOT EXISTS`, a `COALESCE` with a non-NULL
//     constant — which the plan cannot be asked about (`neverNullByShape`).

/** One value of a `pg_node_tree`: a node, a list, an array, a string, or a bare token. */
type Dumped =
  | { kind: 'node'; type: string; fields: Map<string, Dumped> }
  | { kind: 'list'; items: Dumped[] }
  | { kind: 'string'; value: string }
  | { kind: 'token'; value: string }

const TOKEN_END = new Set([' ', '\t', '\n', '\r', '{', '}', '(', ')', ':', '[', ']'])

class DumpReader {
  private at = 0
  private readonly text: string
  /** Set where the walk meets a character it cannot place: the tree is then untrusted. */
  private failed = false

  constructor(text: string) {
    this.text = text
  }

  parse(): { ok: boolean; value: Dumped | null } {
    const value = this.parseValue()
    return { ok: !this.failed, value }
  }

  private skipSpace(): void {
    while (this.at < this.text.length && /\s/.test(this.text[this.at] ?? '')) this.at += 1
  }

  private parseToken(): string {
    let value = ''
    while (this.at < this.text.length) {
      const char = this.text[this.at] ?? ''
      // The deparser escapes a character that would end a bare token with a backslash
      // — an identifier with a space in it (`*SELECT*\ 1`) is one token of both words.
      if (char === '\\') {
        value += this.text[this.at + 1] ?? ''
        this.at += 2
        continue
      }
      if (TOKEN_END.has(char)) break
      value += char
      this.at += 1
    }
    return value
  }

  private parseString(): Dumped {
    this.at += 1
    let value = ''
    while (this.at < this.text.length) {
      const char = this.text[this.at]
      if (char === '\\') {
        const next = this.text[this.at + 1] ?? ''
        value += next === 'n' ? '\n' : next === 't' ? '\t' : next
        this.at += 2
        continue
      }
      if (char === '"') {
        this.at += 1
        break
      }
      value += char
      this.at += 1
    }
    return { kind: 'string', value }
  }

  /** A bracketed run of values: `( … )` for a list, `[ … ]` for a constant array. */
  private parseBracketed(open: '(' | '[', close: ')' | ']'): Dumped {
    if (this.text[this.at] !== open) this.failed = true
    this.at += 1
    const items: Dumped[] = []
    for (;;) {
      this.skipSpace()
      const char = this.text[this.at]
      if (char === undefined) {
        this.failed = true
        break
      }
      if (char === close) {
        this.at += 1
        break
      }
      const before = this.at
      items.push(this.parseValue())
      // A value this reader cannot place must still move the cursor on, or a format it
      // does not know would spin; the tree is marked unread instead.
      if (this.at === before) {
        this.at += 1
        this.failed = true
      }
    }
    return { kind: 'list', items }
  }

  private parseNode(): Dumped {
    this.at += 1
    const type = this.parseToken()
    const fields = new Map<string, Dumped>()
    let lastField: string | null = null
    for (;;) {
      const before = this.at
      this.skipSpace()
      const char = this.text[this.at]
      if (char === undefined) {
        this.failed = true
        break
      }
      if (char === '}') {
        this.at += 1
        break
      }
      // `:constvalue <count> [ <values> ]` prints the byte count as the field's value and
      // the bytes as a bracketed run after it; the run becomes the field's value, so a
      // constant's bytes are read (`literalZero`), and the walk goes on to the next field.
      if (char === '[') {
        const run = this.parseBracketed('[', ']')
        if (lastField !== null) fields.set(lastField, run)
        continue
      }
      if (char !== ':') {
        // Anything unexpected (a future format) stops the field walk and fails it.
        this.failed = true
        break
      }
      this.at += 1
      const name = this.parseToken()
      this.skipSpace()
      fields.set(name, this.parseValue())
      lastField = name
      if (this.at === before) {
        this.failed = true
        break
      }
    }
    return { kind: 'node', type, fields }
  }

  private parseValue(): Dumped {
    this.skipSpace()
    const char = this.text[this.at]
    if (char === '{') return this.parseNode()
    if (char === '(') return this.parseBracketed('(', ')')
    if (char === '[') return this.parseBracketed('[', ']')
    if (char === '"') return this.parseString()
    return { kind: 'token', value: this.parseToken() }
  }
}

/** The text one node field spells, whether the deparser quoted it or left it bare. */
function textOf(value: Dumped | undefined): string | null {
  if (value === undefined) return null
  if (value.kind === 'string' || value.kind === 'token') return value.value
  return null
}

function numberOf(value: Dumped | undefined): number | null {
  const text = textOf(value)
  if (text === null) return null
  const number = Number(text)
  return Number.isInteger(number) ? number : null
}

/** Every node of a list value; a value that is not a list yields none. */
function nodesOf(value: Dumped | undefined): Dumped[] {
  if (value?.kind !== 'list') return []
  return value.items.filter((item) => item.kind === 'node')
}

/** Every string a list value spells; a value that is not a list yields none. */
function stringsOf(value: Dumped | undefined): string[] {
  if (value?.kind !== 'list') return []
  return value.items.map((item) => textOf(item)).filter((item): item is string => item !== null)
}

/** Every node of a value, however deep, so nested queries' range tables are reached. */
function walkDumped(value: Dumped, visit: (node: Extract<Dumped, { kind: 'node' }>) => void): void {
  if (value.kind === 'node') {
    visit(value)
    for (const field of value.fields.values()) walkDumped(field, visit)
  } else if (value.kind === 'list') {
    for (const item of value.items) walkDumped(item, visit)
  }
}

/** An alias name, or `null` where the field is present but empty (`<>`). */
function aliasName(value: Dumped | undefined): string | null {
  const name = textOf(value)
  return name === null || name.length === 0 || name === '<>' ? null : name
}

/**
 * The name the plan spells a range-table entry by: `EXPLAIN` names a scan after the entry's
 * `:eref`, which is the alias where the query wrote one and the relation's or `WITH` query's
 * name where it did not.
 */
function planName(entry: Extract<Dumped, { kind: 'node' }>): string | null {
  const eref = entry.fields.get('eref')
  return eref?.kind === 'node' ? aliasName(eref.fields.get('aliasname')) : null
}

/**
 * A fenced subquery's columns as a kept `Subquery Scan` over it names them — the entry's
 * `:eref` column names, in select-list order — and the base column each is a `Var` of, from
 * its own target list. `null` where the two do not line up one-to-one or a name repeats: the
 * plan's `Subquery Scan` names a column, and a name that stands at two positions says neither.
 */
function fencedSubquery(
  entry: Extract<Dumped, { kind: 'node' }>,
  query: Extract<Dumped, { kind: 'node' }>
): FencedSubquery | null {
  const eref = entry.fields.get('eref')
  const columns = eref?.kind === 'node' ? stringsOf(eref.fields.get('colnames')) : []
  const targets = nodesOf(query.fields.get('targetList')).filter(
    (target) => target.kind === 'node' && textOf(target.fields.get('resjunk')) === 'false'
  )
  if (columns.length === 0 || columns.length !== targets.length) return null
  if (new Set(columns).size !== columns.length) return null
  const origins = new Map<number, TreeOrigin>()
  for (const [position, target] of targets.entries()) {
    if (target.kind !== 'node') continue
    const tableId = numberOf(target.fields.get('resorigtbl'))
    const attnum = numberOf(target.fields.get('resorigcol'))
    if (tableId === null || tableId === 0 || attnum === null || attnum === 0) continue
    origins.set(position, { tableId, attnum })
  }
  return { columns, origins }
}

/** The alias of one range-table entry, which `ALIAS` and `EREF` each spell. */
function aliasOf(entry: Extract<Dumped, { kind: 'node' }>): string | null {
  for (const field of ['alias', 'eref']) {
    const node = entry.fields.get(field)
    if (node?.kind === 'node') {
      const name = aliasName(node.fields.get('aliasname'))
      if (name !== null) return name
    }
  }
  return null
}

/** A field the dump prints as `<>` where the query writes nothing there. */
function emptyField(value: Dumped | undefined): boolean {
  return value === undefined || (value.kind === 'token' && value.value === '<>')
}

/**
 * How far the walk follows a value into the query levels it stands on before it stands
 * down. The chain an ordinary view builds is a handful of levels deep; a chain longer than
 * this is refused by the walk rather than followed, so a shape nobody has seen is a refusal
 * rather than a silent "nothing to see".
 */
const LEVEL_TRACE_DEPTH = 8

/**
 * Whether pulling a query into the query above it is a rule rather than a choice. It is a
 * rule for a projection: a bare projection is pulled up wherever it stands. It is not for a
 * query that groups, aggregates, de-duplicates, limits, windows or spreads a set-returning
 * call, because pulling one of those up means merging that work into the query above, and
 * the planner does that only where it chooses to — the plan then prints the query's columns
 * flattened above or behind a subquery it kept. A field the dump does not carry is read as
 * the work being done: the doubt is taken on rather than the query trusted with what the
 * reader cannot see.
 *
 * A set operation is deliberately not on the list. Pulling a `UNION ALL` up is a rule of its
 * own (`is_simple_union_all`, decided before any cost), a `UNION` is never pulled up, and
 * the reader reads every set operation where it stands — so a union level's columns are
 * printed the same way whatever the plan costs, and refusing them here would take back the
 * set operations this reader was built to read.
 */
function simpleQuery(query: Extract<Dumped, { kind: 'node' }> | undefined): boolean {
  return (
    projectsRows(query) &&
    !saysSomething(query, 'limitCount') &&
    !saysSomething(query, 'limitOffset')
  )
}

/**
 * Whether a query neither groups, aggregates, de-duplicates, windows nor spreads a
 * set-returning call: each of its rows is one row of its `FROM`, whatever it limits.
 */
function projectsRows(query: Extract<Dumped, { kind: 'node' }> | undefined): boolean {
  return !(
    saysTrue(query, 'hasAggs') ||
    saysTrue(query, 'hasWindowFuncs') ||
    saysTrue(query, 'hasTargetSRFs') ||
    saysTrue(query, 'hasDistinctOn') ||
    saysTrue(query, 'hasModifyingCTE') ||
    saysSomething(query, 'groupClause') ||
    saysSomething(query, 'distinctClause')
  )
}

/**
 * Whether a `FROM (SELECT …)` subquery is a row-preserving fence: a query that would be
 * simple but for an `OFFSET` of the literal `0`, with no `LIMIT` and no set operation.
 * PostgreSQL never pulls a query with an `OFFSET` up (`is_simple_subquery`), and drops an
 * `OFFSET` that folds to the constant `0` without a `LIMIT` from the plan altogether
 * (`limit_needed`), so the subquery keeps a boundary of its own by rule rather than by cost,
 * and every row it reads is a row it returns. The plan then prints its columns either behind
 * a `Subquery Scan` spelled with the subquery's alias, or — where that scan is trivial and
 * `setrefs.c` removes it — flattened onto the scan below; `plan-origins.ts` reads both.
 *
 * The fence adds no proof of its own: what the same query without the `OFFSET 0` derives,
 * the fenced one derives, and nothing more. An `OFFSET` that is a parameter or an expression
 * (`1 - 1`, `NULL`), any `LIMIT` (`LIMIT ALL` included), and a fence over a grouping, a
 * de-duplication or a set operation are not fences, and keep the refusal of a query a plan
 * may spell either way.
 */
function rowPreservingFence(query: Extract<Dumped, { kind: 'node' }> | undefined): boolean {
  return (
    projectsRows(query) &&
    !saysSomething(query, 'limitCount') &&
    !saysSomething(query, 'setOperations') &&
    literalZero(query?.fields.get('limitOffset'))
  )
}

// The `OFFSET` clause is coerced to `bigint` (`transformLimitClause`): a literal written as a
// string or a `bigint` is stored as an `int8` constant, an integer literal as the built-in
// `int8(integer)` cast over an `int4` constant, written implicitly or with `::bigint`.
const INT8_TYPE = '20'
const INT4_TYPE = '23'
const INT8_FROM_INT4 = '481'
// `CoercionForm` in `primnodes.h`: `COERCE_EXPLICIT_CAST`, `COERCE_IMPLICIT_CAST`.
const CAST_FORMATS = new Set(['1', '2'])

/** Whether a stored `OFFSET` expression is the literal `0`. */
function literalZero(value: Dumped | undefined): boolean {
  if (value?.kind !== 'node') return false
  if (value.type === 'CONST') return zeroConstant(value, INT8_TYPE)
  if (value.type !== 'FUNCEXPR') return false
  if (textOf(value.fields.get('funcid')) !== INT8_FROM_INT4) return false
  if (!CAST_FORMATS.has(textOf(value.fields.get('funcformat')) ?? '')) return false
  const args = nodesOf(value.fields.get('args'))
  const only = args.length === 1 ? args[0] : undefined
  return only?.kind === 'node' && only.type === 'CONST' && zeroConstant(only, INT4_TYPE)
}

/** Whether a `CONST` node of the given type is non-NULL and every byte of its value is 0. */
function zeroConstant(constant: Extract<Dumped, { kind: 'node' }>, type: string): boolean {
  if (constant.type !== 'CONST') return false
  if (textOf(constant.fields.get('consttype')) !== type) return false
  if (textOf(constant.fields.get('constisnull')) !== 'false') return false
  const bytes = constant.fields.get('constvalue')
  return (
    bytes?.kind === 'list' &&
    bytes.items.length > 0 &&
    bytes.items.every((byte) => textOf(byte) === '0')
  )
}

/** Whether a boolean field of a query is `true`, a field the dump does not carry included. */
function saysTrue(query: Extract<Dumped, { kind: 'node' }> | undefined, field: string): boolean {
  if (query === undefined || !query.fields.has(field)) return true
  return textOf(query.fields.get(field)) === 'true'
}

/** Whether a clause field of a query holds something, a field the dump does not carry included. */
function saysSomething(
  query: Extract<Dumped, { kind: 'node' }> | undefined,
  field: string
): boolean {
  if (query === undefined || !query.fields.has(field)) return true
  return !emptyField(query.fields.get(field))
}

/** One column of a view, as its own stored tree traced it. */
export interface TreeOrigin {
  tableId: number
  attnum: number
}

/** A row-preserving fence of a view's query, as a kept `Subquery Scan` over it is read. */
export interface FencedSubquery {
  /** Its column names in select-list order: the names a `Subquery Scan` over it spells. */
  columns: string[]
  /** The base column each position is a `Var` of; a position that is an expression has none. */
  origins: Map<number, TreeOrigin>
}

/**
 * The fields the reader takes from each node type it reads anything out of. The walk
 * fails the whole tree on a node of one of these types that does not carry every field
 * listed, so a field renamed or removed on a node the reader depends on is a refusal
 * rather than a silent empty answer. The reader does not demand that a node carry
 * *only* these fields — PostgreSQL prints a different field *set* per type and the
 * sets move between majors (PostgreSQL 15 and 16 print a field on these nodes that 17
 * and 18 do not), so an unknown field with a well-formed value is read past, while a
 * missing one the reader needs fails the tree. Node types the reader only walks past
 * (`BOOL`, …) are not listed: nothing is taken from them.
 */
const REQUIRED_NODE_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['QUERY', ['cteList', 'targetList', 'setOperations']],
  ['RANGETBLREF', ['rtindex']],
  ['TARGETENTRY', ['resorigtbl', 'resorigcol', 'expr']],
  ['COMMONTABLEEXPR', ['ctename', 'ctecolnames']],
  ['RANGETBLENTRY', ['rtekind', 'alias', 'eref']],
  ['RANGETBLFUNCTION', ['funcexpr']],
  ['FUNCEXPR', ['funcid']],
  ['ALIAS', ['aliasname']],
  ['VAR', ['varno', 'varlevelsup']],
  ['SUBLINK', ['subLinkType']],
  ['BOOLEXPR', ['boolop', 'args']],
  ['COALESCEEXPR', ['args']],
  ['CONST', ['constisnull']]
])

// `SubLinkType` in `primnodes.h`: `EXISTS_SUBLINK` is the first member, and the dump
// prints the enum's number.
const EXISTS_SUBLINK = 0

/**
 * Whether a view's own select-list entry is never NULL by the SQL definition of its
 * shape, read from the stored tree rather than the plan: an `EXISTS` sublink, `NOT` over
 * one, or a `COALESCE` with an argument that is a constant other than `NULL`. The entry
 * stands in the view's top query, which no join of the view nulls — the select list is
 * computed over the joined rows — so its shape is its answer whatever plan computes it.
 * The plan cannot say this: PostgreSQL may print an `EXISTS` as a hashed `ANY`, which
 * reads the same as an `ANY` sublink that can be NULL, and a `COALESCE` over a query the
 * planner may or may not flatten is printed either way. A constant hidden under a cast
 * call is not read: a cast is free to answer NULL for a value.
 */
function neverNullByShape(expr: Dumped | undefined): boolean {
  if (expr?.kind !== 'node') return false
  if (expr.type === 'SUBLINK') return numberOf(expr.fields.get('subLinkType')) === EXISTS_SUBLINK
  if (expr.type === 'BOOLEXPR') {
    if (textOf(expr.fields.get('boolop')) !== 'not') return false
    const args = nodesOf(expr.fields.get('args'))
    const only = args.length === 1 ? args[0] : undefined
    return (
      only?.kind === 'node' &&
      only.type === 'SUBLINK' &&
      numberOf(only.fields.get('subLinkType')) === EXISTS_SUBLINK
    )
  }
  if (expr.type === 'COALESCEEXPR') {
    return nodesOf(expr.fields.get('args')).some(
      (arg) =>
        arg.kind === 'node' &&
        arg.type === 'CONST' &&
        textOf(arg.fields.get('constisnull')) === 'false'
    )
  }
  return false
}

/**
 * The fields a range-table entry must carry for the kind it says it is (`:rtekind`): the
 * reader takes a `WITH` query's name and the level that defines it from one, a subquery's
 * query from another, a `GROUP`
 * entry's expressions from a third and a relation's oid from a fourth, and a field renamed
 * or removed on any of them fails the tree rather than leaving a column read past.
 */
const REQUIRED_RTE_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['0', ['relid', 'inFromCl']],
  ['1', ['subquery']],
  ['3', ['functions']],
  ['6', ['ctename', 'ctelevelsup']],
  ['9', ['groupexprs']]
])

/** Whether a node of the walk carries every field this reader needs of its type. */
function hasRequiredFields(node: Extract<Dumped, { kind: 'node' }>): boolean {
  const required = REQUIRED_NODE_FIELDS.get(node.type)
  if (required !== undefined) {
    for (const field of required) if (!node.fields.has(field)) return false
  }
  if (node.type !== 'RANGETBLENTRY') return true
  const byKind = REQUIRED_RTE_FIELDS.get(textOf(node.fields.get('rtekind')) ?? '')
  if (byKind === undefined) return true
  for (const field of byKind) if (!node.fields.has(field)) return false
  return true
}

/**
 * What one stored tree contributes to the names a plan prints, counted over every query of
 * the tree, sublinks and `WITH` queries included: the planner expands a view's whole tree
 * into the plan of any query that reads the view, so a plan's names are the sum of the trees
 * it expands. A kept `Subquery Scan` or a `CTE Scan` is pinned to a query of the analysed view
 * by name alone, and that name is an identity only where it is spelled once across that sum
 * (`collect.ts`, `namesSpelledOnceInPlan`).
 */
export interface PlanNames {
  /** How many range-table entries spell each name (`:eref`), which `EXPLAIN` names a scan by. */
  scans: Map<string, number>
  /** How many `WITH` queries are defined under each name, which `EXPLAIN` names a subplan by. */
  withQueries: Map<string, number>
  /**
   * The relation every relation entry of a `FROM` reads (`:relid`, `:inFromCl`), once per
   * entry: a plain view among them is expanded into the plan as often as it is read, its
   * tree's names with it.
   */
  relations: number[]
  /**
   * The function each function entry in a `FROM` calls (`:funcid`), once per entry; `null`
   * where an entry's call is not a plain function call the reader can name. PostgreSQL may
   * inline a SQL function there, and its body's names then stand in the plan too.
   */
  functionsInFrom: number[] | null
}

/** Everything this reader takes from a view's stored tree. */
export interface ViewTree {
  /** Whether the whole tree parsed. `false` means none of the rest is trusted. */
  ok: boolean
  /** CTE name → its column names in select-list order. */
  cteColumns: Map<string, string[]>
  /**
   * CTE name → the origin of each of its columns in select-list order: the base relation
   * and attribute number the column's target-list entry is a `Var` of, or `null` where
   * the entry is an expression. This is what a plan's `CTE <name>` subplan is proved
   * against before it is read (`plan-origins.ts`).
   */
  cteOrigins: Map<string, (TreeOrigin | null)[]>
  /** CTE names the tree defines at more than one query level, so the plan cannot tell them apart. */
  cteAmbiguous: Set<string>
  /**
   * View column position → the base relation oid and attribute number it came from: one
   * origin for a column of a plain query, and one per branch for a column of a set
   * operation — the entry at the same position of every branch, read from that branch's own
   * select list, since the operation's own entry records none. A position any branch of
   * which records no origin is absent: a relation is led only where every branch is read.
   */
  treeOrigins: Map<number, TreeOrigin[]>
  /**
   * View column positions whose value stands on a query a plan may spell either way: a
   * `WITH` query this view inlines that is not simple — one that groups, aggregates,
   * de-duplicates, limits or windows, so pulling it up means merging that work into the
   * query above, which the planner does only where it chooses to — or a `FROM (SELECT …)`
   * subquery that is, or either of those read through another. Such a column is refused
   * rather than read (`derive.ts`).
   */
  optionallyFlattenedColumns: Set<number>
  /**
   * Each row-preserving fence of the view's query (`rowPreservingFence`), by the name a kept
   * `Subquery Scan` over it carries — only where no other range-table entry of the tree
   * carries that name. A fence whose name is not unique is no fence here: its level stays
   * one a plan may spell either way, and its columns are refused.
   */
  fencedSubqueries: Map<string, FencedSubquery>
  /**
   * View column positions whose value is read through a row-preserving fence, or through a
   * level that reads one. PostgreSQL pushes no condition into a query with an `OFFSET`
   * (`subquery_is_pushdown_safe`), so no condition on such a column reaches an index below the
   * fence — whether or not the plan still prints the fence, which it does not where
   * `setrefs.c` removes the trivial scan over it.
   */
  fencedColumns: Set<number>
  /** The names this tree adds to a plan that expands it (`PlanNames`). */
  planNames: PlanNames
  /**
   * View column positions whose own select-list entry is never NULL by its shape: an
   * `EXISTS`, `NOT EXISTS`, or a `COALESCE` with a non-NULL constant argument
   * (`neverNullByShape`). Read from the tree, so the answer does not move with the plan.
   */
  neverNullColumns: Set<number>
  /** Range-table alias → the relation oid it names. */
  relationAliases: Map<string, number>
  /**
   * Whether each `WITH` query of this view is **materialized** by PostgreSQL, read from
   * the query's own `:ctematerialized` (`MATERIALIZED`, `NOT MATERIALIZED`, default),
   * `:cterefcount` and `:cterecursive`: a `MATERIALIZED` query, a recursive one, and a
   * default one referenced more than once are materialized; a `NOT MATERIALIZED` one,
   * and a default one referenced once, are inlined. A plan carries a `CTE <name>`
   * subplan and a `CTE Scan` only for a materialized query, so a name this view inlines
   * has no scan of its own and any scan of that name is some other query's. The default
   * referenced once is inlined only while its body has no volatile function, which the
   * tree does not say — so a `false` here is read as "no scan of this name may be read",
   * which refuses a query a volatile function actually materialized rather than trust it.
   */
  cteMaterialized: Map<string, boolean>
  /** How many times each `WITH` query is referenced in this view's own query. */
  cteRefCount: Map<string, number>
  /**
   * Whether any query of this view's stored tree de-duplicates on a leading subset of
   * its output (`hasDistinctOn`): a `DISTINCT ON`. The plan prints the de-duplication but
   * not its key, so this is the plan-independent way to tell it from a plain `DISTINCT`.
   */
  distinctOn: boolean
}

/**
 * Counts what one dumped tree adds to a plan into `names` (`PlanNames`): every range-table
 * entry's name, every `WITH` query's name, each relation an entry reads and each function a
 * `FROM` calls, at every level of the tree.
 */
function countPlanNames(root: Dumped, names: PlanNames): void {
  walkDumped(root, (node) => {
    for (const cte of nodesOf(node.fields.get('cteList'))) {
      if (cte.kind !== 'node') continue
      const name = textOf(cte.fields.get('ctename'))
      if (name !== null) names.withQueries.set(name, (names.withQueries.get(name) ?? 0) + 1)
    }
    if (node.type !== 'RANGETBLENTRY') return
    const name = planName(node)
    if (name !== null) names.scans.set(name, (names.scans.get(name) ?? 0) + 1)
    const kind = textOf(node.fields.get('rtekind'))
    // Only an entry of some query's `FROM` is read, and only such an entry is expanded. Up to
    // PostgreSQL 15 a view's rule stores two more entries, `old` and `new`, which name the
    // view itself and are in no `FROM` (`:inFromCl false`): the rewriter never expands them,
    // and following them would expand the view into itself. Their names still stand in the
    // range table, and are counted.
    if (kind === '0' && textOf(node.fields.get('inFromCl')) === 'true') {
      const relid = numberOf(node.fields.get('relid'))
      if (relid !== null && relid !== 0) names.relations.push(relid)
    }
    if (kind === '3') {
      for (const call of nodesOf(node.fields.get('functions'))) {
        const expr = call.kind === 'node' ? call.fields.get('funcexpr') : undefined
        const funcid =
          expr?.kind === 'node' && expr.type === 'FUNCEXPR'
            ? numberOf(expr.fields.get('funcid'))
            : null
        if (funcid === null) names.functionsInFrom = null
        else names.functionsInFrom?.push(funcid)
      }
    }
  })
}

/**
 * What a stored expression that is not a view's query — a row-level security policy's
 * `USING` or `WITH CHECK` (`pg_policy.polqual`, `polwithcheck`) — adds to a plan that expands
 * it (`PlanNames`): the planner adds a policy's expression to the scans of its relation the
 * policy applies to, its sublinks' queries with it. Read closed by default, as a view's tree
 * is: `null` where the dump does not parse or a node it reads lacks a field it needs.
 */
export function readPlanNames(dump: string): PlanNames | null {
  const parsed = new DumpReader(dump).parse()
  if (!parsed.ok || parsed.value === null) return null
  let known = true
  walkDumped(parsed.value, (node) => {
    if (known && !hasRequiredFields(node)) known = false
  })
  if (!known) return null
  const names: PlanNames = {
    scans: new Map(),
    withQueries: new Map(),
    relations: [],
    functionsInFrom: []
  }
  countPlanNames(parsed.value, names)
  return names
}

/**
 * Reads a view's whole stored tree. A tree the walk cannot fully place is `ok: false`
 * with every map empty — the caller refuses rather than reading a partial answer.
 */
export function readViewTree(action: string): ViewTree {
  const tree: ViewTree = {
    ok: false,
    cteColumns: new Map(),
    cteOrigins: new Map(),
    cteAmbiguous: new Set(),
    treeOrigins: new Map(),
    optionallyFlattenedColumns: new Set(),
    fencedSubqueries: new Map(),
    fencedColumns: new Set(),
    planNames: { scans: new Map(), withQueries: new Map(), relations: [], functionsInFrom: [] },
    neverNullColumns: new Set(),
    relationAliases: new Map(),
    cteMaterialized: new Map(),
    cteRefCount: new Map(),
    distinctOn: false
  }
  const parsed = new DumpReader(action).parse()
  if (!parsed.ok || parsed.value === null) return tree
  const root = parsed.value
  const top = root.kind === 'list' ? nodesOf(root)[0] : root
  if (top?.kind !== 'node' || top.type !== 'QUERY') return tree
  // Closed by default: a node this reader takes anything from must carry only fields it
  // knows for its type, or the format has moved and nothing here is trusted.
  let known = true
  walkDumped(root, (node) => {
    if (known && !hasRequiredFields(node)) known = false
  })
  if (!known) return tree
  tree.ok = true

  // Whether any query of the tree de-duplicates on a leading subset of its output. The
  // plan prints a `Unique` but not its key, so this is read from the stored query rather
  // than inferred from a sort key the plan may or may not print.
  walkDumped(root, (node) => {
    if (node.type === 'QUERY' && textOf(node.fields.get('hasDistinctOn')) === 'true') {
      tree.distinctOn = true
    }
  })

  // The whole tree, so a `WITH` query nested in another query's body is reached: a name
  // two of them share is dropped, because the plan spells both by that name and cannot
  // say which a `CTE Scan` reads.
  const cteDefinitions = new Map<
    string,
    { query: Extract<Dumped, { kind: 'node' }> | undefined; simple: boolean; inlined: boolean }[]
  >()
  walkDumped(root, (node) => {
    for (const cte of nodesOf(node.fields.get('cteList'))) {
      if (cte.kind !== 'node') continue
      const name = textOf(cte.fields.get('ctename'))
      const names = stringsOf(cte.fields.get('ctecolnames'))
      if (name === null || names.length === 0) continue
      const query = cte.fields.get('ctequery')
      const cteQuery = query?.kind === 'node' ? query : undefined
      // Whether PostgreSQL materializes this query, from its own declaration: the
      // `:ctematerialized` keyword (`1` `MATERIALIZED`, `2` `NOT MATERIALIZED`, `0`
      // default), the number of references, and recursion.
      const keyword = numberOf(cte.fields.get('ctematerialized'))
      const refCount = numberOf(cte.fields.get('cterefcount')) ?? 0
      const recursive = textOf(cte.fields.get('cterecursive')) === 'true'
      const inlined = !(keyword === 1 || (keyword === 0 && (refCount > 1 || recursive)))
      // Every definition of the name, the ones the plan cannot tell apart included: the
      // same name at two query levels is one spelling for two queries, and no plan says
      // which a scan reads, so the doubt of either definition is the doubt of the name.
      const definitions = cteDefinitions.get(name) ?? []
      definitions.push({ query: cteQuery, simple: simpleQuery(cteQuery), inlined })
      cteDefinitions.set(name, definitions)
      if (tree.cteColumns.has(name)) {
        tree.cteAmbiguous.add(name)
        continue
      }
      tree.cteColumns.set(name, names)
      // Each of the query's own columns' origin, from its target list: a `Var` records
      // the base relation and attribute (`resorigtbl`/`resorigcol`), anything else
      // records none. A plan subplan named after the query is proved against these
      // before a `CTE Scan` is read off it.
      const targets = cteQuery === undefined ? [] : nodesOf(cteQuery.fields.get('targetList'))
      tree.cteOrigins.set(
        name,
        targets.map((entry) => {
          if (entry.kind !== 'node') return null
          const tableId = numberOf(entry.fields.get('resorigtbl'))
          const attnum = numberOf(entry.fields.get('resorigcol'))
          if (tableId === null || tableId === 0 || attnum === null || attnum === 0) return null
          return { tableId, attnum }
        })
      )
      tree.cteRefCount.set(name, refCount)
      tree.cteMaterialized.set(name, !inlined)
    }
  })
  for (const name of tree.cteAmbiguous) {
    tree.cteColumns.delete(name)
    tree.cteOrigins.delete(name)
    tree.cteMaterialized.delete(name)
    tree.cteRefCount.delete(name)
  }
  // Which query levels a plan may spell either way. Two kinds stand between a view's column
  // and the value it holds: a `WITH` query this view inlines (a materialized one is read off
  // its own subplan, and must be printed as a `CTE Scan`), and a `FROM (SELECT …)` subquery
  // (`:rtekind 1`). Neither has a boundary a plan must show: PostgreSQL pulls either of them
  // up into the query above where the pull-up is a rule — a bare projection is pulled up
  // wherever it stands — and where the level groups, aggregates, de-duplicates, limits,
  // windows or spreads a set-returning call, only where it chooses to, so the plan then
  // prints the level's columns flattened above or behind a subquery it kept. A level that is
  // not simple, or that reads a level that is not, is one whose columns a plan may spell
  // either way, and a column read from it carries no answer that holds. A subquery that is a
  // row-preserving fence (`rowPreservingFence`) is never pulled up, by rule, and its kept
  // `Subquery Scan` is read through (`plan-origins.ts`), so it is read as a simple level is.
  const subqueryKeys = new Map<Extract<Dumped, { kind: 'node' }>, string>()
  walkDumped(root, (node) => {
    if (node.type !== 'RANGETBLENTRY') return
    if (textOf(node.fields.get('rtekind')) !== '1') return
    subqueryKeys.set(node, `subquery:${subqueryKeys.size}`)
  })
  interface Level {
    /** Whether a plan must print this level's columns under a boundary of its own. */
    stable: boolean
    /**
     * Whether where the plan prints the level's columns is a rule rather than a choice:
     * the level is pulled up into the query above, or it is a row-preserving fence and
     * never is (`rowPreservingFence`).
     */
    simple: boolean
    query: Extract<Dumped, { kind: 'node' }> | undefined
    /** The levels this level's own query reads; filled in below. */
    reads: Set<string>
  }
  const levels = new Map<string, Level[]>()
  const addLevel = (key: string, level: Omit<Level, 'reads'>): void => {
    const found = levels.get(key) ?? []
    found.push({ ...level, reads: new Set() })
    levels.set(key, found)
  }
  for (const [name, definitions] of cteDefinitions) {
    for (const definition of definitions) {
      addLevel(`with:${name}`, {
        stable: !definition.inlined,
        simple: definition.simple,
        query: definition.query
      })
    }
  }
  // The names this tree adds to a plan (`PlanNames`). A fence is recorded only where no other
  // entry of the view's own tree carries its name; whether the name is spelled once in the
  // whole plan is answered over every tree the plan expands (`collect.ts`).
  countPlanNames(root, tree.planNames)
  const entryNames = tree.planNames.scans
  /** The subquery levels that are row-preserving fences, whatever their names. */
  const fenceLevels = new Set<string>()
  for (const [entry, key] of subqueryKeys) {
    const subquery = entry.fields.get('subquery')
    const query = subquery?.kind === 'node' ? subquery : undefined
    const name = planName(entry)
    const fence =
      query !== undefined &&
      rowPreservingFence(query) &&
      name !== null &&
      entryNames.get(name) === 1
        ? fencedSubquery(entry, query)
        : null
    if (fence !== null && name !== null) tree.fencedSubqueries.set(name, fence)
    if (query !== undefined && rowPreservingFence(query)) fenceLevels.add(key)
    addLevel(key, {
      stable: false,
      simple: query !== undefined && (simpleQuery(query) || fence !== null),
      query
    })
  }

  /**
   * The query levels a value stands on, as far as it can be followed: a `Var` at the
   * expression's own level, resolved against that level's range table (`:varno`, and
   * `:varattno` within the entry), through whatever the entry is made of — a `GROUP`
   * entry's `:groupexprs` — until a level or a base relation is reached. A `SUBLINK` is not
   * followed: it stands over a query of its own whose value the plan prints as a subplan,
   * which the reader refuses there. A path the walk cannot follow says so instead of
   * answering.
   *
   * A query whose body is a set operation names only its leftmost branch: the parser writes
   * every column of its select list as a `Var` of that branch's entry
   * (`transformSetOperationStmt`), while each column's value is the entry at the same
   * position of **every** branch (`:setOperations`, a tree of `RANGETBLREF`s). Such a `Var`
   * is traced into every branch, so a level any branch reads for the column is a level the
   * column reads.
   */
  interface Trace {
    keys: Set<string>
    unfollowed: boolean
  }
  /** A query's range table, and the entries of its set operation's branches, if it is one. */
  interface Scope {
    rtable: Dumped[]
    /** The branches' entries, `undefined` where a `RANGETBLREF` names none; `null` without a set operation. */
    branches: (Dumped | undefined)[] | null
  }
  const scopeOf = (query: Extract<Dumped, { kind: 'node' }>): Scope => {
    const rtable = nodesOf(query.fields.get('rtable'))
    const operation = query.fields.get('setOperations')
    if (operation?.kind !== 'node') return { rtable, branches: null }
    const branches: (Dumped | undefined)[] = []
    walkDumped(operation, (node) => {
      if (node.type !== 'RANGETBLREF') return
      const index = numberOf(node.fields.get('rtindex'))
      branches.push(index === null ? undefined : rtable[index - 1])
    })
    return { rtable, branches }
  }
  const trace = (value: Dumped, scope: Scope, depth: number): Trace => {
    const result: Trace = { keys: new Set(), unfollowed: false }
    const merge = (inner: Trace): void => {
      for (const key of inner.keys) result.keys.add(key)
      result.unfollowed = result.unfollowed || inner.unfollowed
    }
    if (depth > LEVEL_TRACE_DEPTH) {
      result.unfollowed = true
      return result
    }
    if (value.kind === 'list') {
      for (const item of value.items) merge(trace(item, scope, depth))
      return result
    }
    if (value.kind !== 'node') return result
    // A query of its own, or the table that holds one: its reads belong to it, not here.
    if (
      value.type === 'SUBLINK' ||
      value.type === 'QUERY' ||
      value.type === 'COMMONTABLEEXPR' ||
      value.type === 'RANGETBLENTRY'
    ) {
      return result
    }
    if (value.type === 'VAR') {
      if (numberOf(value.fields.get('varlevelsup')) !== 0) {
        result.unfollowed = true
        return result
      }
      const varno = numberOf(value.fields.get('varno'))
      const attno = numberOf(value.fields.get('varattno'))
      if (varno === null || attno === null) {
        result.unfollowed = true
        return result
      }
      const entry = scope.rtable[varno - 1]
      if (entry?.kind !== 'node') {
        result.unfollowed = true
        return result
      }
      // A column of a set operation: the entry at the same position of every branch, each
      // traced in its branch's own range table as the view's own select list is, and the
      // branch itself where its own work — a grouping, a de-duplication, a limit, an
      // `OFFSET 0` — stands over every column it returns.
      if (scope.branches?.includes(entry)) {
        for (const branch of scope.branches) {
          const subquery =
            branch?.kind === 'node' && textOf(branch.fields.get('rtekind')) === '1'
              ? branch.fields.get('subquery')
              : undefined
          const key = branch?.kind === 'node' ? subqueryKeys.get(branch) : undefined
          const column =
            subquery?.kind === 'node'
              ? nodesOf(subquery.fields.get('targetList'))[attno - 1]
              : undefined
          const expr = column?.kind === 'node' ? column.fields.get('expr') : undefined
          if (subquery?.kind !== 'node' || key === undefined || expr === undefined) {
            result.unfollowed = true
            continue
          }
          const ownWork =
            fenceLevels.has(key) || (levels.get(key) ?? []).some((level) => !level.simple)
          if (ownWork) result.keys.add(key)
          merge(trace(expr, scopeOf(subquery), depth + 1))
        }
        return result
      }
      const kind = textOf(entry.fields.get('rtekind'))
      // A base relation: the value is a column of a table, and no query stands behind it.
      if (kind === '0') return result
      if (kind === '6') {
        const name = textOf(entry.fields.get('ctename'))
        if (name === null) result.unfollowed = true
        else result.keys.add(`with:${name}`)
        return result
      }
      if (kind === '1') {
        const key = subqueryKeys.get(entry)
        if (key === undefined) result.unfollowed = true
        else result.keys.add(key)
        return result
      }
      if (kind === '9') {
        const grouped = nodesOf(entry.fields.get('groupexprs'))[attno - 1]
        if (grouped === undefined) {
          result.unfollowed = true
          return result
        }
        return trace(grouped, scope, depth + 1)
      }
      // A function, a `VALUES` list, a join, a table function, a kind the reader does not
      // know: the value comes from something this walk can say nothing about.
      result.unfollowed = true
      return result
    }
    for (const field of value.fields.values()) merge(trace(field, scope, depth))
    return result
  }
  const readsOf = (query: Extract<Dumped, { kind: 'node' }> | undefined): Set<string> => {
    const keys = new Set<string>()
    if (query === undefined) return keys
    const scope = scopeOf(query)
    for (const [field, value] of query.fields) {
      // The `WITH` list holds queries of their own, whose reads are their own too.
      if (field === 'cteList') continue
      for (const key of trace(value, scope, 0).keys) keys.add(key)
    }
    return keys
  }
  for (const found of levels.values()) {
    for (const level of found) level.reads = readsOf(level.query)
  }
  // Resolved to a fixpoint: a level reads another that may itself read one, and the walk
  // meets them in no order.
  const uncertain = new Set<string>()
  for (let pass = 0; pass < levels.size + 1; pass++) {
    for (const [key, found] of levels) {
      if (uncertain.has(key)) continue
      const spellsEitherWay = found.some(
        (level) =>
          (!level.stable && !level.simple) || [...level.reads].some((read) => uncertain.has(read))
      )
      if (spellsEitherWay) uncertain.add(key)
    }
  }
  // The levels a fence stands under: a fence, or a level that reads one.
  const behindFence = new Set(fenceLevels)
  for (let pass = 0; pass < levels.size + 1; pass++) {
    for (const [key, found] of levels) {
      if (behindFence.has(key)) continue
      if (found.some((level) => [...level.reads].some((read) => behindFence.has(read)))) {
        behindFence.add(key)
      }
    }
  }

  // Where each column was written from (`resorigtbl`, `resorigcol`). The parser records the
  // origin through subqueries, joins and `WITH` queries, and stops at a set operation, whose
  // own entry records nothing: such a column is read at the same position of every branch,
  // and a bare reference to a subquery or a `WITH` query that is a set operation — where the
  // parser stopped — is read the same way inside it. `outer` holds the queries above
  // `query`, innermost first, for a `WITH` query defined a level up.
  type Query = Extract<Dumped, { kind: 'node' }>
  const originsAt = (
    query: Query,
    outer: readonly Query[],
    position: number,
    depth: number
  ): TreeOrigin[] | null => {
    if (depth > LEVEL_TRACE_DEPTH) return null
    const { rtable, branches } = scopeOf(query)
    if (branches !== null) {
      const found: TreeOrigin[] = []
      for (const branch of branches) {
        const subquery =
          branch?.kind === 'node' && textOf(branch.fields.get('rtekind')) === '1'
            ? branch.fields.get('subquery')
            : undefined
        if (subquery?.kind !== 'node') return null
        const inner = originsAt(subquery, [query, ...outer], position, depth + 1)
        if (inner === null) return null
        found.push(...inner)
      }
      return found
    }
    const entry = nodesOf(query.fields.get('targetList'))[position]
    if (entry?.kind !== 'node') return null
    const tableId = numberOf(entry.fields.get('resorigtbl'))
    const attnum = numberOf(entry.fields.get('resorigcol'))
    if (tableId !== null && tableId !== 0 && attnum !== null && attnum !== 0) {
      return [{ tableId, attnum }]
    }
    const expr = entry.fields.get('expr')
    if (expr?.kind !== 'node' || expr.type !== 'VAR') return null
    if (numberOf(expr.fields.get('varlevelsup')) !== 0) return null
    const varno = numberOf(expr.fields.get('varno'))
    const varattno = numberOf(expr.fields.get('varattno'))
    if (varno === null || varattno === null || varattno < 1) return null
    const source = rtable[varno - 1]
    if (source?.kind !== 'node') return null
    const kind = textOf(source.fields.get('rtekind'))
    let inner: Dumped | undefined
    let innerOuter: readonly Query[] = [query, ...outer]
    if (kind === '1') inner = source.fields.get('subquery')
    if (kind === '6') {
      const levelsUp = numberOf(source.fields.get('ctelevelsup'))
      const name = textOf(source.fields.get('ctename'))
      const owner = levelsUp === null ? undefined : [query, ...outer][levelsUp]
      const cte = nodesOf(owner?.fields.get('cteList')).find(
        (candidate) => candidate.kind === 'node' && textOf(candidate.fields.get('ctename')) === name
      )
      inner = cte?.kind === 'node' ? cte.fields.get('ctequery') : undefined
      innerOuter = levelsUp === null ? [] : [query, ...outer].slice(levelsUp)
    }
    // Only a set operation stops the parser's own record; anything else it records
    // nothing for (an expression, an aggregate) has no origin here either.
    if (inner?.kind !== 'node' || scopeOf(inner).branches === null) return null
    return originsAt(inner, innerOuter, varattno - 1, depth + 1)
  }
  for (const position of nodesOf(top.fields.get('targetList')).keys()) {
    const origins = originsAt(top, [], position, 0)
    if (origins !== null) tree.treeOrigins.set(position, origins)
  }

  // A select-list entry whose shape is never NULL in the view's own top query. A set
  // operation's top query lists `Var`s of the operation, never such a shape, so its
  // branches are left to the plan.
  for (const [position, entry] of nodesOf(top.fields.get('targetList')).entries()) {
    if (entry.kind !== 'node') continue
    if (neverNullByShape(entry.fields.get('expr'))) tree.neverNullColumns.add(position)
  }

  // A column whose value stands on a level a plan may spell either way — or on a path the
  // walk cannot follow at all — has no answer that holds across plans, and is named here to
  // be refused rather than read (`derive.ts`).
  const ownScope = scopeOf(top)
  for (const [position, entry] of nodesOf(top.fields.get('targetList')).entries()) {
    if (entry.kind !== 'node') continue
    const expr = entry.fields.get('expr')
    if (expr === undefined) continue
    const traced = trace(expr, ownScope, 0)
    if (traced.unfollowed || [...traced.keys].some((key) => uncertain.has(key))) {
      tree.optionallyFlattenedColumns.add(position)
    }
    if ([...traced.keys].some((key) => behindFence.has(key))) tree.fencedColumns.add(position)
  }

  const ambiguousAliases = new Set<string>()
  walkDumped(root, (node) => {
    if (node.type !== 'RANGETBLENTRY') return
    if (textOf(node.fields.get('rtekind')) !== '0') return
    const relid = numberOf(node.fields.get('relid'))
    const alias = aliasOf(node)
    if (relid === null || relid === 0 || alias === null) return
    const seen = tree.relationAliases.get(alias)
    if (seen !== undefined && seen !== relid) {
      ambiguousAliases.add(alias)
      return
    }
    tree.relationAliases.set(alias, relid)
  })
  for (const alias of ambiguousAliases) tree.relationAliases.delete(alias)

  return tree
}
