// Where a view column comes from, read off the planner's own answer.
//
// `EXPLAIN (VERBOSE, COSTS OFF, FORMAT JSON) SELECT <columns> FROM <view>` prints,
// on every plan node, the `Output` list of the expressions that node emits, in the
// same order as the query's select list. On a relation scan node it also prints
// `Schema`, `Relation Name` and `Alias`, which is what binds the `alias.column`
// spelling in an `Output` entry to a real catalog relation.
//
// Which plan comes back is the planner's judgement of cost, and that judgement moves
// with the statistics, with how many workers it may use and with every `enable_*`
// switch. What this reader answers must not: a derivation that moved with the plan
// would publish one contract against the empty database a schema is generated from
// and another against production. So the nodes that merely hand their child's select
// list on are stepped over rather than read (`PASS_THROUGH_NODE_TYPES`), and every
// reading that would have depended on the planner being generous is refused instead —
// deterministically, on a property of the query rather than of the day's plan.
// `invariance.ts` is the proof.
//
// This module is the reader of that answer and nothing else: it turns one plan into
// the sources of one requested column each, or a named refusal where the plan does
// not say. It never guesses. Which sets of those columns the plan proves unique is
// the other question the same plan answers, and `plan-keys.ts` reads it.
//
// A column is a *proxy* of a base column when its value in every row is either that
// base column's value or NULL — the criterion this reader implements. A bare
// reference is one. So is a bare reference under a cast, but only the catalog can
// say whether that cast leaves the value alone, so the types the value passed
// through are recorded here (`coerced`, `via`) and judged in `derive.ts`. A `UNION`
// branch that contributes only a NULL literal contributes no value at all, and drops
// out.
//
// The plan also answers the second half of "the base column's value or NULL": which
// of the two halves is still open. A scan standing on the nulled side of an outer
// join hands out a row of NULLs where nothing matched, and a `UNION` branch spelling
// a NULL literal writes one directly; `GROUP BY ROLLUP` and its kin add a
// superaggregate row in which the grouping columns are NULL. Where none of that
// stands over a column, the plan leaves it exactly as its base column, and
// `derive.ts` may ask `pg_attribute.attnotnull` whether that is never NULL. The plan
// is asked only about its own shape: no expression in it is examined, so a column
// made non-null by `COALESCE` or by a strict function reads here as nullable like any
// other; what the plan's qualifiers reject — `IS NOT NULL`, a strict equality — is
// read by `plan-qualifiers.ts` and recorded on the origin.

import { readPlanKeys, unwrap } from './plan-keys.ts'
import type { KeyReadingContext, PlanKey, UniqueKeysOf } from './plan-keys.ts'
import { qualifiedReference, readQualifiedNonNull } from './plan-qualifiers.ts'
import type { QualifierCatalog } from './plan-qualifiers.ts'
import { evaluateExpression, parseExpression } from './plan-expressions.ts'
import type { ExpressionNullability } from './plan-expressions.ts'

/** What the catalog answers for the plan: the keys a relation has, the qualifiers
 * a scan applies without printing them, and what the expression rules ask. */
export interface PlanCatalog extends QualifierCatalog {
  uniqueKeysOf: UniqueKeysOf
  /** Whether a base column of a catalog relation is NOT NULL in `pg_attribute`. */
  columnNotNull: (schema: string, relation: string, column: string) => boolean | undefined
  /**
   * Built-in spellings a user-defined function or operator has taken over, so the
   * non-nullness rule that spelling carries does not hold in this database.
   */
  shadowedNames: ReadonlySet<string>
  /**
   * Each `WITH` query of this view's defining query, by name, and its column names in
   * select-list order — the map a `CTE Scan` reads a column by. Read from the view's
   * stored rewrite tree (`view-tree.ts`); empty where it could not be read, which
   * leaves a `CTE Scan` refused as before.
   */
  cteColumns: ReadonlyMap<string, string[]>
  /**
   * Each `WITH` query's own columns' origins, in order: the base column each column is
   * a reference to, or `null` where it is an expression. A plan subplan named after a
   * `WITH` query is read only where it is proved to be that query's materialization by
   * matching these, position for position.
   */
  cteOrigins: ReadonlyMap<string, ({ schema: string; relation: string; column: string } | null)[]>
  /**
   * Whether each of this view's own `WITH` queries is materialized by PostgreSQL (see
   * `view-tree.ts`): a plan carries a `CTE <name>` subplan and a `CTE Scan` only for a
   * materialized query, so a name this view inlines has no scan of its own and any scan
   * of that name is another query's.
   */
  cteMaterialized: ReadonlyMap<string, boolean>
  /** How many times each `WITH` query is referenced in this view's own query. */
  cteRefCount: ReadonlyMap<string, number>
  /**
   * Each row-preserving fence of this view's own query (`view-tree.ts`), by the name a kept
   * `Subquery Scan` over it carries. Where `setrefs.c` removes the scan the plan prints the
   * fence's columns flattened and they are read as such; where it keeps it, the scan is
   * crossed like a view, by these columns, once its select list is proved the fence's own.
   */
  fencedSubqueries: ReadonlyMap<string, FencedSubqueryColumns>
  /**
   * The names this view's plan spells exactly once (`collect.ts`, `namesSpelledOnceInPlan`).
   * A kept fence's `Subquery Scan` and a `WITH` query's `CTE Scan` are pinned to the view's
   * own query by name alone, and only by a name here: a name spelled twice may be another
   * query's — a view the analysed one reads, a function it inlines — and nothing in the plan
   * says which.
   */
  namesSpelledOnce: NamesSpelledOnce
}

/**
 * The names a plan spells exactly once, by the namespace `EXPLAIN` prints them in: a scan by
 * its range-table entry's name, a `WITH` query's subplan by the query's name.
 */
export interface NamesSpelledOnce {
  scans: ReadonlySet<string>
  withQueries: ReadonlySet<string>
}

/** A row-preserving fence's columns in select-list order, and the base column each reads. */
export interface FencedSubqueryColumns {
  columns: string[]
  /** By position: the base column the entry is a reference to, or `null` for an expression. */
  origins: ({ schema: string; relation: string; column: string } | null)[]
}

/** One plan node of `EXPLAIN (FORMAT JSON)`, as much of it as this reader uses. */
export interface ExplainPlanNode {
  'Node Type': string
  Output?: string[]
  Plans?: ExplainPlanNode[]
  Schema?: string
  'Relation Name'?: string
  Alias?: string
  /** `Inner`, `Left`, `Right`, `Full`, `Semi`, `Anti` on a join node. */
  'Join Type'?: string
  /** Which input of its parent this node is: `Outer`, `Inner`, `InitPlan`, `SubPlan`. */
  'Parent Relationship'?: string
  /** Present on an `Aggregate` computing `GROUPING SETS` / `ROLLUP` / `CUBE`. */
  'Grouping Sets'?: unknown
  /** The grouping of an `Aggregate` or a `Group`, one expression per entry. */
  'Group Key'?: string[]
  /** `Simple`, or `Partial` / `Finalize` for an aggregate split across workers. */
  'Partial Mode'?: string
  /** On a `CTE Scan`: the `WITH` query it reads. */
  'CTE Name'?: string
  /** On the subplan computing a `WITH` query: `CTE <name>`. */
  'Subplan Name'?: string
  /** The index an index scan reads, whose predicate may stand in for a qualifier. */
  'Index Name'?: string
  // The conditions a node applies, where `plan-keys.ts` and `plan-qualifiers.ts` read
  // what they state.
  'Hash Cond'?: string
  'Merge Cond'?: string
  'Join Filter'?: string
  Filter?: string
  'Index Cond'?: string
  'Recheck Cond'?: string
  'TID Cond'?: string
}

/**
 * A view the reader may descend through, as the catalog describes it: the column
 * names in attribute order are the positions of its select list, which is the map the
 * plan does not print and this reader needs to cross the boundary.
 */
export interface ViewShape {
  schema: string
  name: string
  /** Column names in `attnum` order. */
  columns: string[]
}

/**
 * Why the plan as a whole could not be read. Closed on purpose: a view that derives
 * nothing says which of these it is, so that "nothing was derived" is never confused
 * with "nothing was looked at", and so that every one of them can carry a case in
 * `__tests__/PgViewConstraintsPlugin.lab.sql`.
 */
export const PLAN_REFUSALS = {
  'set-operation-not-a-select-list':
    'a set operation’s branches do not each print the operation’s columns in order — ' +
    'a branch with no select list, or one whose entries are not the same width as the ' +
    'first branch’s, so nothing may be read off it position by position',
  'output-not-positional':
    'the node carrying the select list prints no `Output`, or one that does not line ' +
    'up one-to-one with the view’s columns'
} as const

export type PlanRefusal = keyof typeof PLAN_REFUSALS

/**
 * Why one column of an otherwise readable plan has no source. Closed for the same
 * reason as `PLAN_REFUSALS`, and every one of them carries a lab case.
 */
export const COLUMN_REFUSALS = {
  'unreadable-set-operation':
    'the entry is read through a recursive `WITH` query, computed by a `Recursive ' +
    'Union`: its input is one tagged stream that references its own output, and there ' +
    'is no branch to read a column off',
  'not-a-column-reference':
    'the entry is an expression, an aggregate, a constant, an operator, a subplan ' +
    'reference, a whole-row reference or a second cast — not a reference to a column',
  'unqualified-name-without-a-sole-relation':
    'the entry names a column with no prefix while the plan does not read exactly one ' +
    'relation, so which row source it belongs to is not said',
  'no-value-from-any-branch':
    'every reading of the column is a NULL literal, so no base column contributes a ' +
    'value to it',
  'through-a-materialized-with':
    'the entry is spelled with a materialized `WITH` query’s own column name, and the ' +
    'map from those names to the positions of its select list — read from the view’s ' +
    'stored rewrite tree — is not at hand',
  'through-an-unpinned-subquery':
    'the entry is spelled with the alias of a `Subquery Scan` the catalog does not pin ' +
    'to one view this relation is built on — a set operation’s own branch ' +
    '(`*SELECT* 3`), an inline `FROM (SELECT …) x`, or a source view whose alias the ' +
    'stored tree does not resolve — or one whose child does not print that view’s ' +
    'select list entry for entry',
  'through-a-row-source-the-catalog-does-not-name':
    'the entry is spelled with an alias that is not a relation scan — a function ' +
    'scan, a `VALUES` list, or a scan the plan does not carry at all because a ' +
    'constant-false qualifier removed it',
  'cast-not-value-preserving':
    'the value passed through a cast that builds a new datum or narrows it, so it is ' +
    'no longer the base column’s value',
  'plan-and-tree-disagree':
    'the plan and the view’s stored rewrite tree name different base columns for the ' +
    'column, and neither is trusted over the other',
  'through-an-optionally-flattened-query':
    'the value stands on a query a plan may print two ways — a `WITH` query this view ' +
    'inlines, or a `FROM (SELECT …)` subquery, that groups, aggregates, de-duplicates, ' +
    'limits or windows, or reads one that does: whether the planner pulls it up is its ' +
    'choice, so the column prints flattened into the plan or behind a subquery it kept, ' +
    'and the two read differently'
} as const

export type ColumnRefusal = keyof typeof COLUMN_REFUSALS

/** A view column value that is a bare reference to `schema.relation.column`. */
export interface ColumnOrigin {
  schema: string
  relation: string
  /**
   * The plan's name for the scan instance the value was read from. Two columns of
   * one composite key must share it.
   */
  alias: string
  column: string
  /**
   * The reference stood under a cast. Whether the cast leaves the value alone is a
   * question for `pg_cast` and the two column types, not for the plan text.
   */
  coerced: boolean
  /**
   * The view columns the value passed through on its way up, innermost first. Each
   * is a step whose types `derive.ts` must find value-preserving: a barrier view that
   * truncates a column and a view over it that casts the truncation back to the base
   * type would otherwise read as the base column itself.
   */
  via: { schema: string; relation: string; column: string }[]
  /**
   * The scan this value was read from stands on the nulled side of an outer join, so
   * the plan itself can hand out a NULL here whatever the base column promises.
   */
  nullExtended: boolean
  /**
   * A qualifier of the plan rejects a NULL in this reference in every row it reaches
   * the view in — `IS NOT NULL`, or a strict equality; see `plan-qualifiers.ts`.
   * Set after the reading, over every stream a union assembled the value from.
   */
  qualifiedNonNull: boolean
  /**
   * A node a condition on this column cannot be pushed through stands on the path
   * between the view's output and this scan: a `WindowAgg`, a `Limit`, a `DISTINCT ON`'s
   * `Unique`, a `ProjectSet`, or a grouping the column is not a group key of. Set after
   * the reading, over every stream a union assembled the value from.
   */
  conditionStops: boolean
}

/**
 * What one requested column is made of.
 *
 * `null` — the plan does not say. One entry — the column proxies that base column.
 * Several — a `UNION` whose branches proxy different base columns; the column is one
 * of them per row, so only a relation every one of them authorises is true of it.
 */
export type ColumnSources = ColumnOrigin[] | null

// A node that unions tuple streams. The rows above it come from several branches
// while the `Output` above it is spelled with the Vars of one branch only, so a node
// that projects over a union reads exactly like one over a single scan — which is why
// the branches are read position by position: `Append`/`Merge Append` for a
// `UNION ALL` (and an inheritance scan), `SetOp`/`HashSetOp` for `UNION`,
// `INTERSECT` and `EXCEPT`. Each branch prints the set operation's columns in its own
// order, and the column at a position of the union is the column at that position of
// whichever branch a row came from.
const SET_OPERATION_NODE_TYPES = new Set(['Append', 'Merge Append', 'SetOp', 'HashSetOp'])

// The set-operation nodes whose branches the key reader walks positionally to build
// a key of the union: a `UNION ALL` and an inheritance scan. A `SetOp`/`HashSetOp`
// de-duplicates or filters and names no key by position, so its keys are not read.
const TUPLE_UNIONING_NODE_TYPES = new Set(['Append', 'Merge Append'])

// Nodes that hand their child's select list on and say nothing of their own.
//
// Which of these stands over the plan is the planner's judgement of cost, not a
// property of the view: the same `UNION ALL` plans as `Append` at the root when the
// planner costs it serially and as `Gather` over a parallel `Append` when it does
// not, as `MergeAppend` or as `Sort` over `Append` depending on which it thinks
// cheaper, and the same `select id, code::text from t` plans as a bare scan or as a
// `Gather` over one. A reader that answered differently under each would publish a
// different contract against an empty CI database than against production, so it
// reads through them to the node that really carries the select list.
//
// Every node type here builds its target list as its child's, entry for entry —
// `make_sort`, `make_limit`, `make_material`, `make_memoize` and `make_lockrows`
// assign `lefttree->targetlist` outright, and `create_gather_plan` /
// `create_gather_merge_plan` demand the exact target list from the child. So stepping
// over one changes no position and drops no column, while two things that are only
// noise are left behind: over a union, an `Output` spelled in the vocabulary of one
// branch out of several, and over anything, the extra parentheses EXPLAIN puts round
// an expression it resolves through a node — `((t.code)::text)` at a `Gather` for the
// `(t.code)::text` the scan under it prints.
//
// `Unique` copies its child's target list the same way and is deliberately NOT here.
// De-duplication has two implementations — `Unique` over a `Sort`, and a hashed
// `Aggregate` grouping by every column — and the planner picks between them by cost.
// `Aggregate` computes and so can never be stepped over; accepting `Unique` would
// make a `SELECT DISTINCT` over a `UNION` readable under one of the two and refused
// under the other. Refusing both is the answer that does not move.
const PASS_THROUGH_NODE_TYPES = new Set([
  'Gather',
  'Gather Merge',
  'Sort',
  'Incremental Sort',
  'Limit',
  'Materialize',
  'Memoize',
  'LockRows'
])

const SUBQUERY_SCAN = 'Subquery Scan'
const CTE_SCAN = 'CTE Scan'

// The children of a node that are its input, as opposed to an `InitPlan` or a
// `SubPlan` computed beside it.
function inputChildren(node: ExplainPlanNode): ExplainPlanNode[] {
  return (node.Plans ?? []).filter((child) => {
    const relationship = child['Parent Relationship'] ?? 'Outer'
    return relationship !== 'InitPlan' && relationship !== 'SubPlan'
  })
}

/**
 * The node of this plan that really carries the view's select list: the root, or
 * whatever stands under the pass-through nodes above it.
 */
function selectListNodeOf(root: ExplainPlanNode): ExplainPlanNode {
  let node = root
  for (let step = 0; step < 16; step++) {
    if (!PASS_THROUGH_NODE_TYPES.has(node['Node Type'])) return node
    const children = inputChildren(node)
    const only = children.length === 1 ? children[0] : undefined
    if (!only) return node
    // A `Gather` can project after all: a select-list subplan a worker may not run is
    // computed at the `Gather`, whose `Output` then carries an entry its child does
    // not. The node that prints the select list is the one to read. The entries are
    // compared, not only counted: a `Gather` computing two subplans over a child that
    // prints three columns has as many entries as its child, and reading the child by
    // position would name its columns as the subplans' values. An entry that hands a
    // computed value of the child on is printed as that value in parentheses, and is
    // the child's own.
    if (
      node.Output &&
      only.Output &&
      (node.Output.length !== only.Output.length ||
        node.Output.some((entry, position) => {
          const child = only.Output?.[position]
          return entry !== child && entry !== `(${child})`
        }))
    ) {
      return node
    }
    node = only
  }
  return node
}

// A recursive `WITH` reads one tagged stream that references its own output, so a
// column read through it cannot be traced to a branch. Only such a column is refused: the
// rest of the plan — the relations beside the query, and a key the query cannot multiply
// — reads as it would without it. No other set operation is refused here: the branches
// of an `Append`, a `SetOp` and their kin are read position by position.
const UNREADABLE_SET_NODE_TYPES = new Set(['Recursive Union'])

// Which input of a join the join itself can null. `Left` keeps every row of its outer
// input and writes NULLs into the inner one where nothing matched; `Right` is the
// mirror; `Full` does both. Getting this backwards would declare a column NOT NULL on
// exactly the side the emptiness arrives from, so it is read off the plan's own
// `Join Type` and `Parent Relationship` rather than off the view's text — which is
// also what keeps the good case: the planner folds an outer join into an inner one
// when a strict qualifier makes the null-extended rows impossible, and then the plan
// says `Inner` and the column is non-null however the view spelled it.
//
// `Semi` and `Anti` emit no column of their inner input at all, and `Right Semi` and
// `Right Anti` none of their outer one; that input is listed here so that an entry
// appearing in one all the same is read as nullable rather than trusted, and the side
// they emit is left alone — the planner turns one into the other by cost. A join type
// this map does not know nulls both sides.
const JOIN_TYPE_NULLED_SIDES = new Map<string, ReadonlySet<string>>([
  ['Inner', new Set()],
  ['Left', new Set(['Inner'])],
  ['Right', new Set(['Outer'])],
  ['Full', new Set(['Outer', 'Inner'])],
  ['Semi', new Set(['Inner'])],
  ['Anti', new Set(['Inner'])],
  ['Right Semi', new Set(['Outer'])],
  ['Right Anti', new Set(['Outer'])]
])
const BOTH_JOIN_SIDES: ReadonlySet<string> = new Set(['Outer', 'Inner'])

// The two `Parent Relationship` values that make a child an input of the join above
// it. A child that is an `InitPlan` or a `SubPlan` is computed beside the join, not
// joined by it, and no outer join nulls it.
const JOIN_INPUT_RELATIONSHIPS: ReadonlySet<string> = new Set(['Outer', 'Inner'])

/**
 * Every scan instance, by alias, that stands on the nulled side of an outer join
 * somewhere between itself and the root of the plan — and every plan node,
 * computed columns included, that stands on one.
 *
 * An alias reached on a nulled path anywhere is nulled everywhere it is read: two
 * scan instances the plan gave one name are not told apart here, and the side that
 * loses is the claim of non-nullness. The nodes are the same answer for the
 * expressions a node prints: a `count(*)` computed below an outer join is NULL in
 * every row the join padded, whatever `count` promises about the rows it counted.
 */
function nullExtendedIn(root: ExplainPlanNode): {
  aliases: Set<string>
  nodes: Set<ExplainPlanNode>
} {
  const aliases = new Set<string>()
  const nodes = new Set<ExplainPlanNode>()
  const visit = (node: ExplainPlanNode, underNull: boolean): void => {
    if (underNull) {
      nodes.add(node)
      if (node.Alias !== undefined) aliases.add(node.Alias)
    }
    const joinType = node['Join Type']
    const nulledSides =
      joinType === undefined ? undefined : (JOIN_TYPE_NULLED_SIDES.get(joinType) ?? BOTH_JOIN_SIDES)
    for (const child of node.Plans ?? []) {
      const relationship = child['Parent Relationship'] ?? ''
      const nulledHere =
        nulledSides !== undefined &&
        JOIN_INPUT_RELATIONSHIPS.has(relationship) &&
        nulledSides.has(relationship)
      visit(child, underNull || nulledHere)
    }
  }
  visit(root, false)
  return { aliases, nodes }
}

// `quote_identifier` spelling: either a bare lower-case identifier, or a
// double-quoted one in which an embedded quote is doubled.
const IDENTIFIER = String.raw`(?:[a-z_][a-z0-9_$]*|"(?:[^"]|"")*")`
const QUALIFIED_REFERENCE = new RegExp(`^(${IDENTIFIER})\\.(${IDENTIFIER})$`)
// `(alias.column)::type` — the deparser always parenthesises the cast's argument.
const COERCED_REFERENCE = new RegExp(`^\\((${IDENTIFIER})\\.(${IDENTIFIER})\\)::.+$`)
// A query with one range table entry has nothing to disambiguate, so `EXPLAIN`
// prints its columns unqualified. That is the ordinary shape of a materialized
// view's defining query, and of nothing else this reader meets.
const UNQUALIFIED_REFERENCE = new RegExp(`^(${IDENTIFIER})$`)
const UNQUALIFIED_COERCED_REFERENCE = new RegExp(`^\\((${IDENTIFIER})\\)::.+$`)
// A branch of a `UNION` that contributes no value: the column is NULL in its rows.
const NULL_LITERAL = /^NULL(?:::.+)?$/

function unquote(identifier: string): string {
  if (!identifier.startsWith('"')) return identifier
  return identifier.slice(1, -1).replaceAll('""', '"')
}

/**
 * Parses one `Output` entry that must be a reference to a column, optionally under
 * one cast. Anything else — an operator, a function call, a constant, a nested cast,
 * a subplan reference, a whole-row `alias.*` — is not a column reference and yields
 * `null`.
 */
export function parseReference(
  entry: string
): { alias: string | null; column: string; coerced: boolean } | null {
  const bare = QUALIFIED_REFERENCE.exec(entry)
  if (bare?.[1] !== undefined && bare[2] !== undefined) {
    return { alias: unquote(bare[1]), column: unquote(bare[2]), coerced: false }
  }
  const coerced = COERCED_REFERENCE.exec(entry)
  if (coerced?.[1] !== undefined && coerced[2] !== undefined) {
    return { alias: unquote(coerced[1]), column: unquote(coerced[2]), coerced: true }
  }
  const unqualified = UNQUALIFIED_REFERENCE.exec(entry)
  if (unqualified?.[1] !== undefined) {
    return { alias: null, column: unquote(unqualified[1]), coerced: false }
  }
  const unqualifiedCoerced = UNQUALIFIED_COERCED_REFERENCE.exec(entry)
  if (unqualifiedCoerced?.[1] !== undefined) {
    return { alias: null, column: unquote(unqualifiedCoerced[1]), coerced: true }
  }
  return null
}

function walk(node: ExplainPlanNode, visit: (node: ExplainPlanNode) => void): void {
  visit(node)
  for (const child of node.Plans ?? []) walk(child, visit)
}

function countNodes(root: ExplainPlanNode, predicate: (node: ExplainPlanNode) => boolean): number {
  let count = 0
  walk(root, (node) => {
    if (predicate(node)) count += 1
  })
  return count
}

function collectNodes(
  root: ExplainPlanNode,
  predicate: (node: ExplainPlanNode) => boolean
): ExplainPlanNode[] {
  const found: ExplainPlanNode[] = []
  walk(root, (node) => {
    if (predicate(node)) found.push(node)
  })
  return found
}

/**
 * Every relation scan in the plan, by the alias its `Output` entries are spelled
 * with. An alias bound to two different relations is dropped rather than guessed;
 * PostgreSQL renames colliding range-table entries before printing, so this is
 * insurance, not a code path we expect to take.
 */
export function scanAliases(
  root: ExplainPlanNode
): Map<string, { schema: string; relation: string }> {
  const found = new Map<string, { schema: string; relation: string }>()
  const ambiguous = new Set<string>()
  walk(root, (node) => {
    const alias = node.Alias
    const schema = node.Schema
    const relation = node['Relation Name']
    if (alias === undefined || schema === undefined || relation === undefined) return
    const existing = found.get(alias)
    if (existing && (existing.schema !== schema || existing.relation !== relation)) {
      ambiguous.add(alias)
      return
    }
    found.set(alias, { schema, relation })
  })
  for (const alias of ambiguous) found.delete(alias)
  return found
}

/** Every alias-bearing node, by alias, so an alias that is not a relation still has a kind. */
function aliasNodeTypes(root: ExplainPlanNode): Map<string, string> {
  const kinds = new Map<string, string>()
  walk(root, (node) => {
    if (node.Alias !== undefined && !kinds.has(node.Alias)) kinds.set(node.Alias, node['Node Type'])
  })
  return kinds
}

// The name a `CTE Scan` prints for the query it reads: `Subplan Name` is `CTE <name>`
// on the subplan that computes the query, and `CTE Name` is where a scan says which
// query it reads.
const CTE_SUBPLAN_PREFIX = 'CTE '

/**
 * Every subplan computing a `WITH` query of this name. A name can be shared by several —
 * the same name at two query levels, or a `WITH` query of a view or a function the
 * analysed view goes through — so all are kept and one is proved to be the analysed
 * view's own query before it is read (`provedSubplan`).
 */
function cteSubplansIn(root: ExplainPlanNode): Map<string, ExplainPlanNode[]> {
  const subplans = new Map<string, ExplainPlanNode[]>()
  walk(root, (node) => {
    const name = node['Subplan Name']
    if (typeof name === 'string' && name.startsWith(CTE_SUBPLAN_PREFIX)) {
      const cte = name.slice(CTE_SUBPLAN_PREFIX.length)
      const found = subplans.get(cte)
      if (found) found.push(node)
      else subplans.set(cte, [node])
    }
  })
  return subplans
}

/** How many `CTE Scan`s the plan carries for each `WITH` query name. */
function cteScanCountsIn(root: ExplainPlanNode): Map<string, number> {
  const counts = new Map<string, number>()
  walk(root, (node) => {
    if (node['Node Type'] !== CTE_SCAN) return
    const name = node['CTE Name']
    if (typeof name === 'string') counts.set(name, (counts.get(name) ?? 0) + 1)
  })
  return counts
}

/** The `WITH` query each `CTE Scan` alias reads, by alias. */
function cteAliasesIn(root: ExplainPlanNode): Map<string, string> {
  const aliases = new Map<string, string>()
  walk(root, (node) => {
    if (
      node['Node Type'] === CTE_SCAN &&
      node.Alias !== undefined &&
      node['CTE Name'] !== undefined
    ) {
      aliases.set(node.Alias, node['CTE Name'])
    }
  })
  return aliases
}

/**
 * A `Subquery Scan` this reader may descend through, and the node under it that
 * carries the crossed view's select list.
 *
 * PostgreSQL leaves a `Subquery Scan` where it could not flatten a view into the
 * query above it — which is every security-barrier view whose columns the query above
 * narrows, and therefore the shape of every layered surface projection in this
 * repository. The node prints its alias and spells its `Output` with the inner view's
 * own column names, and nothing else: no schema, no relation name, and no map from
 * those names to positions. The catalog holds that map, because a view's columns in
 * `attnum` order *are* the positions of its select list, and the plan can be checked
 * against it — the child of such a node prints the inner view's select list entry for
 * entry, the columns nobody above asked for replaced by NULL constants but never
 * dropped, so the entry count must equal the view's column count or this is not that
 * view.
 */
type CrossableSubquery =
  | {
      /** A view the catalog pins, recorded as a waypoint of every value read through it. */
      kind: 'view'
      view: ViewShape
      /** The node under the `Subquery Scan` that carries the inner view's select list. */
      selectList: ExplainPlanNode
      /** When that node is a union, its branches; each prints the whole select list. */
      branches: ExplainPlanNode[] | null
    }
  | {
      /**
       * A row-preserving fence of the analysed view's own query (`view-tree.ts`), whose
       * column is its select-list entry's value, of that entry's type, with no step to judge.
       */
      kind: 'fence'
      /** The fence's column names, in the order the node under it prints them. */
      columns: string[]
      /** The node under the `Subquery Scan` that carries the fence's select list. */
      selectList: ExplainPlanNode
    }

/** A crossed boundary's column names, in the order the node under it prints them. */
function boundaryColumns(crossable: CrossableSubquery): string[] {
  return crossable.kind === 'view' ? crossable.view.columns : crossable.columns
}

/** A crossed view's union branches; a fence is never a set operation. */
function boundaryBranches(crossable: CrossableSubquery): ExplainPlanNode[] | null {
  return crossable.kind === 'view' ? crossable.branches : null
}

/** One branch of a set operation: the node printing its select list, and the entries. */
interface UnionBranch {
  node: ExplainPlanNode
  output: string[]
}

/** One column of a set operation, and the branches whose value it is. */
interface UnionColumn {
  branches: UnionBranch[]
  /** The position of the column in every branch's select list. */
  position: number
}

/**
 * Whether some branch of the column's set operation spells two of its positions alike:
 * the node above the operation prints one branch's spelling, and which branch is the
 * planner's choice, so such a column is told apart by position only, never by text.
 */
function spellsTwice(column: UnionColumn): boolean {
  return column.branches.some((branch) => {
    const spellings = branch.output.map((entry) => unwrap(entry))
    return new Set(spellings).size !== spellings.length
  })
}

/**
 * The columns of every set operation whose branches print the operation's select list
 * position for position.
 *
 * A set operation is identified by the node that prints its columns, not by the text of
 * an `Output` entry: the same spelling can name a column of two set operations at once —
 * a union over a union, or a branch of one union read through another — and no reading
 * of the text can say which was meant. What does say it is the position: a node above a
 * set operation prints the operations's columns position for position, and a value read
 * at a position of a node is the set operation's column at that same position. So the
 * reader resolves a column from the node it stands on (`OriginReader.columnsOf`), and
 * the spelling is only a fallback for a reference inside a larger expression, where no
 * position is at hand.
 */

/**
 * Whether everything this `Subquery Scan` says about itself agrees with the boundary it
 * would be pinned to. The plan offers the alias and nothing else, so the alias is
 * matched by name — and a name is only evidence while nothing contradicts it. Every
 * entry of the node's own `Output` that is a plain reference to its own alias must
 * name a column the boundary has; one that does not means the node is some other
 * subquery that happens to be called this, and the node is left uncrossed.
 */
function namesOnlyColumnsOf(node: ExplainPlanNode, alias: string, columns: string[]): boolean {
  for (const entry of node.Output ?? []) {
    const reference = parseReference(entry)
    if (!reference || reference.alias !== alias) continue
    if (!columns.includes(reference.column)) return false
  }
  return true
}

/**
 * Whether the select list under a kept `Subquery Scan` is the fence's own, position for
 * position: an entry the fence's tree traces to a base column is a bare reference to that
 * column of a scan the plan names, and an entry it does not is not one. An entry the plan
 * replaced by a `NULL` constant is a column nobody above the scan reads, and says nothing
 * either way. The name is the plan's only other evidence, and the same name can stand for a
 * subquery of a view or a function the analysed view goes through; this is what tells the
 * fence's own select list from another's.
 */
function printsFenceSelectList(
  output: string[],
  fence: FencedSubqueryColumns,
  relations: ReadonlyMap<string, { schema: string; relation: string }>
): boolean {
  if (output.length !== fence.columns.length) return false
  return output.every((entry, position) => {
    if (NULL_LITERAL.test(entry)) return true
    const origin = fence.origins[position] ?? null
    const reference = parseReference(entry)
    const bare = reference !== null && !reference.coerced && reference.alias !== null
    if (origin === null) return !bare
    if (!bare) return false
    const relation = relations.get(reference.alias ?? '')
    return (
      relation !== undefined &&
      relation.schema === origin.schema &&
      relation.relation === origin.relation &&
      reference.column === origin.column
    )
  })
}

function crossableSubqueries(
  root: ExplainPlanNode,
  candidates: ReadonlyMap<string, ViewShape>,
  fences: ReadonlyMap<string, FencedSubqueryColumns>,
  namesSpelledOnce: NamesSpelledOnce,
  relations: ReadonlyMap<string, { schema: string; relation: string }>
): Map<string, CrossableSubquery> {
  const crossable = new Map<string, CrossableSubquery>()
  const scans = collectNodes(root, (candidate) => candidate['Node Type'] === SUBQUERY_SCAN)
  const scansByAlias = new Map<string, number>()
  for (const node of scans) {
    if (node.Alias !== undefined) {
      scansByAlias.set(node.Alias, (scansByAlias.get(node.Alias) ?? 0) + 1)
    }
  }
  for (const node of scans) {
    const alias = node.Alias
    if (alias === undefined) continue
    const children = inputChildren(node)
    const only = children.length === 1 ? children[0] : undefined
    if (!only) continue
    const selectList = selectListNodeOf(only)
    const view = candidates.get(alias)
    if (!view) {
      // A row-preserving fence of the view's own query, kept. The scan carries the fence's
      // name and nothing else, so it is the fence's only where that name is spelled once in
      // the whole plan — every tree the plan expands — and the plan carries one scan of it.
      // Its select list must then agree with the fence's own, position for position: the
      // plan and the tree describe the same query.
      const fence = fences.get(alias)
      if (!fence || !namesSpelledOnce.scans.has(alias) || scansByAlias.get(alias) !== 1) continue
      if (SET_OPERATION_NODE_TYPES.has(selectList['Node Type'])) continue
      if (!printsFenceSelectList(selectList.Output ?? [], fence, relations)) continue
      if (!namesOnlyColumnsOf(node, alias, fence.columns)) continue
      crossable.set(alias, { kind: 'fence', columns: fence.columns, selectList })
      continue
    }
    if (SET_OPERATION_NODE_TYPES.has(selectList['Node Type'])) {
      const branches = inputChildren(selectList)
      if (branches.length === 0) continue
      if (!branches.every((branch) => branch.Output?.length === view.columns.length)) continue
      if (!namesOnlyColumnsOf(node, alias, view.columns)) continue
      crossable.set(alias, { kind: 'view', view, selectList, branches })
      continue
    }
    if (selectList.Output?.length !== view.columns.length) continue
    if (!namesOnlyColumnsOf(node, alias, view.columns)) continue
    crossable.set(alias, { kind: 'view', view, selectList, branches: null })
  }
  return crossable
}

/**
 * One reading of one column: the base columns behind it, whether a NULL of the plan's
 * own reaches it, and — where there are no base columns — which refusal that is.
 */
interface Reading {
  /** `null` where the plan does not say; empty where no branch contributes a value. */
  origins: ColumnOrigin[] | null
  /** The plan writes a NULL of its own into this column. */
  nullValue: boolean
  reason: ColumnRefusal | null
  /**
   * The expression rules' answer for a column a set operation assembled, where that is
   * more than the origins say: a branch spelling a literal has no base column yet its
   * value is never NULL, and the union's column is never NULL where every branch's is.
   * Absent for a column read off one scan, whose nullability the origins already give.
   */
  nullability?: ExpressionNullability
}

function unknown(reason: ColumnRefusal): Reading {
  return { origins: null, nullValue: true, reason }
}

/**
 * Merges the readings of one column across the branches of a union.
 *
 * A branch contributing a NULL literal contributes no value and drops out; a branch
 * the reader could not read leaves the whole column unknown, because a relation
 * derived from the branches that were read would be a claim about rows that came
 * from the one that was not.
 */
function mergeReadings(readings: Reading[]): Reading {
  const origins: (ColumnOrigin & { aliases: Set<string> })[] = []
  let nullValue = false
  for (const reading of readings) {
    if (reading.origins === null) {
      // A branch the reader could not read leaves the whole column unknown, and the
      // column carries that branch's own refusal: a source taken from the branches
      // that were read would be a claim about the rows of the one that was not.
      return { origins: null, nullValue: true, reason: reading.reason ?? 'not-a-column-reference' }
    }
    nullValue = nullValue || reading.nullValue
    for (const origin of reading.origins) {
      const same = origins.find(
        (seen) =>
          seen.schema === origin.schema &&
          seen.relation === origin.relation &&
          seen.column === origin.column
      )
      if (same) {
        // One base column reached through two branches: still one column, but the two
        // branches are two row streams, so the instance is the pair of them.
        same.aliases.add(origin.alias)
        same.coerced = same.coerced || origin.coerced
        same.nullExtended = same.nullExtended || origin.nullExtended
        same.conditionStops = same.conditionStops || origin.conditionStops
        continue
      }
      origins.push({ ...origin, aliases: new Set([origin.alias]) })
    }
  }
  // The order the branches arrive in is the planner's: a parallel `Append` lists its
  // children by the cost of running them, an ordinary one in the set operation's own
  // order. Neither is a fact about the view, so what is kept is sorted rather than
  // taken as it came, and the same goes for the names of the streams a column was
  // assembled from.
  const sorted = origins
    .map(({ aliases, ...origin }) => ({ ...origin, alias: [...aliases].sort().join('∨') }))
    .sort((left, right) =>
      `${left.schema}.${left.relation}.${left.column}`.localeCompare(
        `${right.schema}.${right.relation}.${right.column}`
      )
    )
  return { origins: sorted, nullValue, reason: null }
}

/**
 * The two boundaries the reader crosses, and where each one's map lives.
 *
 * A `WITH` query referenced once is inlined and leaves no boundary at all; referenced
 * twice it is materialized, and then the reader above it says `live_routes.currency_id`
 * — the name of the `WITH` query's own column, not of any relation. Crossing that needs
 * the map from the `WITH` query's column names to the positions of its select list, and
 * the plan does not hold it: the `CTE <name>` subplan node prints the select list in
 * order but never its names, and a `CTE Scan` prints names in the order its own parent
 * asked for. Recovering the map from a scan that happens to print the whole list is an
 * answer that exists on the days the planner is generous; the map the view's stored
 * rewrite tree holds (`cteColumns`, read by `view-tree.ts`) is a fact about the schema
 * and is what this reader uses.
 *
 * A view is the other boundary, and there the map — a view's columns in `attnum` order
 * are the positions of its select list — is in the catalog rather than the plan. So a
 * `Subquery Scan` the catalog pins to one view this relation is built on is descended
 * through, and a `CTE Scan` whose tree names the query's columns is descended into its
 * subplan.
 */
class OriginReader {
  private readonly relations: Map<string, { schema: string; relation: string }>
  /**
   * The one relation an unqualified column name can belong to, when there is one.
   * `EXPLAIN` prints a prefix only where the plan's flattened range table has more
   * than one entry, so an unqualified name is the planner saying there is nothing
   * else it could be — and the plan's single row source says which relation that is.
   */
  private readonly soleRelation: { alias: string; schema: string; relation: string } | null
  /** Scan instances an outer join above them can null. */
  private readonly nulled: ReadonlySet<string>
  /** Plan nodes an outer join above them can null the whole output of. */
  private readonly nulledNodes: ReadonlySet<ExplainPlanNode>
  private readonly crossable: ReadonlyMap<string, CrossableSubquery>
  private readonly aliasKinds: ReadonlyMap<string, string>
  /** The `WITH` query each `CTE Scan` alias reads, and every subplan named for a query. */
  private readonly cteOfAlias: ReadonlyMap<string, string>
  private readonly cteSubplans: ReadonlyMap<string, ExplainPlanNode[]>
  /** How many `CTE Scan`s the plan carries for each `WITH` query name. */
  private readonly cteScanCounts: ReadonlyMap<string, number>
  private readonly cteStack = new Set<string>()
  /** A `WITH` query name's proved subplan, or `null` where none was proved. */
  private readonly cteProven = new Map<string, ExplainPlanNode | null>()
  private readonly catalog: PlanCatalog
  /** Every set operation column each `Output` entry spelling is claimed by, by entry. */
  private readonly unionClaims: ReadonlyMap<string, UnionColumn[]>
  /** Branch scan aliases of every set operation, by alias. */
  private readonly unionAliases: ReadonlySet<string>
  /** Whether a set operation's branches print no select list to read positionally. */
  private readonly unionsUnreadable: boolean
  /** Per node, the set operation column each of its `Output` positions is. */
  private readonly columnsMemo = new Map<ExplainPlanNode, (UnionColumn | null)[]>()
  private readonly unionMemo = new Map<UnionColumn, Reading>()
  private readonly unionPending = new Set<UnionColumn>()

  constructor(
    root: ExplainPlanNode,
    candidates: ReadonlyMap<string, ViewShape>,
    catalog: PlanCatalog
  ) {
    this.relations = scanAliases(root)
    const nullExtended = nullExtendedIn(root)
    this.nulled = nullExtended.aliases
    this.nulledNodes = nullExtended.nodes
    this.crossable = crossableSubqueries(
      root,
      candidates,
      catalog.fencedSubqueries,
      catalog.namesSpelledOnce,
      this.relations
    )
    this.aliasKinds = aliasNodeTypes(root)
    this.cteOfAlias = cteAliasesIn(root)
    this.cteSubplans = cteSubplansIn(root)
    this.cteScanCounts = cteScanCountsIn(root)
    const unions = this.indexUnions(root)
    this.unionClaims = unions.claims
    this.unionAliases = unions.aliases
    this.unionsUnreadable = unions.unreadable
    const [sole] = [...this.relations]
    const aliasNodes = countNodes(root, (node) => node.Alias !== undefined)
    this.soleRelation =
      aliasNodes === 1 && this.relations.size === 1 && sole ? { alias: sole[0], ...sole[1] } : null
    this.catalog = catalog
  }

  /**
   * `Subquery Scan` nodes this reader descends through, by alias, as the key and qualifier
   * readers cross them: by the boundary's columns, a view's and a fence's alike.
   */
  get crossed(): KeyReadingContext['crossed'] {
    return new Map(
      [...this.crossable].map(([alias, crossable]) => [
        alias,
        {
          columns: boundaryColumns(crossable),
          selectList: crossable.selectList,
          branches: boundaryBranches(crossable)
        }
      ])
    )
  }

  /** Whether a set operation's branches print no select list to read positionally. */
  get ambiguousUnions(): boolean {
    return this.unionsUnreadable
  }

  /** The alias an unqualified column name belongs to, where there is one. */
  get soleAlias(): string | null {
    return this.soleRelation?.alias ?? null
  }

  /**
   * The base columns one `Output` entry reads. `crossing` holds the aliases of the
   * `Subquery Scan` nodes already descended through on the way here: a plan's
   * range-table names are unique, so an alias that came round twice would be a
   * cycle, which PostgreSQL does not allow between views and this reader does not
   * follow.
   *
   * `node` and `position` are the plan node that printed the entry and its position
   * there. A value at a position of a node is the set operation column at that
   * position when the node carries one (`columnsOf`), which is how the same spelling
   * standing for two set operations — a union over a union — is told apart: by where
   * it stands, not by how it is spelled. `branchLocal` says the entry is one branch's
   * own select-list entry, so a spelling that names a column of the union the branch
   * belongs to is the value read here, not the union's column again.
   */
  read(
    entry: string,
    crossing: ReadonlySet<string> = new Set(),
    branchLocal = false,
    node: ExplainPlanNode | undefined = undefined,
    position: number | undefined = undefined
  ): Reading {
    const atNode = this.columnAt(entry, node, position)
    if (atNode) {
      if (this.unionPending.has(atNode)) return unknown('not-a-column-reference')
      return this.readUnionColumn(atNode, crossing)
    }
    if (!branchLocal) {
      const claims = this.unionClaims.get(entry)
      if (claims !== undefined && claims.length === 1) {
        const [column] = claims
        // A set operation spelling two columns alike in some branch is told apart by
        // position only (`spellsTwice`): a spelling claimed by one of its columns under
        // this plan may be ambiguous under another.
        if (column && spellsTwice(column)) return unknown('not-a-column-reference')
        if (column && !this.unionPending.has(column)) return this.readUnionColumn(column, crossing)
      }
      const reference = parseReference(entry)
      if (reference?.alias != null && this.unionAliases.has(reference.alias)) {
        // A column of a set operation's branch reached somewhere its position in the
        // branch is not the entry itself — inside a larger expression. The same spelling
        // may stand for another branch's column of a different type, so which value it
        // is is not said here, and the column stays unknown rather than read off one
        // branch.
        return unknown('not-a-column-reference')
      }
    }
    return this.readEntry(entry, crossing)
  }

  /**
   * The set operation column a node's `Output` position is, or `null` where the value
   * at that position is not one column of a set operation.
   *
   * A set operation node's own positions are its columns. A node that hands a value
   * on — a pass-through, a de-duplication, a `Subquery Scan` — is followed to the
   * child whose entry at that position is the same value; a grouping or a join is
   * followed through the entry it prints, which its input prints too. A set operation
   * inside a view this reader crosses is read by the cross itself, so a pinned
   * `Subquery Scan` is a boundary here and not followed.
   */
  private columnAt(
    entry: string,
    node: ExplainPlanNode | undefined,
    position: number | undefined
  ): UnionColumn | undefined {
    if (node === undefined) return undefined
    const at = position ?? this.positionIn(node, entry)
    if (at === undefined) return undefined
    return this.columnsOf(node)[at] ?? undefined
  }

  /** The `Output` a node prints, or a set operation's first branch's, which is its own. */
  private representativeOutput(node: ExplainPlanNode): string[] {
    if (Array.isArray(node.Output) && node.Output.length > 0) return node.Output
    if (SET_OPERATION_NODE_TYPES.has(node['Node Type'])) {
      return this.branchesOf(node)?.[0]?.output ?? []
    }
    return []
  }

  /**
   * The position of an entry in the `Output` a node prints, where it prints one.
   *
   * A spelling printed at several positions names one position only when every one of
   * them is the same set operation column (or none is one): `a.id, a.id` over two
   * different columns of a union is two values with one spelling, and taking the first
   * would read the second column as the first — its nullability and its key with it. No
   * position is answered then, and the entry is read as an unplaced reference, as
   * `computeColumns` does for an entry two inputs print.
   */
  private positionIn(node: ExplainPlanNode, entry: string): number | undefined {
    const target = unwrap(entry)
    const found: number[] = []
    this.representativeOutput(node).forEach((candidate, index) => {
      if (unwrap(candidate) === target) found.push(index)
    })
    const [first] = found
    if (first === undefined) return undefined
    if (found.length === 1) return first
    const columns = this.columnsOf(node)
    const firstColumn = columns[first] ?? null
    return found.every((index) => (columns[index] ?? null) === firstColumn) ? first : undefined
  }

  /** The set operation column each `Output` position of `node` is, memoized. */
  private columnsOf(node: ExplainPlanNode): (UnionColumn | null)[] {
    const memoized = this.columnsMemo.get(node)
    if (memoized) return memoized
    const columns = this.computeColumns(node)
    this.columnsMemo.set(node, columns)
    return columns
  }

  private computeColumns(node: ExplainPlanNode): (UnionColumn | null)[] {
    const type = node['Node Type']
    if (SET_OPERATION_NODE_TYPES.has(type)) {
      const branches = this.branchesOf(node)
      if (branches === null) return []
      const width = branches[0]?.output.length ?? 0
      return Array.from({ length: width }, (_, position): UnionColumn => ({ branches, position }))
    }
    const inputs = inputChildren(node)
    if (type === SUBQUERY_SCAN) {
      const alias = node.Alias
      // A view this reader crosses: its columns are the view's own, read through the
      // cross, not the base columns behind it.
      if (alias !== undefined && this.crossable.has(alias)) return []
      const only = inputs.length === 1 ? inputs[0] : undefined
      const output = node.Output ?? []
      if (!only) return []
      const childColumns = this.columnsOf(only)
      if (childColumns.length !== output.length) return []
      // A `Subquery Scan` hands its child's select list on position for position. An
      // entry under a cast is a transformed value, not the child's value, and is left
      // to be read as the cast it is.
      return output.map((entry, index) => {
        const reference = parseReference(entry)
        const plain = reference !== null && !reference.coerced && reference.alias === alias
        return plain ? (childColumns[index] ?? null) : null
      })
    }
    const output = node.Output ?? []
    if (output.length === 0) return []
    // A node over one input that prints exactly that input's list, entry for entry —
    // a deduplication, a sort, a gather, a grouping on every column — hands each
    // position on as it stands. Matching by spelling cannot tell two positions apart
    // when the input spells them alike (a set operation's first branch printing `a.id`
    // twice); the position can.
    const sole = inputs.length === 1 ? inputs[0] : undefined
    if (sole !== undefined) {
      const below = this.representativeOutput(sole)
      if (
        below.length === output.length &&
        output.every((entry, index) => unwrap(entry) === unwrap(below[index] ?? ''))
      ) {
        const childColumns = this.columnsOf(sole)
        return output.map((_, index) => childColumns[index] ?? null)
      }
    }
    return output.map((entry) => {
      const target = unwrap(entry)
      const matches: { node: ExplainPlanNode; index: number }[] = []
      for (const child of inputs) {
        const childOutput = this.representativeOutput(child)
        for (let index = 0; index < childOutput.length; index++) {
          if (unwrap(childOutput[index] ?? '') === target) matches.push({ node: child, index })
        }
      }
      // An entry two inputs print is not said to come from one of them; a value the
      // node computes itself is none of its inputs'.
      if (matches.length !== 1) return null
      const [match] = matches
      if (!match) return null
      const column = this.columnsOf(match.node)[match.index] ?? null
      // A set operation one of whose branches spells two of its columns alike is
      // matched by spelling nowhere above it: which branch the plan prints first —
      // and so whether the spelling above is ambiguous — is the planner's choice, and
      // an answer that holds under one plan only is no answer.
      if (column !== null && spellsTwice(column)) return null
      return column
    })
  }

  /**
   * The branch of a set operation read at one position, as the node and entry the value
   * stands as. A branch's `Subquery Scan` — a set-operation branch, an inline subquery,
   * or a source view the plan flattened — hands its subquery's target list on position
   * for position, so a branch that is not a view this reader crosses is read through it
   * to the node printing the expressions, where a cast the operation applies to the
   * branch stands. A `Subquery Scan` the catalog pins to a view is left to the cross.
   */
  branchEntry(branch: UnionBranch, position: number): { node: ExplainPlanNode; entry: string } {
    let node = branch.node
    let entry = this.representativeOutput(node)[position] ?? ''
    for (let step = 0; step < 16; step++) {
      if (node['Node Type'] !== SUBQUERY_SCAN) break
      const alias = node.Alias
      if (alias !== undefined && this.crossable.has(alias)) break
      const inputs = inputChildren(node)
      const only = inputs.length === 1 ? inputs[0] : undefined
      if (!only) break
      const list = selectListNodeOf(only)
      const next = this.representativeOutput(list)[position] ?? ''
      if (next === '') break
      node = list
      entry = next
    }
    return { node, entry }
  }

  /** The branches of a set operation, each printing the operation's columns in order. */
  branchesOf(node: ExplainPlanNode): UnionBranch[] | null {
    const branches = inputChildren(node).map((child) => {
      const list = selectListNodeOf(child)
      // A branch that is itself a set operation prints its columns in its first
      // branch's vocabulary; it is read as that child's columns, by position.
      return { node: list, output: this.representativeOutput(list) }
    })
    if (branches.length < 2) return null
    const width = branches[0]?.output.length ?? 0
    if (width === 0) return null
    // A branch that prints a shorter list than the first is not the set operation's
    // columns in the same order, and nothing may be read off it positionally.
    if (branches.some((branch) => branch.output.length !== width)) return null
    return branches
  }

  /**
   * Every set operation's columns, by the `Output` spelling they answer to, and the
   * aliases its branches name. The spelling is only a fallback: where a spelling names
   * a column of more than one set operation — a union over another — it is a list, and
   * the position on the node (`columnsOf`) is what tells them apart.
   */
  private indexUnions(root: ExplainPlanNode): {
    claims: Map<string, UnionColumn[]>
    aliases: Set<string>
    unreadable: boolean
  } {
    const claims = new Map<string, UnionColumn[]>()
    const aliases = new Set<string>()
    let unreadable = false
    const visit = (node: ExplainPlanNode, insideCrossing: boolean): void => {
      if (!insideCrossing && SET_OPERATION_NODE_TYPES.has(node['Node Type'])) {
        const branches = this.branchesOf(node)
        if (branches === null) {
          unreadable = true
        } else {
          for (const branch of branches) {
            for (const entry of branch.output) {
              const reference = parseReference(entry)
              if (reference?.alias != null) aliases.add(reference.alias)
            }
          }
          const width = branches[0]?.output.length ?? 0
          for (let position = 0; position < width; position++) {
            const column: UnionColumn = { branches, position }
            for (const branch of branches) {
              const entry = branch.output[position] ?? ''
              const seen = claims.get(entry)
              if (seen === undefined) claims.set(entry, [column])
              else if (!seen.includes(column)) seen.push(column)
            }
          }
        }
      }
      const crossed =
        node['Node Type'] === SUBQUERY_SCAN &&
        node.Alias !== undefined &&
        this.crossable.has(node.Alias)
      for (const child of node.Plans ?? []) visit(child, insideCrossing || crossed)
    }
    visit(root, false)
    return { claims, aliases, unreadable }
  }

  /**
   * The one value every branch of a set operation answers at this column: one base
   * column per branch, and a NULL in any branch makes the column nullable there. A key
   * of the union under a column a branch reads is not carried: the union's own columns
   * are the union's answer, read by `plan-keys.ts`.
   */
  private readUnionColumn(column: UnionColumn, crossing: ReadonlySet<string>): Reading {
    const memo = this.unionMemo.get(column)
    if (memo) return memo
    if (this.unionPending.has(column)) return unknown('not-a-column-reference')
    this.unionPending.add(column)
    const merged = mergeReadings(
      column.branches.map((branch) => {
        const { node, entry } = this.branchEntry(branch, column.position)
        return this.read(entry, crossing, true, node, column.position)
      })
    )
    // The origins name the base columns a branch proxies and say nothing where a branch
    // spells a literal; the nullability is the union's own answer — never NULL only
    // where every branch's entry is — and is kept beside them.
    merged.nullability = mergeNullabilities(
      column.branches.map((branch) => {
        const { node, entry } = this.branchEntry(branch, column.position)
        return this.evaluateEntry(entry, node, crossing, true)
      })
    )
    this.unionPending.delete(column)
    this.unionMemo.set(column, merged)
    return merged
  }

  /** The reading of one entry that is not itself a set operation's column. */
  readEntry(entry: string, crossing: ReadonlySet<string> = new Set()): Reading {
    if (NULL_LITERAL.test(entry)) return { origins: [], nullValue: true, reason: null }
    const reference = parseReference(entry)
    if (!reference) return unknown('not-a-column-reference')
    if (reference.alias === null) {
      const sole = this.soleRelation
      if (!sole) return unknown('unqualified-name-without-a-sole-relation')
      return this.origin(sole.schema, sole.relation, sole.alias, reference)
    }
    const relation = this.relations.get(reference.alias)
    if (relation) {
      return this.origin(relation.schema, relation.relation, reference.alias, reference)
    }
    const crossable = this.crossable.get(reference.alias)
    if (crossable) {
      if (crossing.has(reference.alias)) return unknown('through-an-unpinned-subquery')
      return this.cross(crossable, reference, new Set([...crossing, reference.alias]))
    }
    const kind = this.aliasKinds.get(reference.alias)
    if (kind === CTE_SCAN) {
      return this.crossCte(reference.alias, reference.column, crossing)
    }
    if (kind === SUBQUERY_SCAN) return unknown('through-an-unpinned-subquery')
    return unknown('through-a-row-source-the-catalog-does-not-name')
  }

  /**
   * The subplan a `CTE Scan` of this view's `WITH` query `name` may be read by, or `null`.
   *
   * A `WITH` name is not unique to the view: the same name can stand in a view or a
   * function the analysed view goes through, where the plan carries a `CTE <name>`
   * subplan nothing says the owner of. The name must first be spelled once across every
   * tree the plan expands (`PlanCatalog.namesSpelledOnce`), the one identity check a kept
   * fence's scan passes too. Two facts then place the view's own. A plan carries a
   * subplan and a `CTE Scan` only for a query PostgreSQL **materializes**, and the tree
   * says whether this view's own query of that name is one of those (`view-tree.ts`):
   * where it is inlined — `NOT MATERIALIZED`, or the default referenced once — the view
   * contributes no subplan at all, so any scan of that name is another query's and is
   * refused. Where it materializes, the view contributes exactly one subplan, so the plan
   * must carry exactly one: a second is another query's query of the same name, and
   * nothing says which a scan reads. The plan must then name no more scans of the name
   * than the view's own query references it, and the one subplan must match the query's
   * columns' origins, position for position. Any of these unproved refuses every column
   * read through the scan.
   */
  /** Whether the plan computes this `WITH` query by a `Recursive Union`. */
  private recursive(name: string): boolean {
    return (this.cteSubplans.get(name) ?? []).some((subplan) =>
      UNREADABLE_SET_NODE_TYPES.has(subplan['Node Type'])
    )
  }

  private usableSubplan(name: string): ExplainPlanNode | null {
    if (this.catalog.cteMaterialized.get(name) !== true) return null
    if (!this.catalog.namesSpelledOnce.withQueries.has(name)) return null
    if ((this.cteSubplans.get(name) ?? []).length !== 1) return null
    if ((this.cteScanCounts.get(name) ?? 0) > (this.catalog.cteRefCount.get(name) ?? 0)) return null
    return this.provedSubplan(name)
  }

  /**
   * The one subplan that matches this view's `WITH` query `name` by its columns' origins,
   * position for position: the base column a column is a `Var` of, or an expression.
   * `null` where none matches.
   */
  private provedSubplan(name: string): ExplainPlanNode | null {
    if (this.cteProven.has(name)) return this.cteProven.get(name) ?? null
    const own = this.catalog.cteOrigins.get(name)
    const columns = this.catalog.cteColumns.get(name)
    let proved: ExplainPlanNode | null = null
    let count = 0
    if (own && columns && own.length === columns.length) {
      for (const candidate of this.cteSubplans.get(name) ?? []) {
        const output = candidate.Output ?? []
        if (output.length !== own.length) continue
        const matches = own.every((origin, position) => {
          const seen = this.subplanOrigin(output[position] ?? '')
          if (origin === null) return seen === 'expression'
          return (
            seen !== 'expression' &&
            seen !== 'unknown' &&
            seen.schema === origin.schema &&
            seen.relation === origin.relation &&
            seen.column === origin.column
          )
        })
        if (!matches) continue
        count += 1
        proved = candidate
      }
    }
    const found = count === 1 ? proved : null
    this.cteProven.set(name, found)
    return found
  }

  /**
   * What the plan names at one `Output` entry of a subplan: the base column a bare
   * reference is to, `'expression'` where the entry is anything else (a call, a cast, a
   * constant), or `'unknown'` where a reference names no relation this reader can place —
   * which proves nothing and never matches.
   */
  private subplanOrigin(
    entry: string
  ): { schema: string; relation: string; column: string } | 'expression' | 'unknown' {
    const reference = parseReference(entry)
    if (!reference || reference.coerced) return 'expression'
    const alias = reference.alias ?? this.soleRelation?.alias ?? null
    if (alias === null) return 'unknown'
    const relation = this.relations.get(alias)
    if (!relation) return 'unknown'
    return { schema: relation.schema, relation: relation.relation, column: reference.column }
  }

  /**
   * Reads one column of a `WITH` query through the subplan proved to be its own: the
   * stored tree says which position of the query's select list the column stands at, and
   * that subplan prints the select list. The value is the entry's value unchanged — a
   * `WITH` query's column is its select list entry's type — so there is no waypoint to
   * judge. A `WITH` query whose map is not in hand, or whose subplan is not proved,
   * stays refused.
   */
  private crossCte(alias: string, column: string, crossing: ReadonlySet<string>): Reading {
    const cte = this.cteOfAlias.get(alias)
    if (cte === undefined) return unknown('through-a-materialized-with')
    if (this.recursive(cte)) {
      return unknown('unreadable-set-operation')
    }
    const columns = this.catalog.cteColumns.get(cte)
    const subplan = this.usableSubplan(cte)
    if (!columns || !subplan || this.cteStack.has(cte)) {
      return unknown('through-a-materialized-with')
    }
    const position = columns.indexOf(column)
    if (position < 0) return unknown('through-a-materialized-with')
    this.cteStack.add(cte)
    const inner = this.read(subplan.Output?.[position] ?? '', crossing)
    this.cteStack.delete(cte)
    // An outer join nulls the `CTE Scan` instance, not the subplan that computes the
    // query — the subplan is an `InitPlan` beside the join and is never padded — so the
    // scan's own null-extension is what the value carries.
    if (this.nulled.has(alias)) {
      return {
        origins: inner.origins?.map((origin) => ({ ...origin, nullExtended: true })) ?? null,
        nullValue: true,
        reason: inner.reason
      }
    }
    return inner
  }

  private origin(
    schema: string,
    relation: string,
    alias: string,
    reference: { column: string; coerced: boolean }
  ): Reading {
    return {
      origins: [
        {
          schema,
          relation,
          alias,
          column: reference.column,
          coerced: reference.coerced,
          via: [],
          nullExtended: this.nulled.has(alias),
          qualifiedNonNull: false,
          conditionStops: false
        }
      ],
      nullValue: false,
      reason: null
    }
  }

  /**
   * Reads one column of a crossed view: the catalog says which position of its select
   * list the name stands at, and the node under the `Subquery Scan` prints that
   * select list. The crossed view's own column is recorded as a waypoint, because the
   * value is that column's value and the step out of it is a step between two types
   * `derive.ts` still has to find value-preserving.
   */
  private cross(
    crossable: CrossableSubquery,
    reference: { column: string; coerced: boolean },
    crossing: ReadonlySet<string>
  ): Reading {
    const position = boundaryColumns(crossable).indexOf(reference.column)
    // Every parseable reference of this node's `Output` was checked against the view's
    // columns before the node was called crossable, so a name that is not one of them
    // cannot arrive here.
    if (position < 0) return unknown('through-an-unpinned-subquery')
    // The node under the `Subquery Scan` prints the crossed view's select list position
    // for position, whether it is one expression, a de-duplication or a set operation.
    const entry = this.representativeOutput(crossable.selectList)[position] ?? ''
    const inner = this.read(entry, crossing, true, crossable.selectList, position)
    if (inner.origins === null) return inner
    if (inner.origins.length === 0) return inner
    const waypoint =
      crossable.kind === 'view'
        ? [
            {
              schema: crossable.view.schema,
              relation: crossable.view.name,
              column: reference.column
            }
          ]
        : []
    return {
      origins: inner.origins.map((origin) => ({
        ...origin,
        coerced: origin.coerced || reference.coerced,
        via: [...origin.via, ...waypoint]
      })),
      nullValue: inner.nullValue,
      reason: null
    }
  }

  /**
   * Whether the expression one `Output` entry spells can be NULL: the same
   * reading `read` gives of the column references in it, evaluated by the
   * expression rules of `plan-expressions.ts`. `node` is the node printing the
   * entry — it says whether the plan has nulled the entry's whole row, and
   * whether its aggregates group their input.
   */
  evaluateEntry(
    entry: string,
    node: ExplainPlanNode,
    crossing: ReadonlySet<string> = new Set(),
    branchLocal = false
  ): ExpressionNullability {
    if (this.nulledNodes.has(node)) return 'nullable'
    // A join that nulls one of its inputs can print the very aggregate the nulled
    // input computed — the planner inlines a grouped subquery under it whole, and the
    // aggregate lands in the join's own `Output`. In every row the join padded, that
    // value is NULL however `count` reads, and which side the entry came from is not
    // in the entry. A column reference is safe here — the alias it names says the
    // side, and `readingNullability` reads it — and so is everything else built of
    // references, whose own reading carries the side; a `count` is the one shape
    // that answers never-NULL of itself and so cannot be told apart. A join type
    // this map does not know nulls both sides, so it reads the same.
    const joinType = node['Join Type']
    if (
      joinType !== undefined &&
      (JOIN_TYPE_NULLED_SIDES.get(joinType) ?? BOTH_JOIN_SIDES).size > 0 &&
      computesCount(entry)
    ) {
      return 'unknown'
    }
    if (NULL_LITERAL.test(entry)) return 'nullable'
    // A `GROUP BY ROLLUP` and its kin emit a superaggregate row in which every
    // grouping column is NULL and which stands for no base row. Any bare column the
    // select list names is one of those grouping columns — a column outside every
    // grouping set is not valid SQL here — so where the node computes `GROUPING
    // SETS`, a column reference is nullable whatever the plan around it says. What
    // survives is what is non-null independently of any such column: a literal, a
    // `count`, a `COALESCE` with a non-null arm. `min`/`max`/`sum`/`avg` do not: the
    // grand-total row over an empty input is the aggregate over no rows, and that
    // answers NULL. So `hasGroupKey` is false here and the references a shape is
    // built of answer nullable; the shapes whose SQL definition is the claim answer
    // for themselves.
    const groupingSets = node['Grouping Sets'] !== undefined
    const reference = parseReference(entry)
    if (reference) {
      if (groupingSets) return 'nullable'
      if (reference.alias !== null) {
        if (this.aliasKinds.get(reference.alias) === CTE_SCAN) {
          return this.evaluateCte(reference.alias, reference.column, crossing)
        }
        const crossable = this.crossable.get(reference.alias)
        if (crossable) {
          // The expression rules reach across a boundary the origin reader
          // crosses too: a computed column of a crossed view is the same
          // expression one step down, read there where the node printing it
          // says what the plan does around it.
          if (crossing.has(reference.alias)) return 'unknown'
          return this.evaluateCrossed(
            crossable,
            reference.column,
            new Set([...crossing, reference.alias]),
            branchLocal
          )
        }
      }
      return this.readingNullability(
        this.read(entry, crossing, branchLocal, node, this.positionIn(node, entry))
      )
    }
    return evaluateExpression(parseExpression(entry), {
      column: (referenceText) =>
        groupingSets
          ? 'nullable'
          : this.readingNullability(this.read(referenceText, crossing, branchLocal)),
      hasGroupKey: groupsItsInput(node),
      shadowed: (name) => this.catalog.shadowedNames.has(name)
    })
  }

  /**
   * The nullability of one column of a `WITH` query, evaluated at the entry of the
   * subplan that computes it — where the node that grouped the query, and the plan's
   * own outer joins around it, are the node's own.
   */
  private evaluateCte(
    alias: string,
    column: string,
    crossing: ReadonlySet<string>
  ): ExpressionNullability {
    const cte = this.cteOfAlias.get(alias)
    if (cte === undefined) return 'unknown'
    if (this.recursive(cte)) {
      return 'unknown'
    }
    const columns = this.catalog.cteColumns.get(cte)
    const subplan = this.usableSubplan(cte)
    if (!columns || !subplan || this.cteStack.has(cte)) return 'unknown'
    const position = columns.indexOf(column)
    if (position < 0) return 'unknown'
    // An outer join nulls the `CTE Scan` instance even though the subplan beside the
    // join is never padded, so the scan's own null-extension answers here.
    if (this.nulled.has(alias)) return 'nullable'
    this.cteStack.add(cte)
    const state = this.evaluateEntry(subplan.Output?.[position] ?? '', subplan, crossing)
    this.cteStack.delete(cte)
    return state
  }

  private evaluateCrossed(
    crossable: CrossableSubquery,
    column: string,
    crossing: ReadonlySet<string>,
    branchLocal = false
  ): ExpressionNullability {
    const position = boundaryColumns(crossable).indexOf(column)
    if (position < 0) return 'unknown'
    const branches = boundaryBranches(crossable)
    if (branches) {
      return mergeNullabilities(
        branches.map((branch) =>
          this.evaluateEntry(branch.Output?.[position] ?? '', branch, crossing, branchLocal)
        )
      )
    }
    return this.evaluateEntry(
      crossable.selectList.Output?.[position] ?? '',
      crossable.selectList,
      crossing,
      branchLocal
    )
  }

  /** The reading of a bare reference, turned into the expression rules' answers. */
  private readingNullability(reading: Reading): ExpressionNullability {
    if (reading.nullability !== undefined) return reading.nullability
    if (reading.origins === null) return 'unknown'
    if (reading.origins.length === 0) return 'nullable'
    if (reading.nullValue) return 'nullable'
    let unknown = false
    for (const origin of reading.origins) {
      if (origin.nullExtended) return 'nullable'
      const notNull = this.catalog.columnNotNull(origin.schema, origin.relation, origin.column)
      if (notNull === undefined) {
        unknown = true
        continue
      }
      if (!notNull) return 'nullable'
    }
    return unknown ? 'unknown' : 'never-null'
  }

  /**
   * Every `alias.column` reference whose path from the plan's output to its scan
   * crosses a node a condition on the column cannot be pushed through: a `WindowAgg`, a
   * `Limit`, a `ProjectSet`, a `Sample Scan`, or a grouping the column is not grouped
   * by. The path is followed through the nodes that only carry the value — a join into
   * the input the value comes from, a `Subquery Scan` through the view it is pinned to, a
   * `CTE Scan` into the subplan proved to be its query — so a blocker in another branch
   * of the plan does not count.
   *
   * A `DISTINCT ON` is not read here: the plan prints the `Unique` but not its key, so
   * the view's stored tree is the plan-independent source (`view-tree.ts`, `distinctOn`),
   * and `derive.ts` closes the columns that cross that view.
   */
  conditionBlocked(root: ExplainPlanNode, selectList: ExplainPlanNode): Set<string> {
    const blocked = new Set<string>()
    const mark = (entry: string, branchLocal: boolean, node: ExplainPlanNode): void => {
      const reading = this.read(entry, new Set(), branchLocal, node, this.positionIn(node, entry))
      for (const origin of reading.origins ?? []) {
        for (const alias of origin.alias.split('∨')) {
          blocked.add(qualifiedReference(alias, origin.column))
        }
      }
    }
    const pass = (node: ExplainPlanNode, entries: string[], branchLocal: boolean): void => {
      if (entries.length === 0) return
      const type = node['Node Type']
      if (
        type === 'WindowAgg' ||
        type === 'Limit' ||
        type === 'ProjectSet' ||
        type === 'Sample Scan'
      ) {
        for (const entry of entries) mark(entry, branchLocal, node)
        return
      }
      if (type === 'Unique') {
        // A regular `DISTINCT` de-duplicates all of its output and a condition on a
        // column passes it. A `DISTINCT ON` de-duplicates a leading subset, which the
        // plan does not print; that is read from the view's stored tree and applied in
        // `derive.ts`, where the columns that cross the view are known.
        for (const child of inputChildren(node)) pass(child, entries, branchLocal)
        return
      }
      if (type === 'Aggregate' || type === 'Group') {
        // A column passes a grouping only when the grouping is by it: the group key the
        // plan prints is read for the base columns it stands on, so a grouping over a
        // union or through a view is read in the branches' own vocabulary.
        const grouped = this.groupKeyReferences(node)
        const passing: string[] = []
        for (const entry of entries) {
          const references = this.referenceKeys(entry, branchLocal, node)
          if ([...references].every((reference) => grouped.has(reference))) passing.push(entry)
          else mark(entry, branchLocal, node)
        }
        for (const child of inputChildren(node)) pass(child, passing, branchLocal)
        return
      }
      if (type === SUBQUERY_SCAN) {
        const alias = node.Alias
        const crossable = alias === undefined ? undefined : this.crossable.get(alias)
        const children = inputChildren(node)
        const child = children.length === 1 ? children[0] : undefined
        if (!crossable || !child || alias === undefined) {
          for (const entry of entries) mark(entry, branchLocal, node)
          return
        }
        const positions: number[] = []
        const translated: string[] = []
        for (const entry of entries) {
          const reference = parseReference(entry)
          if (reference?.alias !== alias) continue
          const position = boundaryColumns(crossable).indexOf(reference.column)
          if (position < 0) continue
          positions.push(position)
          translated.push(this.representativeOutput(crossable.selectList)[position] ?? '')
        }
        if (translated.length === 0) return
        // The value readers step over a `Limit` above a select list; here it is on the
        // path and blocks every column of the crossed view.
        let between: ExplainPlanNode | undefined = child
        for (let step = 0; step < 16 && between && between !== crossable.selectList; step++) {
          if (between['Node Type'] === 'Limit') {
            for (const entry of translated) mark(entry, branchLocal, crossable.selectList)
            return
          }
          const inputs = inputChildren(between)
          between = inputs.length === 1 ? inputs[0] : undefined
        }
        const branches = boundaryBranches(crossable)
        if (branches) {
          for (const branch of branches) {
            pass(
              branch,
              positions
                .map((position) => branch.Output?.[position] ?? '')
                .filter((entry) => entry !== ''),
              true
            )
          }
          return
        }
        pass(child, translated, branchLocal)
        return
      }
      if (type === CTE_SCAN) {
        const alias = node.Alias
        const cte = alias === undefined ? undefined : this.cteOfAlias.get(alias)
        const columns = cte === undefined ? undefined : this.catalog.cteColumns.get(cte)
        const subplan = cte === undefined ? null : this.usableSubplan(cte)
        if (alias === undefined || columns === undefined || !subplan) {
          for (const entry of entries) mark(entry, branchLocal, node)
          return
        }
        const translated: string[] = []
        for (const entry of entries) {
          const reference = parseReference(entry)
          if (reference?.alias !== alias) continue
          const position = columns.indexOf(reference.column)
          if (position < 0) continue
          translated.push(subplan.Output?.[position] ?? '')
        }
        if (translated.length > 0) pass(subplan, translated, branchLocal)
        return
      }
      if (SET_OPERATION_NODE_TYPES.has(type)) {
        for (const entry of entries) {
          const column = branchLocal
            ? undefined
            : this.columnAt(entry, node, this.positionIn(node, entry))
          if (column) {
            for (const branch of column.branches) {
              const { node: branchNode, entry: branchValue } = this.branchEntry(
                branch,
                column.position
              )
              pass(branchNode, [branchValue], true)
            }
            continue
          }
          for (const child of inputChildren(node)) {
            if (this.emits(entry, child)) pass(child, [entry], true)
          }
        }
        return
      }
      for (const child of inputChildren(node)) {
        pass(
          child,
          entries.filter((entry) => this.emits(entry, child)),
          branchLocal
        )
      }
    }
    pass(root, this.representativeOutput(selectList), false)
    return blocked
  }

  /** The base references the node's `Group Key` groups by. */
  private groupKeyReferences(node: ExplainPlanNode): Set<string> {
    const grouped = new Set<string>()
    for (const entry of node['Group Key'] ?? []) {
      for (const origin of this.read(
        unwrap(entry),
        new Set(),
        false,
        node,
        this.positionIn(node, unwrap(entry))
      ).origins ?? []) {
        for (const alias of origin.alias.split('∨')) {
          grouped.add(qualifiedReference(alias, origin.column))
        }
      }
    }
    return grouped
  }

  /** The base references one entry stands on, read in its own level's vocabulary. */
  private referenceKeys(entry: string, branchLocal: boolean, node: ExplainPlanNode): Set<string> {
    const references = new Set<string>()
    for (const origin of this.read(
      entry,
      new Set(),
      branchLocal,
      node,
      this.positionIn(node, entry)
    ).origins ?? []) {
      for (const alias of origin.alias.split('∨')) {
        references.add(qualifiedReference(alias, origin.column))
      }
    }
    return references
  }

  /**
   * Whether the value one `Output` entry spells can be NULL because an outer join
   * between `node` and where the value is read nulls the side it comes from.
   *
   * A column reference carries this on its origin (`nullExtended`), but a computed
   * value — a literal, a `CAST`, a `CASE`, a `COALESCE`, a `count` — is printed by the
   * join itself, whose `Output` is its inputs' concatenated, and the node is not under
   * the nulled side. The entry is followed down the plan: at a join that nulls an input,
   * an entry printing from a nulled input's output is nulled there; an entry from a
   * preserved input is chased into that input, and an entry from no input was computed
   * at the join, above the nulling, and is not nulled by it. Where the same entry prints
   * from both a nulled and a preserved input the answer is the nulled one — the reader
   * does not guess which side a value came from.
   */
  entryNullExtended(entry: string, node: ExplainPlanNode): boolean {
    if (this.nulledNodes.has(node)) return true
    const joinType = node['Join Type']
    const nulled =
      joinType === undefined ? null : (JOIN_TYPE_NULLED_SIDES.get(joinType) ?? BOTH_JOIN_SIDES)
    const target = unwrap(entry)
    let nulledHere = false
    for (const child of inputChildren(node)) {
      if (!this.emits(target, child)) continue
      const relationship = child['Parent Relationship'] ?? 'Outer'
      if (nulled !== null && nulled.has(relationship)) {
        nulledHere = true
        continue
      }
      if (this.entryNullExtended(entry, child)) return true
    }
    return nulledHere
  }

  /**
   * Whether `node` or anything under it prints `target` in its select list. A node that
   * projects prints the entry; a tuple-unioning node (`Append`, `Merge Append`) prints
   * none of its own and hands its branches', so its branches are asked. The comparison
   * is on the expression with its outer parentheses stripped, which `EXPLAIN` adds where
   * it resolves an expression through a node (`('x'::text)` at a join over the
   * `'x'::text` the scan under it prints).
   */
  private emits(target: string, node: ExplainPlanNode): boolean {
    const output = node.Output ?? []
    if (output.some((entry) => unwrap(entry) === target)) return true
    if (output.length > 0) return false
    return inputChildren(node).some((child) => this.emits(target, child))
  }
}

/**
 * Whether the entry may compute a lifted aggregate: a `count`, the one aggregate
 * whose value is never NULL of itself, or an opaque fragment that could be one. On
 * a join that nulls an input, an aggregate the nulled input computed is NULL in
 * every padded row, and nothing in the entry says which side it came from.
 */
function computesCount(entry: string): boolean {
  const contains = (node: ReturnType<typeof parseExpression>): boolean => {
    if (!node) return false
    switch (node.kind) {
      case 'opaque':
        return true
      case 'call':
        return node.name === 'count' || node.args.some(contains)
      case 'case':
        return node.arms.some(contains) || (node.otherwise !== null && contains(node.otherwise))
      case 'chain':
        return node.operands.some(contains)
      case 'unary':
        return contains(node.operand)
      case 'cast':
        return contains(node.operand)
      default:
        return false
    }
  }
  return contains(parseExpression(entry))
}

/** A node whose every output row stands for a non-empty group of its input. */
function groupsItsInput(node: ExplainPlanNode): boolean {
  const keys = node['Group Key']
  return node['Grouping Sets'] === undefined && Array.isArray(keys) && keys.length > 0
}

/**
 * The nullability of a value several branches each produce one shape of: NULL in
 * any branch makes the column nullable there, and only a column no branch can
 * NULL is never NULL — the intersection, as the origins of a union are.
 */
function mergeNullabilities(states: readonly ExpressionNullability[]): ExpressionNullability {
  if (states.some((state) => state === 'nullable')) return 'nullable'
  if (states.every((state) => state === 'never-null')) return 'never-null'
  return 'unknown'
}

export interface PlanOrigins {
  /** One entry per requested column, in the requested order. */
  columns: ColumnSources[]
  /** One entry per requested column: why it has no sources, `null` where it has. */
  refusals: (ColumnRefusal | null)[]
  /**
   * One entry per requested column: the plan puts a NULL into this column of its own
   * accord — an outer join nulling the side it is read from, a `UNION` branch
   * spelling a NULL literal, the superaggregate row of a `GROUPING SETS` — so what
   * the base column promises about its own values does not reach the view.
   */
  nullIntroduced: boolean[]
  /**
   * One entry per requested column: the select-list expression itself proves the
   * value never NULL — a literal, `count`, a `COALESCE` over a never-NULL argument
   * — without any base column it may read. A `GROUPING SETS` row can still put a
   * NULL where the expression does not, which `groupingSets` below says apart.
   */
  expressionNotNull: boolean[]
  /**
   * One entry per requested column: the value the select list spells — a base column or a
   * computed one — can be NULL because an outer join nulls the side it comes from. A
   * computed value is read by the same rule as a base one here, so a literal, a `CASE`,
   * a `COALESCE` or a `count` from a nulled side is `true` just as a base column is.
   */
  entryNullExtended: boolean[]
  /** The plan computes `GROUPING SETS` / `ROLLUP` / `CUBE`, whose superaggregate row is all-NULL grouping columns. */
  groupingSets: boolean
  /**
   * Every set of the requested columns the plan proves no two rows share; see
   * `plan-keys.ts`. Whether a column of one can be NULL is `derive.ts`'s question.
   */
  rowIdentities: PlanKey[]
}

/**
 * Reads the sources of each requested column off one plan.
 *
 * `candidates` are the views this relation is built on, by the name a `Subquery Scan`
 * over one of them would carry — the only boundaries this reader may descend through.
 * `catalog` answers which keys each scanned relation has, which every row identity
 * starts from, and which qualifiers a scan applies without printing them.
 *
 * Returns a `PlanRefusal` — no column of this view gets a source — where the plan
 * cannot be read positionally at all.
 */
export function readPlanOrigins(
  root: ExplainPlanNode,
  requestedColumnCount: number,
  candidates: ReadonlyMap<string, ViewShape>,
  catalog: PlanCatalog,
  conditionPaths = false
): PlanOrigins | PlanRefusal {
  // `GROUP BY ROLLUP`, `CUBE` and `GROUPING SETS` emit a superaggregate row in which
  // the grouping columns are NULL and which stands for no base row at all. The values
  // in the ordinary rows are still the base column's, so the origins hold; what does
  // not hold is that every row of the view answers to a row of the base relation —
  // so neither a non-null column nor a row identity survives it.
  const groupingSets = countNodes(root, (node) => node['Grouping Sets'] !== undefined) > 0
  const reader = new OriginReader(root, candidates, catalog)
  const selectListNode = selectListNodeOf(root)

  // A set operation's branches are read position by position, wherever the operation
  // stands: at the select list of the plan, under a node that computes over it, or at
  // the select list of a view the reader descends into. A set operation whose branches
  // print no select list to read position by position is refused whole rather than one
  // branch's spelling trusted for the operation's.
  if (reader.ambiguousUnions) return 'set-operation-not-a-select-list'

  const readings: Reading[] = []
  const nullabilities: ExpressionNullability[] = []
  const nullExtended: boolean[] = []
  if (SET_OPERATION_NODE_TYPES.has(selectListNode['Node Type'])) {
    const branches = reader.branchesOf(selectListNode)
    if (branches === null) return 'set-operation-not-a-select-list'
    // Each branch prints its own select list, in the set operation's column order. A
    // shorter or longer one is not that list, and nothing may be read off it
    // positionally.
    if (branches.some((branch) => branch.output.length !== requestedColumnCount)) {
      return 'output-not-positional'
    }
    for (let index = 0; index < requestedColumnCount; index++) {
      readings.push(
        mergeReadings(
          branches.map((branch) => {
            const { node, entry } = reader.branchEntry(branch, index)
            return reader.read(entry, new Set(), true, node, index)
          })
        )
      )
      nullabilities.push(
        mergeNullabilities(
          branches.map((branch) => {
            const { node, entry } = reader.branchEntry(branch, index)
            return reader.evaluateEntry(entry, node, new Set(), true)
          })
        )
      )
      nullExtended.push(
        branches.some((branch) => {
          const { node, entry } = reader.branchEntry(branch, index)
          return reader.entryNullExtended(entry, node)
        })
      )
    }
  } else {
    const output = selectListNode.Output
    if (!output || output.length !== requestedColumnCount) return 'output-not-positional'
    for (const [index, entry] of output.entries()) {
      readings.push(reader.read(entry, new Set(), false, selectListNode, index))
      nullabilities.push(reader.evaluateEntry(entry, selectListNode))
      nullExtended.push(reader.entryNullExtended(entry, selectListNode))
    }
  }

  const context = {
    inputs: inputChildren,
    reference: parseReference,
    soleAlias: reader.soleAlias,
    passThrough: PASS_THROUGH_NODE_TYPES,
    unioning: TUPLE_UNIONING_NODE_TYPES,
    crossed: reader.crossed,
    nulledSides: (joinType: string) => JOIN_TYPE_NULLED_SIDES.get(joinType) ?? BOTH_JOIN_SIDES,
    uniqueKeysOf: catalog.uniqueKeysOf
  }
  // A value a union assembled is read off several streams, named together as
  // `a∨b`; a qualifier keeps it from NULL only where it does so in every one of them.
  const qualified = readQualifiedNonNull(root, context, catalog)
  // The path a condition would take to the scan is only read for the opt-in index
  // derivation; the other readings of the plan do not ask it.
  const stopped = conditionPaths ? reader.conditionBlocked(root, selectListNode) : new Set<string>()
  for (const reading of readings) {
    for (const origin of reading.origins ?? []) {
      origin.qualifiedNonNull = origin.alias
        .split('∨')
        .every((alias) => qualified.has(qualifiedReference(alias, origin.column)))
      origin.conditionStops = origin.alias
        .split('∨')
        .some((alias) => stopped.has(qualifiedReference(alias, origin.column)))
    }
  }

  return {
    columns: readings.map((reading) =>
      reading.origins && reading.origins.length > 0 ? reading.origins : null
    ),
    refusals: readings.map((reading) =>
      reading.origins === null
        ? (reading.reason ?? 'not-a-column-reference')
        : reading.origins.length === 0
          ? 'no-value-from-any-branch'
          : null
    ),
    nullIntroduced: readings.map(
      (reading) =>
        groupingSets ||
        reading.origins === null ||
        reading.origins.length === 0 ||
        reading.nullValue ||
        reading.origins.some((origin) => origin.nullExtended)
    ),
    expressionNotNull: nullabilities.map((state) => state === 'never-null'),
    entryNullExtended: nullExtended,
    groupingSets,
    rowIdentities: readPlanKeys(root, selectListNode, context)
  }
}
