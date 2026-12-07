// Turns "this view column proxies that base column" into "this view has that
// relation", but only where the catalog already says the base columns carry the key.
//
// The origin side comes from the planner (see `plan-origins.ts`); the key side comes
// from the catalog. Neither is taken on trust from the other: a column that proxies
// `asset.currency_id` yields a relation only because a real foreign key on
// `<base>.currency_id` says where it points, and the relation is declared to point
// exactly there.
//
// Two more things the catalog authorises, beyond an outgoing foreign key:
//
//   * A column that proxies a table's own primary key is a key of that table by
//     identity — every value it can hold is a row of it — so the view relates to it
//     exactly as a foreign key would.
//   * A unique index is as good a key of the base table as the primary key, so a
//     view that carries one carries a row identity. It is only a row identity when
//     the base columns are NOT NULL: a unique index admits nulls, and a null key
//     identifies nothing.
//
// A row identity is the plan's answer (`plan-keys.ts`) met by the catalog's: of the
// sets of columns the plan proves no two rows share, one whose every column is never
// NULL — because `PgFakeConstraintsPlugin` makes every `@primaryKey` column non-null,
// and a key over a column that can be NULL would be a wrong `@notNull` in disguise.
//
// And one thing the plan alone cannot settle: a cast. `(route.currency_id)::text`
// proxies the value only if the cast leaves it alone, which is a question about the
// two types, answered here from `pg_cast` and the domain chain.
//
// Non-nullness is the two sides meeting over one column rather than over a key. A
// view column is NOT NULL when it proxies a base column that is never NULL where it is
// read — `pg_attribute.attnotnull` says so, or a qualifier of the plan rejects a NULL
// in it (`plan-qualifiers.ts`) — and the plan puts no NULL of its own into it. A
// column the select list spells as an expression has no base column to ask, and what
// it has instead is the expression's own shape: a literal, `count`, a `COALESCE` over
// a never-NULL argument prove non-nullness on their own (`plan-expressions.ts`), and
// everything else stays nullable rather than guessed. No expression is computed and
// no function's strictness is trusted; only the shapes whose SQL definition is the
// claim are read. The
// asymmetry is deliberate. A relation claimed wrongly costs an empty related object;
// a `notNull` claimed wrongly puts a NULL in a non-null GraphQL field, and the rules
// of GraphQL then null the whole parent object — so the answer is destroyed rather
// than thinned. Where there is a doubt, the column is nullable.

import { COLUMN_REFUSALS, PLAN_REFUSALS } from './plan-origins.ts'
import type {
  ColumnOrigin,
  ColumnRefusal,
  ColumnSources,
  PlanOrigins,
  PlanRefusal
} from './plan-origins.ts'

/**
 * Why a column that reaches a relation was led to no key of it. Closed like
 * `COLUMN_REFUSALS`, and for the same reason: a column that derives no relation says
 * whether nothing could be proved or nothing was there to prove. Every one carries a lab
 * case.
 */
export const RELATION_REFUSALS = {
  'union-branches-share-no-key':
    'the column is one of several base columns per row — a union’s branches — and no key ' +
    'target is authorised by every one of them, so a relation true of one branch could be ' +
    'false of another',
  'through-a-materialized-view':
    'the value is read from a materialized view, whose stored row outlives the row its ' +
    'source’s key referenced, so no key of the source authorises it and the stored copy ' +
    'carries none of its own',
  'through-an-unfollowed-view':
    'the plan left the column unread and the view’s stored tree traces it to a view whose ' +
    'own tree does not trace that column further — the column there is an expression, or ' +
    'that view’s tree was not read — so no base column, and no key, is reached'
} as const

export type RelationRefusal = keyof typeof RELATION_REFUSALS

export interface CatalogForeignKey {
  constraintName: string
  /** Referencing columns of the base relation, in key order. */
  columns: string[]
  foreignSchema: string
  foreignRelation: string
  /** Referenced columns of the foreign relation, in the same key order. */
  foreignColumns: string[]
}

/**
 * A unique key of a base relation, read from `pg_index` rather than `pg_constraint`:
 * a foreign key may reference any unique index, a `UNIQUE` constraint's `conkey`
 * carries its `INCLUDE` columns as if they were key columns, and a unique index
 * without a constraint is a key all the same.
 */
export interface CatalogUniqueKey {
  /** The index's name. */
  name: string
  isPrimary: boolean
  columns: string[]
}

export interface CatalogColumn {
  typeId: number
  typeMod: number
  notNull: boolean
}

export interface CatalogRelation {
  schema: string
  relation: string
  /** `pg_class.relkind`: `r` table, `p` partitioned table, `v` view, `m` materialized view, `f` foreign table. */
  relkind: string
  foreignKeys: CatalogForeignKey[]
  uniqueKeys: CatalogUniqueKey[]
  /** Partial indexes, with their predicates as `pg_get_expr` prints them. */
  partialIndexes: { name: string; predicate: string }[]
  /**
   * Every index of the relation, for the columns a condition can be pushed to. The key
   * columns are the plain column keys of the first `indnkeyatts` positions — an
   * expression key is not a column and an `INCLUDE` column is not a key. `usable` is
   * `indisvalid AND indisready AND indpred IS NULL`.
   */
  indexes: {
    name: string
    keyColumns: string[]
    usable: boolean
    /** Whether the index carries a partial-index predicate (`indpred`). */
    partial: boolean
  }[]
  columns: Map<string, CatalogColumn>
}

/** What `pg_cast` and the domain chain say about leaving a value alone. */
export interface TypeCoercions {
  /** Domain type oid → the type it is a domain over. */
  domainBase: ReadonlyMap<number, number>
  /** `${source}>${target}` for every `pg_cast` row with `castmethod = 'b'`. */
  binary: ReadonlySet<string>
}

/** One column of the relation whose relations are being derived. */
export interface ViewColumn {
  name: string
  typeId: number
  typeMod: number
}

export interface DerivedForeignKey {
  kind: 'foreignKey'
  /**
   * Columns of the referencing relation carrying the key, in the constraint's own key
   * order: a view's columns, or a table's own where a table's foreign key is led to a
   * projection.
   */
  viewColumns: string[]
  foreignSchema: string
  foreignRelation: string
  foreignColumns: string[]
  /** The catalog objects that authorise this relation, one per branch read. */
  via: { schema: string; relation: string; constraintName: string }[]
  /** The `@foreignKey` smart tag this relation is equivalent to. */
  tag: string
}

export interface DerivedKey {
  viewColumns: string[]
  /**
   * The base relation's unique key this is, where it is one relation's key carried
   * to the view unchanged; `null` for a key the plan makes of its own — a grouping, a
   * de-duplication, a discriminated union, two relations together — which names no
   * one row of any table.
   */
  via: { schema: string; relation: string; constraintName: string } | null
  /**
   * The smart tag this key is equivalent to: `@primaryKey` for the key
   * `PgFakeConstraintsPlugin` makes every column of non-null, `@unique` for a key
   * whose columns may be NULL.
   */
  tag: string
}

export interface DerivedPrimaryKey extends DerivedKey {
  kind: 'primaryKey'
}

/**
 * A key of the view whose columns are allowed to be NULL. `PgFakeConstraintsPlugin`
 * does not make a `@unique` column non-null, and PostgreSQL's own uniqueness lets a
 * NULL sit beside anything — a `UNIQUE` index admits any number of NULLs — so the
 * plan's proof that no two rows share the tuple is what is declared, and nothing about
 * the columns' nullness.
 */
export interface DerivedUniqueKey extends DerivedKey {
  kind: 'unique'
}

/**
 * How a view is on the surface the service's role sees (README, "Which views are read"):
 * - `selectable` — a plain view some column of which the role may read;
 * - `returned` — a plain view the role may not read, whose row type a function of the
 *   surface the role may execute returns;
 * - `stored` — a materialized view.
 */
export type ViewReach = 'selectable' | 'returned' | 'stored'

export interface ViewDerivation {
  schema: string
  view: string
  reach: ViewReach
  /** Column names in attribute order, as handed to `EXPLAIN`. */
  columns: string[]
  /** `null` when the plan could not be read positionally at all. */
  origins: ColumnSources[] | null
  /** Why the plan as a whole was not read, `null` where it was. */
  planRefusal: PlanRefusal | null
  /** Per column, why it has no sources; `null` where it has them. */
  columnRefusals: (ColumnRefusal | null)[]
  /**
   * Per column, why no relation was derived where a key could have hung on the column:
   * the branches of a union share no key, or the value comes through a relation whose
   * keys say nothing of it. `null` where a relation was derived, where the column's
   * base column simply carries no key, and where neither the plan nor the stored tree
   * traces the column to any relation, which its `columnRefusals` entry names.
   */
  relationRefusals: (RelationRefusal | null)[]
  /** View columns that proxy a NOT NULL base column with no NULL introduced on the way. */
  notNullColumns: string[]
  /**
   * Per column, whether a condition on it can be served by an index of the base column
   * it proxies: that base column is a key column of a usable, non-partial index, and the
   * plan's path from the view column to the scan has no node a condition cannot be
   * pushed through. `null` where the answer was not derived — the `indexes` option is
   * off, the view is a materialized view (whose own indexes `PgIndexBehaviorsPlugin`
   * reads), or the view's stored tree was not read. A column that fails names the
   * condition that stopped it, or the step-1 refusal that left it without a base column.
   */
  indexBacked: { column: string; indexed: boolean; reason: string | null }[] | null
  foreignKeys: DerivedForeignKey[]
  primaryKey: DerivedPrimaryKey | null
  /**
   * A proven set of the view's columns no two rows share, where no such set is also
   * never-NULL — a `@unique` tag rather than a `@primaryKey`. `null` where a
   * `primaryKey` already carries a key, where no key can be NULL, or where uniqueness
   * derivation is turned off.
   */
  unique: DerivedUniqueKey | null
  /**
   * Relations to a projection of this surface the catalog authorises and this reader
   * declined to lead, with the reason. Filled by `deriveProjectionRelations`.
   */
  declinedViewTargets: DeclinedViewTarget[]
  /** Why something a reader might expect was not derived. */
  notes: string[]
}

/**
 * A table of the surface, read for the one thing a table can be missing: a relation
 * from its own foreign key to the projection that is a row of the key it references.
 * The foreign key itself is a `pg_constraint` row, and `PgRelationsPlugin` publishes it
 * without any help; only the relation to a projection has to be derived.
 */
export interface TableDerivation {
  schema: string
  table: string
  /**
   * Relations to a projection led from the table's own foreign keys. Never the foreign
   * keys themselves, which reach the schema as the constraints they are.
   */
  foreignKeys: DerivedForeignKey[]
  /** As on a view: relations the catalog authorises and this reader declined to lead. */
  declinedViewTargets: DeclinedViewTarget[]
  notes: string[]
}

const BARE_IDENTIFIER = /^[a-z_][a-z0-9_$]*$/

function quoteIdentifier(name: string): string {
  return BARE_IDENTIFIER.test(name) ? name : `"${name.replaceAll('"', '""')}"`
}

/** The type a domain is ultimately a domain over, or the type itself. */
function baseTypeOf(typeId: number, coercions: TypeCoercions): number {
  let current = typeId
  for (let step = 0; step < 16; step++) {
    const next = coercions.domainBase.get(current)
    if (next === undefined) return current
    current = next
  }
  return current
}

/**
 * Whether the cast from the base column to the view column leaves the value alone.
 *
 * `castmethod = 'b'` is PostgreSQL's own word for it: the two types share a
 * representation and the datum is passed through untouched — `varchar` to `text`, a
 * domain to the type it is over. A cast through a function (`castmethod = 'f'` or
 * `'i'`) builds a new value: `bigint` to `numeric` is a different datum for the same
 * number, and a relation over it would join nothing.
 *
 * A type modifier on the target is a second coercion after the first, and it is the
 * one that truncates: `text` to `varchar(4)` is binary-coercible and still changes
 * `'usdt'` into something else for a longer value. It is accepted only where the
 * target imposes no modifier, or exactly the one the source already carries.
 */
export function valuePreservingCast(
  source: { typeId: number; typeMod: number },
  target: { typeId: number; typeMod: number },
  coercions: TypeCoercions
): boolean {
  const from = baseTypeOf(source.typeId, coercions)
  const to = baseTypeOf(target.typeId, coercions)
  if (from !== to && !coercions.binary.has(`${from}>${to}`)) return false
  return target.typeMod === -1 || target.typeMod === source.typeMod
}

// The built-in casts that answer a value for every non-NULL input although
// `pg_cast` sends them through a function rather than passing the datum on: the
// widening integer conversions and the integer-to-numeric ones. Each converts an
// exact integer to a wider exact representation — `int4` to `int8`, `int4` to
// `numeric` — which PostgreSQL defines to answer the widened value and which
// raises on nothing. They are named by base type oid, the one thing `pg_cast`
// states that the plan does not print: `int2` 21, `int8` 20, `int4` 23,
// `numeric` 1700. Every other function or I/O cast may answer NULL for a
// non-NULL input — `jsonb` to `integer`, a user `CREATE CAST` — and is left
// nullable.
const NON_NULL_FUNCTION_CASTS = new Set([
  '21>23',
  '21>20',
  '23>20',
  '21>1700',
  '23>1700',
  '20>1700'
])

/**
 * Whether a cast cannot turn a non-NULL value into NULL — the weaker question
 * than `valuePreservingCast`, which also asks whether the datum is handed on
 * untouched. A binary-coercible cast passes the datum through, and a type
 * modifier on the target then only narrows it (`text` to `varchar(4)` truncates
 * and never NULLs), so the modifier is no part of this question. The `int`-family
 * widening casts that `pg_cast` implements with a function answer a value too;
 * everything else may answer NULL.
 */
export function castPreservesNonNull(
  source: { typeId: number; typeMod: number },
  target: { typeId: number; typeMod: number },
  coercions: TypeCoercions
): boolean {
  const from = baseTypeOf(source.typeId, coercions)
  const to = baseTypeOf(target.typeId, coercions)
  if (from === to) return true
  if (coercions.binary.has(`${from}>${to}`)) return true
  return NON_NULL_FUNCTION_CASTS.has(`${from}>${to}`)
}

/**
 * Whether a base column is a key column of a usable, non-partial index of its relation,
 * and which condition stopped it when it is not — `no-index-on-base-column`, or
 * `only-partial-index` where the only key that covers it is partial. An expression-only
 * index names no column and answers `no-index-on-base-column`.
 */
function indexBackingOf(
  relation: CatalogRelation | undefined,
  column: string
): { indexed: true; reason: null } | { indexed: false; reason: string } {
  if (relation) {
    let partial = false
    for (const index of relation.indexes) {
      if (!index.keyColumns.includes(column)) continue
      if (index.usable) return { indexed: true, reason: null }
      if (index.partial) partial = true
    }
    if (partial) return { indexed: false, reason: 'only-partial-index' }
  }
  return { indexed: false, reason: 'no-index-on-base-column' }
}

/**
 * Whether a relation whose referencing side is a view is index-backed, by the test
 * `PgIndexBehaviorsPlugin` applies to a table's real foreign key: every referencing view
 * column proxies a column of one base relation, and one usable, non-partial index of that
 * relation has all of those columns among its plain key columns. Anything else is false,
 * the closed default.
 */
export function relationIndexBacked(
  derivation: ViewDerivation,
  referencingColumns: readonly string[],
  catalog: ReadonlyMap<string, CatalogRelation>
): boolean {
  if (derivation.indexBacked === null || referencingColumns.length === 0) return false
  let base: CatalogRelation | undefined
  const columns: string[] = []
  for (const name of referencingColumns) {
    const position = derivation.columns.indexOf(name)
    if (position < 0) return false
    const sources = derivation.origins?.[position]
    if (!sources || sources.length !== 1) return false
    const origin = sources[0]
    if (!origin) return false
    const relation = catalog.get(`${origin.schema}.${origin.relation}`)
    if (!relation) return false
    if (base === undefined) base = relation
    else if (base.schema !== relation.schema || base.relation !== relation.relation) return false
    columns.push(origin.column)
  }
  return (
    base !== undefined &&
    base.indexes.some(
      (index) => index.usable && columns.every((column) => index.keyColumns.includes(column))
    )
  )
}

/** A relation a single base column authorises on its own: a one-column key. */
interface SingleColumnTarget {
  foreignSchema: string
  foreignRelation: string
  foreignColumns: string[]
  via: { schema: string; relation: string; constraintName: string }
}

function targetKey(target: SingleColumnTarget): string {
  return `${target.foreignSchema}.${target.foreignRelation}(${target.foreignColumns.join(',')})`
}

function singleColumnTargets(
  origin: ColumnOrigin,
  catalog: ReadonlyMap<string, CatalogRelation>
): SingleColumnTarget[] {
  const base = catalog.get(`${origin.schema}.${origin.relation}`)
  if (!base) return []
  const targets: SingleColumnTarget[] = []
  for (const foreignKey of base.foreignKeys) {
    if (foreignKey.columns.length !== 1 || foreignKey.columns[0] !== origin.column) continue
    targets.push({
      foreignSchema: foreignKey.foreignSchema,
      foreignRelation: foreignKey.foreignRelation,
      foreignColumns: foreignKey.foreignColumns,
      via: {
        schema: origin.schema,
        relation: origin.relation,
        constraintName: foreignKey.constraintName
      }
    })
  }
  const primaryKey = base.uniqueKeys.find((key) => key.isPrimary)
  if (primaryKey?.columns.length === 1 && primaryKey.columns[0] === origin.column) {
    targets.push({
      foreignSchema: origin.schema,
      foreignRelation: origin.relation,
      foreignColumns: [origin.column],
      via: { schema: origin.schema, relation: origin.relation, constraintName: primaryKey.name }
    })
  }
  return targets
}

/**
 * The single view column that proxies `alias.column`, or `null` when no column
 * does, or more than one does. More than one is refused rather than resolved: a
 * key spread over two spellings of the same base column has no one right answer,
 * and picking the first would be a guess.
 */
function soleProxyOf(
  origins: ColumnSources[],
  columns: string[],
  alias: string,
  column: string
): string | null {
  let found: string | null = null
  for (let i = 0; i < origins.length; i++) {
    const sources = origins[i]
    if (sources?.length !== 1) continue
    const origin = sources[0]
    if (!origin || origin.alias !== alias || origin.column !== column) continue
    if (found !== null) return null
    found = columns[i] ?? null
  }
  return found
}

/**
 * The view columns carrying `keyColumns` of one scan instance, in key order, or
 * `null` if any of them is not proxied exactly once. The alias is part of the
 * match: a view that joins one table to itself proxies `t.a` from one row and
 * `t.b` from another, and a composite key assembled across the two would be a
 * key of no row that exists.
 */
function keyColumnsOf(
  origins: ColumnSources[],
  columns: string[],
  alias: string,
  keyColumns: string[]
): string[] | null {
  const carried: string[] = []
  for (const keyColumn of keyColumns) {
    const viewColumn = soleProxyOf(origins, columns, alias, keyColumn)
    if (viewColumn === null) return null
    carried.push(viewColumn)
  }
  return carried
}

function foreignKeyTag(
  viewColumns: string[],
  foreignSchema: string,
  foreignRelation: string,
  foreignColumns: string[]
): string {
  const local = viewColumns.map(quoteIdentifier).join(',')
  const foreign = foreignColumns.map(quoteIdentifier).join(',')
  const target = `${quoteIdentifier(foreignSchema)}.${quoteIdentifier(foreignRelation)}`
  return `(${local}) references ${target} (${foreign})`
}

/**
 * Where a view's stored tree traces one of its columns (`resorigtbl`, `resorigcol`),
 * followed through every plain view on the way by that view's own stored tree: the
 * relation the trace ends at, and whether it crossed a plain view. A column of a set
 * operation is traced once per branch, each to a `TreeColumn` of its own. It ends
 * at a table, at a materialized view (never crossed: its stored row is not its source's
 * row), or at a plain view whose own tree does not trace the column further.
 */
export interface TreeColumn {
  schema: string
  relation: string
  column: string
  /** `pg_class.relkind` of the relation the trace ends at. */
  relkind: string
  /** Whether the trace crossed at least one plain view on the way. */
  throughView: boolean
}

/**
 * Every relation the catalog authorises for one view, given how the planner
 * resolved that view's columns.
 */
export function deriveViewConstraints(
  schema: string,
  view: string,
  reach: ViewReach,
  viewColumns: ViewColumn[],
  plan: PlanOrigins | PlanRefusal,
  catalog: ReadonlyMap<string, CatalogRelation>,
  coercions: TypeCoercions,
  deriveUnique = true,
  treeColumns: ReadonlyMap<number, readonly TreeColumn[]> = new Map(),
  optionallyFlattenedColumns: ReadonlySet<number> = new Set(),
  neverNullShapeColumns: ReadonlySet<number> = new Set(),
  treeRead = true,
  deriveIndexes = false,
  distinctOnViews: ReadonlySet<string> = new Set(),
  fencedColumns: ReadonlySet<number> = new Set()
): ViewDerivation {
  const notes: string[] = []
  const columns = viewColumns.map((column) => column.name)
  if (typeof plan === 'string') {
    return {
      schema,
      view,
      reach,
      columns,
      origins: null,
      planRefusal: plan,
      columnRefusals: columns.map(() => null),
      relationRefusals: columns.map(() => null),
      notNullColumns: [],
      indexBacked:
        deriveIndexes && reach !== 'stored'
          ? columns.map((column) => ({ column, indexed: false, reason: plan }))
          : null,
      foreignKeys: [],
      primaryKey: null,
      unique: null,
      declinedViewTargets: [],
      notes: [`plan not read — ${plan}: ${PLAN_REFUSALS[plan]}`]
    }
  }

  const columnRefusals: (ColumnRefusal | null)[] = [...plan.refusals]

  // A cast is a proxy only where it leaves the value alone, and the value may have
  // been cast at every view it passed through: a barrier view that narrows a column
  // and a view over it that casts the narrowed value back to the base type would
  // otherwise read as the base column itself. So the whole chain of types the value
  // took — the base column, each crossed view's own column, the view column being
  // derived — is walked step by step, and every step must hand the datum on untouched.
  //
  // Whether a cast may answer NULL is a weaker question than whether it changes the
  // value, and the two are answered apart: a cast that truncates but cannot NULL
  // (a binary coercion under a type modifier) refuses the proxy above, yet the column
  // is still never NULL wherever its base column is. So each column carries both
  // readings, and the non-nullness pass reads the second.
  const valuePreserved: boolean[] = []
  const nonNullPreserved: boolean[] = []
  const origins: ColumnSources[] = plan.columns.map((sources, index) => {
    const viewColumn = viewColumns[index]
    if (!sources || !viewColumn) {
      valuePreserved[index] = true
      nonNullPreserved[index] = true
      return null
    }
    let value = true
    let notNull = true
    for (const origin of sources) {
      if (!origin.coerced && origin.via.length === 0) continue
      const chain: ({ typeId: number; typeMod: number } | undefined)[] = [
        catalog.get(`${origin.schema}.${origin.relation}`)?.columns.get(origin.column),
        ...origin.via.map((step) =>
          catalog.get(`${step.schema}.${step.relation}`)?.columns.get(step.column)
        ),
        viewColumn
      ]
      for (let at = 0; at < chain.length - 1; at++) {
        const step = chain[at]
        const next = chain[at + 1]
        if (!step || !next) {
          value = false
          notNull = false
          continue
        }
        if (!valuePreservingCast(step, next, coercions)) value = false
        if (!castPreservesNonNull(step, next, coercions)) notNull = false
      }
    }
    valuePreserved[index] = value
    nonNullPreserved[index] = notNull
    if (!value) {
      columnRefusals[index] = 'cast-not-value-preserving'
      return null
    }
    return sources
  })

  // A column whose value stands on a query a plan may print two ways is refused its plan
  // reading — no non-nullness and no key — whatever this plan happens to print for it. A
  // `WITH` query this view inlines that groups, aggregates, de-duplicates, limits or
  // windows, and a `FROM (SELECT …)` subquery that does, are pulled up into the query above
  // only where the planner chooses to merge that work, and where it does not the columns
  // are printed behind a subquery this reader does not pin: the same view of the same query,
  // read differently by two plans, so an answer taken from either alone would move with the
  // planner's choice. Its relation is not refused with it: that comes from the view's stored
  // tree (`resorigtbl`), which no plan writes, so the foreign keys the tree carries stand
  // below as they do for any column the plan left without a source — a set operation's
  // column included, traced in every branch. Nothing the plan proved
  // is compared with the tree here, and nothing needs to be: the refusal is the tree's own —
  // a shape of the view's defining query, not a reading of it — so the tree it falls back on
  // is the one side of the comparison that was never in doubt.
  for (const index of optionallyFlattenedColumns) {
    if (index < 0 || index >= columns.length) continue
    // A column the plan refused already keeps the plan's own reason: it is the sharper
    // one, and the column is refused either way.
    if (columnRefusals[index] !== null) continue
    origins[index] = null
    columnRefusals[index] = 'through-an-optionally-flattened-query'
  }

  // The plan and the view's stored rewrite tree each say where a column came from. Where
  // both name a base column and they are not the same, the column is refused rather than
  // either trusted — the tree is read only where the plan named nothing (below), so the
  // two are never mixed. Where the view's own tree names a view rather than a base table —
  // the column came through one — the trace is left out of the comparison, whether or not
  // it was followed on through that view's tree: the comparison is of this view's tree
  // against the plan, and a view boundary is the step the plan crosses on its own.
  // A column the plan and the tree name differently is refused whole below — no
  // non-nullness, no key and no relation — so the tree, which may be the side in the
  // wrong, is not read for it in any of those passes.
  const disagreed = new Set<number>()
  for (let index = 0; index < columns.length; index++) {
    const sources = origins[index]
    const traced = treeColumns.get(index)
    const tree = traced?.length === 1 ? traced[0] : undefined
    if (!tree || sources === null || sources.length !== 1) continue
    if (tree.throughView) continue
    if (tree.relkind !== 'r' && tree.relkind !== 'p' && tree.relkind !== 'f') continue
    const origin = sources[0]
    if (!origin) continue
    if (
      origin.schema !== tree.schema ||
      origin.relation !== tree.relation ||
      origin.column !== tree.column
    ) {
      origins[index] = null
      columnRefusals[index] = 'plan-and-tree-disagree'
      disagreed.add(index)
    }
  }

  // A base column is never NULL in the rows a value is read from when the catalog says
  // so, or when a qualifier of the plan rejects a NULL in it there.
  const neverNullOrigin = (origin: ColumnOrigin): boolean =>
    origin.qualifiedNonNull ||
    catalog.get(`${origin.schema}.${origin.relation}`)?.columns.get(origin.column)?.notNull === true

  // Non-nullness, column by column: the base column is NOT NULL where it is read and
  // every cast over it may only answer that value or NULL it cannot; or the entry is
  // no reference at all and the expression it spells proves the value never NULL. A
  // materialized view is read by the same rule: its stored copy of an entry that was
  // never NULL holds no NULL either, which is the same reading its key is taken by
  // (below), so the two answers about one column cannot disagree. A `GROUPING SETS`
  // superaggregate row is all-NULL grouping columns; the expression rules already read
  // every column reference under one as nullable, so a shape they still answer
  // never-NULL for — a literal, a `count` — holds in every row, superaggregate rows
  // included, and is kept.
  //
  // The origin path reads the raw sources, not the origins a value-preserving cast
  // leaves: a cast that refuses the proxy (a truncation) is still read for
  // non-nullness, and one that may answer NULL (`jsonb` to `integer`) refuses the
  // column here as it refused it above. The expression path is never reached over a
  // column the plan does resolve to base columns, so nothing it says can repair a
  // cast that may NULL.
  const notNullColumns: string[] = []
  for (let index = 0; index < columns.length; index++) {
    const viewColumn = columns[index]
    if (viewColumn === undefined) continue
    // The view's own select-list entry is never NULL by its SQL shape — an `EXISTS`, a
    // `NOT EXISTS`, a `COALESCE` with a non-NULL constant — read from the stored tree. It
    // stands in the top query, over every join of the view, so neither the plan's shape
    // nor a query below it the planner may or may not flatten bears on it.
    if (neverNullShapeColumns.has(index)) {
      notNullColumns.push(viewColumn)
      continue
    }
    if (disagreed.has(index)) continue
    if (optionallyFlattenedColumns.has(index)) continue
    const sources = plan.columns[index]
    if (sources && sources.length > 0) {
      if (plan.nullIntroduced[index] !== false) continue
      if (nonNullPreserved[index] !== true) continue
      if (sources.every((origin) => neverNullOrigin(origin))) notNullColumns.push(viewColumn)
      continue
    }
    // A computed column is read by the same rule a base one is: an outer join nulling
    // the side the value comes from puts a NULL in every padded row, whatever the
    // expression promises about the rows it computed over.
    if (plan.entryNullExtended[index] !== false) continue
    if (plan.expressionNotNull[index] === true) notNullColumns.push(viewColumn)
  }

  // Scan instances the columns actually came from, in first-appearance order. Only
  // a column with one source belongs to an instance; a column assembled out of a
  // union's branches belongs to none of them.
  const aliases: { alias: string; schema: string; relation: string }[] = []
  for (const sources of origins) {
    if (sources?.length !== 1) continue
    const origin = sources[0]
    if (!origin) continue
    if (aliases.some((seen) => seen.alias === origin.alias)) continue
    aliases.push({ alias: origin.alias, schema: origin.schema, relation: origin.relation })
  }

  const relationRefusals: (RelationRefusal | null)[] = columns.map(() => null)
  // A materialized view holds no foreign key and no primary key, so nothing below is
  // derived from a column read off one; the refusal says that this is why.
  const throughMaterializedView = (sources: readonly ColumnOrigin[]): boolean =>
    sources.some((origin) => catalog.get(`${origin.schema}.${origin.relation}`)?.relkind === 'm')

  const foreignKeys: DerivedForeignKey[] = []
  const emitted = new Set<string>()
  const emit = (
    viewColumns_: string[],
    target: Omit<SingleColumnTarget, 'via'>,
    via: DerivedForeignKey['via']
  ): void => {
    const tag = foreignKeyTag(
      viewColumns_,
      target.foreignSchema,
      target.foreignRelation,
      target.foreignColumns
    )
    if (emitted.has(tag)) return
    emitted.add(tag)
    foreignKeys.push({
      kind: 'foreignKey',
      viewColumns: viewColumns_,
      foreignSchema: target.foreignSchema,
      foreignRelation: target.foreignRelation,
      foreignColumns: target.foreignColumns,
      via,
      tag
    })
  }

  for (const instance of aliases) {
    const base = catalog.get(`${instance.schema}.${instance.relation}`)
    if (!base) continue
    for (const foreignKey of base.foreignKeys) {
      const carried = keyColumnsOf(origins, columns, instance.alias, foreignKey.columns)
      if (!carried) continue
      emit(
        carried,
        {
          foreignSchema: foreignKey.foreignSchema,
          foreignRelation: foreignKey.foreignRelation,
          foreignColumns: foreignKey.foreignColumns
        },
        [
          {
            schema: instance.schema,
            relation: instance.relation,
            constraintName: foreignKey.constraintName
          }
        ]
      )
    }
    // Identity: carrying a table's primary key is carrying a key of that table.
    const primaryKey = base.uniqueKeys.find((key) => key.isPrimary)
    if (primaryKey) {
      const carried = keyColumnsOf(origins, columns, instance.alias, primaryKey.columns)
      if (carried) {
        emit(
          carried,
          {
            foreignSchema: instance.schema,
            foreignRelation: instance.relation,
            foreignColumns: primaryKey.columns
          },
          [
            {
              schema: instance.schema,
              relation: instance.relation,
              constraintName: primaryKey.name
            }
          ]
        )
      }
    }
  }

  // A column a union assembles out of several base columns. Its value is one of
  // them per row, so only a relation every one of them authorises is true of the
  // column — the intersection, never the union, of what the branches allow. The same
  // rule leads a relation from the stored tree (below), where a column has one origin
  // per branch, or one.
  const leadThroughEveryBranch = (
    index: number,
    viewColumn: string,
    sources: readonly ColumnOrigin[]
  ): void => {
    let shared = new Map<string, SingleColumnTarget[]>()
    for (const [branch, origin] of sources.entries()) {
      const targets = new Map<string, SingleColumnTarget>()
      for (const target of singleColumnTargets(origin, catalog)) {
        targets.set(targetKey(target), target)
      }
      const kept = new Map<string, SingleColumnTarget[]>()
      for (const [key, target] of targets) {
        const carried = branch === 0 ? [] : shared.get(key)
        if (carried === undefined) continue
        kept.set(key, [...carried, target])
      }
      shared = kept
      if (shared.size === 0) break
    }
    if (shared.size === 0) {
      // A refusal only where some branch carries a key: a union of columns none of which
      // carries one had nothing to prove.
      if (throughMaterializedView(sources)) {
        relationRefusals[index] = 'through-a-materialized-view'
      } else if (sources.some((origin) => singleColumnTargets(origin, catalog).length > 0)) {
        relationRefusals[index] = 'union-branches-share-no-key'
      }
      return
    }
    for (const candidates of shared.values()) {
      const first = candidates[0]
      if (!first) continue
      emit(
        [viewColumn],
        {
          foreignSchema: first.foreignSchema,
          foreignRelation: first.foreignRelation,
          foreignColumns: first.foreignColumns
        },
        candidates.map((candidate) => candidate.via)
      )
    }
  }
  for (let index = 0; index < origins.length; index++) {
    const sources = origins[index]
    const viewColumn = columns[index]
    if (!sources || sources.length < 2 || viewColumn === undefined) continue
    leadThroughEveryBranch(index, viewColumn, sources)
  }

  // Where the plan could not read a column at all, the view's own stored tree still
  // traces it to the base column it was written as — through subqueries, joins, groupings
  // and `WITH` queries alike, and through every plain view on the way by that view's own
  // tree (`TreeColumn`) — and a bare reference to a base column carries its foreign keys.
  // Only the columns the plan left without a source are read this way, and only where the
  // trace lands on a table: the tree says nothing of non-nullness, and a column whose value
  // the plan did read is judged by the plan. A trace that ends at a materialized view or at
  // a view it could not follow has no key hanging on it, and says which. A column the plan
  // and the tree disagreed on is left out: it was refused whole above, and the tree is the
  // side that may be wrong. A column refused for a query a plan may spell either way is
  // read here: that refusal is of the plan's reading, and the tree's relation is no plan's
  // answer.
  //
  // A set operation's column is traced once per branch — the entry at its position in every
  // branch — and led by the union rule above: only to a target every branch authorises.
  //
  // What the trace cannot pass, it does not: the parser records an origin only for a bare
  // column reference, so an expression, an aggregate and an outer join's merged `USING`
  // column (a `COALESCE` of both sides) each end it with no origin at all — in any branch,
  // which leaves the whole column without one — and a materialized view is never crossed.
  // An outer join's nulled side is passed — the value is the base column's or NULL, which a
  // relation's own nullability carries.
  for (let index = 0; index < columns.length; index++) {
    const viewColumn = columns[index]
    if (viewColumn === undefined || origins[index] !== null) continue
    if (disagreed.has(index)) continue
    const traced = treeColumns.get(index)
    if (!traced || traced.length === 0) continue
    if (traced.some((tree) => tree.relkind === 'm')) {
      relationRefusals[index] = 'through-a-materialized-view'
      continue
    }
    if (traced.some((tree) => tree.relkind === 'v')) {
      relationRefusals[index] = 'through-an-unfollowed-view'
      continue
    }
    leadThroughEveryBranch(
      index,
      viewColumn,
      traced.map((tree) => ({
        schema: tree.schema,
        relation: tree.relation,
        alias: `tree:${tree.schema}.${tree.relation}`,
        column: tree.column,
        coerced: false,
        via: [],
        nullExtended: false,
        qualifiedNonNull: false,
        conditionStops: false
      }))
    )
  }

  // A column the plan read off a materialized view's stored copy: the copy carries no key,
  // and its source's keys say nothing of a row that may have outlived what they referenced.
  for (let index = 0; index < columns.length; index++) {
    const sources = origins[index]
    if (!sources || relationRefusals[index] !== null) continue
    if (throughMaterializedView(sources)) relationRefusals[index] = 'through-a-materialized-view'
  }

  foreignKeys.sort((left, right) => left.tag.localeCompare(right.tag))

  // A row identity is a set of columns the plan proves unique whose every column is
  // never NULL: it proxies a NOT NULL base column and the plan puts no NULL of its own
  // into it, or it is a union's discriminator, which every branch fills with a
  // non-NULL literal. This is the rule of non-nullness without its exception for a
  // materialized view, whose stored copy of a NOT NULL column holds no NULL either.
  const neverNull = origins.map(
    (sources, index) =>
      sources !== null &&
      sources.length > 0 &&
      plan.nullIntroduced[index] === false &&
      sources.every((origin) => neverNullOrigin(origin))
  )
  // A key column the plan can null from an outer join is no row identity, its
  // discriminator no discriminator: a NULL cannot tell a row it pads. That guard holds
  // for a `@unique` as much as for a `@primaryKey` — a sequence of NULLs is as
  // indistinguishable as a sequence of values — so both tags are taken from the same
  // keys, and the never-NULL question is the only one that separates them. A key holding
  // a column whose plan reading was refused is no row identity either: whether the column
  // is never NULL is exactly what this plan cannot say, so neither tag may stand on it.
  const rowIdentities = plan.rowIdentities.filter((key) =>
    key.columns.every(
      (index) => plan.entryNullExtended[index] !== true && !optionallyFlattenedColumns.has(index)
    )
  )
  const candidates = rowIdentities.filter((key) =>
    key.columns.every((index) => key.discriminators.includes(index) || neverNull[index])
  )
  // A key that is one base relation's own comes first — it is the one a relation to a
  // projection can point at — the primary key before a unique index, then by relation
  // and index name, which is the order a view with one relation always had. The rest
  // follow by size, then by name.
  const tagOf = (key: (typeof candidates)[number]): string =>
    key.columns.map((index) => quoteIdentifier(columns[index] ?? '')).join(',')
  const rank = (key: (typeof candidates)[number]): string =>
    key.carried
      ? `0${key.carried.isPrimary ? 0 : 1}${key.carried.schema}.${key.carried.relation} ${key.carried.name}`
      : `1${String(key.columns.length).padStart(4, '0')}${tagOf(key)}`
  const [chosen] = [...candidates].sort((left, right) => {
    const [a, b] = [rank(left), rank(right)]
    return a < b ? -1 : a > b ? 1 : 0
  })
  let primaryKey: DerivedPrimaryKey | null = null
  let unique: DerivedUniqueKey | null = null
  if (chosen) {
    primaryKey = {
      kind: 'primaryKey',
      viewColumns: chosen.columns.map((index) => columns[index] ?? ''),
      via: chosen.carried
        ? {
            schema: chosen.carried.schema,
            relation: chosen.carried.relation,
            constraintName: chosen.carried.name
          }
        : null,
      tag: tagOf(chosen)
    }
  } else if (plan.rowIdentities.length > 0) {
    // A set the plan proves unique whose every column is never NULL is the
    // `@primaryKey` chosen above. What is left is a key a NULL can sit in beside
    // another — a unique index over a nullable column, a group key or a
    // de-duplication over one. PostgreSQL's uniqueness admits that: no two rows share
    // the tuple, and a NULL is distinct from every other value, so the key is sound
    // and `PgFakeConstraintsPlugin` declares it without making its columns non-null.
    // It is taken from `rowIdentities` and not from every key the plan proves: a key
    // an outer join nulls is no row identity for a `@unique` either.
    if (deriveUnique) {
      const [best] = [...rowIdentities].sort((left, right) => {
        const [a, b] = [rank(left), rank(right)]
        return a < b ? -1 : a > b ? 1 : 0
      })
      if (best) {
        unique = {
          kind: 'unique',
          viewColumns: best.columns.map((index) => columns[index] ?? ''),
          via: best.carried
            ? {
                schema: best.carried.schema,
                relation: best.carried.relation,
                constraintName: best.carried.name
              }
            : null,
          tag: tagOf(best)
        }
      }
    }
    // Nothing stood: either `@unique` is turned off or every key the plan proves is
    // one an outer join can null, and the columns it may null are named here.
    if (!unique) {
      const nullable = [
        ...new Set(
          plan.rowIdentities.flatMap((key) =>
            key.columns.filter((index) => !key.discriminators.includes(index) && !neverNull[index])
          )
        )
      ]
        .sort((left, right) => left - right)
        .map((index) => columns[index] ?? '')
      notes.push(
        `no key: every set of columns the plan proves unique has one not known never to be NULL (${nullable.join(', ')})`
      )
    }
  } else {
    notes.push('no key: the plan proves no set of the view’s columns unique')
  }

  for (const [index, refusal] of columnRefusals.entries()) {
    const viewColumn = columns[index]
    if (!refusal || viewColumn === undefined) continue
    notes.push(`${viewColumn}: ${refusal} — ${COLUMN_REFUSALS[refusal]}`)
  }
  for (const [index, refusal] of relationRefusals.entries()) {
    const viewColumn = columns[index]
    if (!refusal || viewColumn === undefined) continue
    notes.push(`${viewColumn}: no relation: ${refusal} — ${RELATION_REFUSALS[refusal]}`)
  }

  // Whether a condition on a column can be served by an index of the base column it
  // proxies: the base column is a key column of a usable, non-partial index, and no node
  // a condition cannot be pushed through stands on the path from the view's output to
  // the scan. A column with no base column carries the step-1 refusal that left it so.
  // A view whose stored tree was not read has no answer that holds across plans (see
  // below), so no index answer is derived for it either.
  let indexBacked: ViewDerivation['indexBacked'] = null
  if (deriveIndexes && treeRead && reach !== 'stored') {
    // A `DISTINCT ON` de-duplicates a leading subset of its output; the plan does not
    // print the key, but the view's stored tree does, and so does the tree of any view
    // the value crosses on its way to the scan. The column is closed for every column
    // that passes through one.
    const viewDistinctOn = distinctOnViews.has(`${schema}.${view}`)
    indexBacked = columns.map((column, index) => {
      const refusal = columnRefusals[index]
      const sources = origins[index]
      if (refusal !== null || !sources) {
        return { column, indexed: false, reason: refusal ?? 'not-a-column-reference' }
      }
      const crossingDistinctOn =
        viewDistinctOn ||
        sources.some((origin) =>
          origin.via.some((step) => distinctOnViews.has(`${step.schema}.${step.relation}`))
        )
      for (const origin of sources) {
        const backing = indexBackingOf(
          catalog.get(`${origin.schema}.${origin.relation}`),
          origin.column
        )
        if (!backing.indexed) return { column, indexed: false, reason: backing.reason }
        // A row-preserving fence takes no condition from above (`subquery_is_pushdown_safe`
        // refuses a query with an `OFFSET`), and the plan need not print it: where the scan
        // over it is trivial, `setrefs.c` removes it. The tree names the columns it stands
        // under (`view-tree.ts`, `fencedColumns`).
        if (origin.conditionStops || crossingDistinctOn || fencedColumns.has(index)) {
          return { column, indexed: false, reason: 'condition-stops-above-the-scan' }
        }
      }
      return { column, indexed: true, reason: null }
    })
  }

  // A view whose stored tree was not read is left with nothing derived — no non-nullness,
  // no key and no relation — however readable its plan is. Which levels a plan may print
  // two ways is a fact of the tree, and has no floor without it: the columns that must be
  // refused cannot be named, and an answer taken from this plan alone would move with the
  // planner's choice, which is the one thing this reader must not publish. The plan's own
  // refusals stay as diagnostics; the tags do not. A caller that knows the reason says it
  // in the notes (`collect.ts`), where the reason is known.
  if (!treeRead) {
    notNullColumns.length = 0
    foreignKeys.length = 0
    primaryKey = null
    unique = null
    indexBacked = null
  }

  return {
    schema,
    view,
    reach,
    columns,
    origins,
    planRefusal: null,
    columnRefusals,
    relationRefusals,
    notNullColumns,
    indexBacked,
    foreignKeys,
    primaryKey,
    unique,
    declinedViewTargets: [],
    notes
  }
}

// ── A relation from one view to another ───────────────────────────────────────
//
// Everything above leads a view's relations to tables. A surface made of projections
// needs them led to projections too: where the table a relation points at is gone
// from the surface and a view of it is published instead, the only way from one
// projection to the next is a relation between the two.
//
// The catalog authorises such a relation out of the same two facts the derivation
// already stands on, and nothing else:
//
//   * the referencing half is a relation already derived above — a real
//     `convalidated` foreign key on the base column a view column proxies, or the
//     identity of a base table's own key that a view column carries — or a real
//     `convalidated` foreign key of a table of this surface, on the table's own
//     columns, where nothing has to be proxied at all;
//   * the referenced half is a view whose **row identity** is that very key,
//     carried: every row of the base relation appears in the view at most once and
//     is never null-extended, so a unique key of the base relation is unique in the
//     view as well (`plan-keys.ts`).
//
// Proxying the key is not by itself the referenced half. A view that joins its base
// to another relation one-to-many proxies the key and repeats it, and a relation
// pointing at a repeated key is a relation to several rows. It is the row identity,
// not the proxy, that makes the key a key of the view — which is also what
// `PgFakeConstraintsPlugin` demands of the referenced side, and refuses the
// `@foreignKey` tag without.
//
// Both halves are read out of `pg_constraint` and `pg_index`, and the row identity
// under the referenced key is the same derivation this reader publishes as the
// referenced view's own `@primaryKey` — so a key asserted by hand over the referenced
// view is not a key this pass may point at. Which key actually reaches the schema is
// a question about the referenced view's tags rather than about the catalog, and
// `declaredRowIdentity` below is how the caller answers it.
//
// The relation is nullable, and cannot be anything else. A view carries qualifiers of
// its own, so the row the key names may not be in it, and the traversal comes back
// empty — exactly as it does for a table under a row-level security policy that hides
// the row. PostGraphile lives with that everywhere else, and nothing here may derive a
// relation's own non-nullness, for a view or for a table.
//
// The candidates are the views of **this surface** and no others, and that is a
// policy rather than a thing the tooling forces. `PgFakeConstraintsPlugin` resolves
// the referenced name against the whole database — the introspection query reads
// every namespace and `getClassByName` searches the whole list — so a name outside
// the published schemas resolves perfectly well. It just leads nowhere: `PgTablesPlugin`
// builds a resource only for the schemas the service names, and `PgRelationsPlugin`
// drops a constraint whose foreign class has none, so the relation would reach no
// field. The policy is the reason to begin with: what is published together is what
// is meant to be traversed together, and a projection of another surface is not a
// place this one can go.

/**
 * Why a relation the catalog authorises was not led to a projection. Closed like
 * `PLAN_REFUSALS` and `COLUMN_REFUSALS`, and for the same reason: a relation that
 * could have been led somewhere and was not has to say so, or "no projection carries
 * this key" and "several do" become one silence.
 */
export const TARGET_REFUSALS = {
  'more-than-one-projection-carries-the-key':
    'the key this relation points at is the row identity of more than one view of ' +
    'this surface, and nothing in the catalog says which of them was meant'
} as const

export type TargetRefusal = keyof typeof TARGET_REFUSALS

/** A relation to a projection this reader declined to lead, and why. */
export interface DeclinedViewTarget {
  /** The view columns that would have carried it. */
  viewColumns: string[]
  /** `schema.relation(columns)` — the base key the projections are keyed by. */
  key: string
  refusal: TargetRefusal
  /** `schema.name` of every projection keyed by it. */
  candidates: string[]
}

/** A view whose row identity is one named key of one base relation. */
interface KeyedProjection {
  schema: string
  view: string
  /** The unique key of the base relation this view is one row of. */
  key: { schema: string; relation: string; constraintName: string }
  /** Base column name → the view column proxying it. */
  columns: ReadonlyMap<string, string>
  reach: ViewReach
}

/**
 * Whether a projection of this reach is led to only where no projection of another reach
 * carries the same key. A view the role may not read and receives only from a function
 * adds the relations the role reaches through that function; where a view the role reads
 * is already a row of the key, counting the returned one beside it would refuse the key
 * and take from the surface a relation it publishes, while the forward field to the
 * returned view is one `PgRBACPlugin` withholds anyway.
 */
function ledToOnlyWhereSole(reach: ViewReach): boolean {
  switch (reach) {
    case 'selectable':
    case 'stored':
      return false
    case 'returned':
      return true
  }
}

/**
 * The key a relation points at, as a name independent of the order the two catalog
 * objects spell it in: a foreign key's `confkey` and the unique index it references
 * are the same set of columns, and PostgreSQL matches them as a set.
 */
function keyName(schema: string, relation: string, columns: readonly string[]): string {
  return `${schema}.${relation}(${[...columns].sort().join(',')})`
}

/**
 * Whether a view reaches the published schema as an enumeration rather than as an
 * object — the `@enum` smart tag. Such a view is no place to lead a relation to.
 */
export type PublishedAsEnumeration = (schema: string, view: string) => boolean

/**
 * The `@primaryKey` a human wrote on a view, or `null` where none is written. Like
 * `@enum`, this lives in the surface's smart tags rather than in the catalog, so the
 * caller answers it and this reader is handed the answer.
 *
 * It is asked because a hand-written `@primaryKey` is the one that reaches the
 * schema: the plugin declares what it derives only where the view states nothing, so
 * a view whose author named another key of the same table is published under that
 * key and not under the derived one. Both keys can be right at once — a projection of
 * `t(id, code)` keyed by `code` by hand and by `id` by derivation — and a relation
 * led to the derived one would then reference a key the view does not publish.
 * `PgFakeConstraintsPlugin` checks exactly that: it requires a `p` or `u` constraint
 * on the referenced class whose attributes are the referenced ones, and throws
 * `referenced non-unique combination of attributes` when there is none, which fails
 * the whole build rather than thinning one field.
 */
export type DeclaredRowIdentity = (schema: string, view: string) => string | null

/**
 * The columns a `@primaryKey` tag names, read the way `PgFakeConstraintsPlugin`
 * reads it: the spec is everything before the first `|`, a quoted identifier is
 * taken literally and an unquoted one is lower-cased, as PostgreSQL does. Compared
 * as a set, because that plugin matches the referenced attributes as a set too.
 */
function rowIdentityColumns(tag: string): string {
  const [spec = ''] = tag.split('|')
  return spec
    .split(',')
    .map((part) => {
      const trimmed = part.trim()
      return trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length > 1
        ? trimmed.slice(1, -1)
        : trimmed.toLowerCase()
    })
    .sort()
    .join(',')
}

/**
 * Every view of this surface that is a row of one base relation, indexed by the key
 * it is a row of. A view with no derived row identity is in no entry: without it the
 * key it proxies is not a key of the view.
 *
 * A view whose author wrote a `@primaryKey` of their own naming other columns is in
 * no entry either. The derived key is not declared where a hand-written one stands,
 * so it is not the key the view is published under, and a relation may only point at
 * the key that reaches the schema.
 *
 * A view published as an enumeration is in no entry either. `PgEnumTablesPlugin`
 * "converts columns that reference `@enum` tables into enums": a relation to such a
 * view is not a traversal at all — there is no object to arrive at — it retypes the
 * referencing column of the published schema. The relation is not derived rather
 * than derived and hidden, because a constraint pointing at an enum table retypes
 * the column whoever wrote it.
 */
function projectionsByKey(
  derivations: readonly ViewDerivation[],
  catalog: ReadonlyMap<string, CatalogRelation>,
  publishedAsEnumeration: PublishedAsEnumeration,
  declaredRowIdentity: DeclaredRowIdentity
): Map<string, KeyedProjection[]> {
  const index = new Map<string, KeyedProjection[]>()
  for (const derivation of derivations) {
    const identity = derivation.primaryKey
    // Only a key that is one base relation's own is a row of that relation; a key the
    // plan makes of its own names no row anything can point at.
    if (!identity?.via) continue
    if (publishedAsEnumeration(derivation.schema, derivation.view)) continue
    const declared = declaredRowIdentity(derivation.schema, derivation.view)
    if (declared !== null && rowIdentityColumns(declared) !== rowIdentityColumns(identity.tag)) {
      continue
    }
    const via = identity.via
    const base = catalog.get(`${via.schema}.${via.relation}`)
    const key = base?.uniqueKeys.find((candidate) => candidate.name === via.constraintName)
    if (!key || key.columns.length !== identity.viewColumns.length) continue
    const columns = new Map<string, string>()
    key.columns.forEach((column, position) => {
      const viewColumn = identity.viewColumns[position]
      if (viewColumn !== undefined) columns.set(column, viewColumn)
    })
    const name = keyName(via.schema, via.relation, key.columns)
    const carried = index.get(name)
    const projection: KeyedProjection = {
      schema: derivation.schema,
      view: derivation.view,
      key: {
        schema: via.schema,
        relation: via.relation,
        constraintName: via.constraintName
      },
      columns,
      reach: derivation.reach
    }
    if (carried) carried.push(projection)
    else index.set(name, [projection])
  }
  for (const [name, projections] of index) {
    const first = projections.filter((projection) => !ledToOnlyWhereSole(projection.reach))
    const counted = first.length > 0 ? first : projections
    counted.sort((left, right) =>
      `${left.schema}.${left.view}`.localeCompare(`${right.schema}.${right.view}`)
    )
    index.set(name, counted)
  }
  return index
}

/**
 * Leads every relation already derived for these views to the projection of this
 * surface that is keyed by the same base key, where exactly one view is.
 *
 * Exactly one, counted over every view of the surface, the asking view included. The
 * discipline is the one already taken for descending through a `Subquery Scan`: one
 * candidate is an answer, several are a guess, and a guess would publish a relation
 * to a projection nobody chose. A view the role receives only from a function counts
 * only where no view of another reach carries the key (`ledToOnlyWhereSole`).
 *
 * The one relation dropped rather than led is the row's identity with **its own
 * row**: the candidate is the asking view and every column of the reference names
 * the column it is led from, so the relation says a row is itself, which the view's
 * `@primaryKey` already says and a relation would only repeat. It is dropped rather
 * than refused, that being the ordinary shape of a surface with one projection per
 * table rather than a case anybody has to be told about.
 *
 * A relation that points at the asking view over *other* columns is a different
 * statement and is led like any other. `(parent_id) references v_node (id)` is the
 * hierarchy a self-referencing table has, and it reaches another row — the parent —
 * about which `@primaryKey` says nothing at all. The two are told apart column by
 * column, not by the name of the view, because a composite key spelled in the other
 * order — `(a,b) references v (b,a)` — reaches another row as well.
 *
 * The relation to the base table is left exactly as it was. Two relations then stand
 * on a column whose table and whose projection are both published, and they are two
 * different traversals — a table row and a projection row are different objects, with
 * different fields and different qualifiers over them — so choosing between them
 * would be choosing which object a caller reaches, which is the surface author's
 * choice and not a derivation's. Suppressing one would also make the answer
 * non-local: publishing a projection would silently delete a relation the schema
 * already had, and a derivation that removes what it did not add is not one anybody
 * can read back.
 *
 * The pass answers the same thing however often it is run over the same derivations:
 * a relation it already led is one of the declared tags it reads, and a target it
 * already declined is not declined a second time. One call per surface is the only
 * call there is, and a reader who writes a second one gets the same answer rather
 * than a doubled one.
 *
 * `tables` are the tables of the same surface, and each of their own foreign keys is
 * led the same way, by the same count over the same projections. The foreign key
 * stays the relation to the table it is; the relation to the projection stands
 * beside it, for the reason given above for a view.
 */
export function deriveProjectionRelations(
  derivations: ViewDerivation[],
  catalog: ReadonlyMap<string, CatalogRelation>,
  publishedAsEnumeration: PublishedAsEnumeration = () => false,
  declaredRowIdentity: DeclaredRowIdentity = () => null,
  tables: TableDerivation[] = []
): void {
  const index = projectionsByKey(derivations, catalog, publishedAsEnumeration, declaredRowIdentity)
  for (const derivation of derivations) {
    leadToProjections(
      { schema: derivation.schema, name: derivation.view },
      [...derivation.foreignKeys],
      index,
      derivation
    )
  }
  // A table's own foreign keys are the referencing half as they stand: a
  // `convalidated` `pg_constraint` row on the table's own columns, which is the very
  // fact a view's relation is derived down to. Its identity with its own key is not
  // one — that is the table's row, which the table already is — and the asking
  // relation is never among the candidates, a table and a view sharing no name in
  // one schema, so no relation of a table is dropped as its own row.
  for (const table of tables) {
    const base = catalog.get(`${table.schema}.${table.table}`)
    if (!base) continue
    const references: DerivedForeignKey[] = base.foreignKeys.map((foreignKey) => ({
      kind: 'foreignKey',
      viewColumns: foreignKey.columns,
      foreignSchema: foreignKey.foreignSchema,
      foreignRelation: foreignKey.foreignRelation,
      foreignColumns: foreignKey.foreignColumns,
      via: [
        { schema: table.schema, relation: table.table, constraintName: foreignKey.constraintName }
      ],
      tag: foreignKeyTag(
        foreignKey.columns,
        foreignKey.foreignSchema,
        foreignKey.foreignRelation,
        foreignKey.foreignColumns
      )
    }))
    leadToProjections({ schema: table.schema, name: table.table }, references, index, table)
  }
}

/**
 * Leads each of `references` — relations of the asking relation to a base key — to
 * the one projection keyed by that key, and records on `into` what was led and what
 * was declined. What `into` already carries is read back first, so a second run adds
 * nothing.
 */
function leadToProjections(
  asking: { schema: string; name: string },
  references: readonly DerivedForeignKey[],
  index: ReadonlyMap<string, KeyedProjection[]>,
  into: Pick<ViewDerivation, 'foreignKeys' | 'declinedViewTargets' | 'notes'>
): void {
  const declared = new Set(into.foreignKeys.map((foreignKey) => foreignKey.tag))
  const alreadyDeclined = new Set(
    into.declinedViewTargets.map((target) => `${target.viewColumns.join(',')} → ${target.key}`)
  )
  const declinedHere: DeclinedViewTarget[] = []
  const led: DerivedForeignKey[] = []
  for (const foreignKey of references) {
    const name = keyName(
      foreignKey.foreignSchema,
      foreignKey.foreignRelation,
      foreignKey.foreignColumns
    )
    const candidates = index.get(name) ?? []
    if (candidates.length === 0) continue
    if (candidates.length > 1) {
      if (alreadyDeclined.has(`${foreignKey.viewColumns.join(',')} → ${name}`)) continue
      declinedHere.push({
        viewColumns: foreignKey.viewColumns,
        key: name,
        refusal: 'more-than-one-projection-carries-the-key',
        candidates: candidates.map((candidate) => `${candidate.schema}.${candidate.view}`)
      })
      continue
    }
    const [projection] = candidates
    if (!projection) continue
    const foreignColumns = foreignKey.foreignColumns.map((column) => projection.columns.get(column))
    if (foreignColumns.some((column) => column === undefined)) continue
    const carried = foreignColumns as string[]
    // The row's identity with its own row: the asking view, reached over the very
    // columns the relation is led from. Anything else on the asking view — a
    // parent, a predecessor, a key spelled in another order — reaches another row.
    if (
      projection.schema === asking.schema &&
      projection.view === asking.name &&
      carried.every((column, position) => column === foreignKey.viewColumns[position])
    ) {
      continue
    }
    const tag = foreignKeyTag(foreignKey.viewColumns, projection.schema, projection.view, carried)
    if (declared.has(tag)) continue
    declared.add(tag)
    led.push({
      kind: 'foreignKey',
      viewColumns: foreignKey.viewColumns,
      foreignSchema: projection.schema,
      foreignRelation: projection.view,
      foreignColumns: carried,
      // Both halves, named: the constraint that authorises the reference and the
      // unique key of the same base relation the projection is a row of.
      via: [...foreignKey.via, projection.key],
      tag
    })
  }
  into.foreignKeys.push(...led)
  into.foreignKeys.sort((left, right) => left.tag.localeCompare(right.tag))
  into.declinedViewTargets.push(...declinedHere)
  for (const declined of declinedHere) {
    into.notes.push(
      `(${declined.viewColumns.join(',')}) → ${declined.key}: ` +
        `${declined.refusal} — ${TARGET_REFUSALS[declined.refusal]}; ` +
        `${declined.candidates.join(', ')}`
    )
  }
}
