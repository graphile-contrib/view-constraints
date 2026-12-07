// Asks one database what its views' columns are made of.
//
// Four catalog reads and one `EXPLAIN` per view. Nothing is executed: `EXPLAIN`
// without `ANALYZE` builds a plan and throws it away, and `COSTS OFF` keeps the
// answer free of the estimates that would make it depend on table statistics.

import { deriveProjectionRelations, deriveViewConstraints } from './derive.ts'
import type {
  CatalogForeignKey,
  CatalogRelation,
  DeclaredRowIdentity,
  PublishedAsEnumeration,
  TableDerivation,
  TreeColumn,
  TypeCoercions,
  ViewColumn,
  ViewDerivation,
  ViewReach
} from './derive.ts'
import { readPlanOrigins } from './plan-origins.ts'
import type { ExplainPlanNode, ViewShape } from './plan-origins.ts'
import type { FencedSubqueryColumns, NamesSpelledOnce, PlanCatalog } from './plan-origins.ts'
import { readPlanNames, readViewTree } from './view-tree.ts'
import type { FencedSubquery, PlanNames, TreeOrigin } from './view-tree.ts'

/** The one thing this module needs of a connection: run SQL, get rows. */
export type RunQuery = <Row>(text: string, values?: unknown[]) => Promise<readonly Row[]>

/** One view of the schemas asked about, with the columns `EXPLAIN` is asked for. */
export interface ViewRow {
  schema: string
  view: string
  reach: ViewReach
  definition: string | null
  columns: { name: string; type_id: number; type_mod: number }[]
}

interface ForeignKeyRow {
  schema: string
  relation: string
  constraint_name: string
  columns: string[]
  foreign_schema: string
  foreign_relation: string
  foreign_columns: string[]
}

interface UniqueKeyRow {
  schema: string
  relation: string
  index_name: string
  is_primary: boolean
  columns: string[]
}

interface ColumnRow {
  schema: string
  relation: string
  relkind: string
  column_name: string
  type_id: number
  type_mod: number
  not_null: boolean
}

// A plain view (`relkind = 'v'`) is planned through its own name: the rewriter puts
// the defining query in place of the reference and the plan carries the base
// relations. A materialized view (`relkind = 'm'`) is a physical relation — its plan
// is a scan of the stored copy and says nothing about where the copy came from — so
// its defining query is planned instead, and the plan of that query is the plan of
// its select list, in its own column order.
//
// Columns are not filtered by privilege, only plain views are: a partial select list
// is not the view's select list, and asking for one costs the answer anyway —
// PostgreSQL stops flattening the view into the outer query and prints `Subquery Scan
// on <view>`, whose `Output` names the view's own columns and no base relation at
// all. So the whole list is asked for.
//
// A plain view is this surface's business when the role may read some column of it, or
// when a function of the service's schemas that the role may execute returns the view's
// row type (alone or as a set): the row type is then published as that function's result,
// and its key and relations are the surface's whether or not the role may select from
// the view. Such a returned view is planned on the privileged connection, as a materialized
// view's defining query is, since `EXPLAIN` checks the same privilege a `SELECT` does: the
// privileged role needs `SELECT` on the returned view itself (its owner has it), not only
// on its sources. A view reached neither way is skipped as none of this surface's business.
// Which way a view is reached is its `reach` (`ViewReach`).
//
// A materialized view is never skipped that way, because the two privileges point in
// opposite directions: the role that may read the stored copy is usually exactly the
// one that may not read what it was copied from, and it is the defining query that
// carries the answer. `pg_get_viewdef` is a catalog function and hands the text over
// without asking for any privilege on the sources, so the text is read here on the
// surface's own connection; only the `EXPLAIN` of it needs a role that may read them.
// These two `EXPLAIN`s are the only statements this reader takes a second connection for.
const VIEW_QUERY = `
  SELECT namespace.nspname AS schema,
         class.relname     AS view,
         CASE WHEN class.relkind = 'm' THEN 'stored'
              WHEN access.selectable THEN 'selectable'
              ELSE 'returned' END AS reach,
         CASE WHEN class.relkind = 'm' THEN pg_get_viewdef(class.oid, true) END AS definition,
         (SELECT json_agg(json_build_object(
                            'name', attribute.attname::text,
                            'type_id', attribute.atttypid::int,
                            'type_mod', attribute.atttypmod)
                          ORDER BY attribute.attnum)
          FROM pg_attribute attribute
          WHERE attribute.attrelid = class.oid
            AND attribute.attnum > 0
            AND NOT attribute.attisdropped) AS columns
  FROM pg_class class
           JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
           CROSS JOIN LATERAL (
             SELECT EXISTS (SELECT 1
                            FROM pg_attribute attribute
                            WHERE attribute.attrelid = class.oid
                              AND attribute.attnum > 0
                              AND NOT attribute.attisdropped
                              AND has_column_privilege(class.oid, attribute.attnum, 'SELECT'))
                      AS selectable
           ) access
  WHERE class.relkind IN ('v', 'm')
    AND namespace.nspname = ANY ($1)
    AND (class.relkind = 'm'
         OR access.selectable
         OR EXISTS (SELECT 1
                    FROM pg_proc procedure
                             JOIN pg_namespace procedure_namespace
                                  ON procedure_namespace.oid = procedure.pronamespace
                    WHERE procedure.prorettype = class.reltype
                      AND procedure.prokind = 'f'
                      AND procedure_namespace.nspname = ANY ($1)
                      AND has_function_privilege(procedure.oid, 'EXECUTE')))
  ORDER BY 1, 2`

// The tables of the schemas asked about, whose own foreign keys may be led to a
// projection. Nothing is planned for a table — its foreign keys are `pg_constraint`
// rows on its own columns — so the only question is whether it is this surface's
// business at all, answered by `SELECT` alone: some column of it this role may read. A
// table a function returns is not read for that (README, "Which views are read").
const TABLE_QUERY = `
  SELECT namespace.nspname AS schema,
         class.relname     AS table
  FROM pg_class class
           JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
  WHERE class.relkind IN ('r', 'p')
    AND namespace.nspname = ANY ($1)
    AND EXISTS (SELECT 1
                FROM pg_attribute attribute
                WHERE attribute.attrelid = class.oid
                  AND attribute.attnum > 0
                  AND NOT attribute.attisdropped
                  AND has_column_privilege(class.oid, attribute.attnum, 'SELECT'))
  ORDER BY 1, 2`

// `convalidated` is required: a NOT VALID constraint promises nothing about the rows
// already in the table, so it cannot authorise a relation over them.
const FOREIGN_KEY_QUERY = `
  SELECT namespace.nspname         AS schema,
         class.relname             AS relation,
         constraint_.conname       AS constraint_name,
         (SELECT array_agg(attribute.attname::text ORDER BY key.ord)
          FROM unnest(constraint_.conkey) WITH ORDINALITY AS key(attnum, ord)
                   JOIN pg_attribute attribute
                        ON attribute.attrelid = constraint_.conrelid
                            AND attribute.attnum = key.attnum) AS columns,
         foreign_namespace.nspname AS foreign_schema,
         foreign_class.relname     AS foreign_relation,
         (SELECT array_agg(attribute.attname::text ORDER BY key.ord)
          FROM unnest(constraint_.confkey) WITH ORDINALITY AS key(attnum, ord)
                   JOIN pg_attribute attribute
                        ON attribute.attrelid = constraint_.confrelid
                            AND attribute.attnum = key.attnum) AS foreign_columns
  FROM pg_constraint constraint_
           JOIN pg_class class ON class.oid = constraint_.conrelid
           JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
           JOIN pg_class foreign_class ON foreign_class.oid = constraint_.confrelid
           JOIN pg_namespace foreign_namespace
                ON foreign_namespace.oid = foreign_class.relnamespace
  WHERE constraint_.contype = 'f'
    AND constraint_.convalidated`

// Unique keys come from `pg_index`, not from `pg_constraint`: a `UNIQUE` constraint
// carries its `INCLUDE` columns inside `conkey` as if they were part of the key, a
// foreign key may reference a unique index that has no constraint at all, and only
// `indnkeyatts` says where the key actually ends. A partial or expression index is
// not a key of the relation and is left out, and so is a deferrable one: until the
// transaction commits, its duplicates are visible (`indimmediate`), which is why
// PostgreSQL's own proofs of uniqueness leave it out too.
const UNIQUE_KEY_QUERY = `
  SELECT namespace.nspname AS schema,
         class.relname     AS relation,
         index_class.relname AS index_name,
         index.indisprimary  AS is_primary,
         (SELECT array_agg(attribute.attname::text ORDER BY key.ord)
          FROM unnest(index.indkey[0:index.indnkeyatts - 1]) WITH ORDINALITY AS key(attnum, ord)
                   JOIN pg_attribute attribute
                        ON attribute.attrelid = index.indrelid
                            AND attribute.attnum = key.attnum) AS columns
  FROM pg_index index
           JOIN pg_class class ON class.oid = index.indrelid
           JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
           JOIN pg_class index_class ON index_class.oid = index.indexrelid
  WHERE index.indisunique
    AND index.indisvalid
    AND index.indislive
    AND index.indimmediate
    AND index.indpred IS NULL
    AND index.indexprs IS NULL
    AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')`

// Every index of a relation, for the columns a condition can be pushed to. Only the
// plain column keys among the first `indnkeyatts` positions count — an expression key is
// not a column and an `INCLUDE` column is not a key — and an index serves a condition
// only where it is valid, ready and not partial (`indpred` null).
const INDEX_QUERY = `
  SELECT namespace.nspname      AS schema,
         class.relname          AS relation,
         index_class.relname    AS index_name,
         (index.indisvalid AND index.indisready AND index.indpred IS NULL) AS usable,
         (index.indpred IS NOT NULL) AS partial,
         (SELECT array_agg(attribute.attname::text ORDER BY key.ord)
          FROM unnest(index.indkey[0:index.indnkeyatts - 1]) WITH ORDINALITY AS key(attnum, ord)
                   JOIN pg_attribute attribute
                        ON attribute.attrelid = index.indrelid
                            AND attribute.attnum = key.attnum) AS key_columns
  FROM pg_index index
           JOIN pg_class class ON class.oid = index.indrelid
           JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
           JOIN pg_class index_class ON index_class.oid = index.indexrelid
  WHERE namespace.nspname NOT IN ('pg_catalog', 'information_schema')`

// The predicates of partial indexes. A scan through one drops from its `Filter`
// whatever the predicate implies, so the predicate is the qualifier the plan did not
// print (`plan-qualifiers.ts`). Printed by `pg_get_expr` against the indexed relation,
// which names its columns unqualified.
const PARTIAL_INDEX_QUERY = `
  SELECT namespace.nspname AS schema,
         class.relname     AS relation,
         index_class.relname AS index_name,
         pg_get_expr(index.indpred, index.indrelid) AS predicate
  FROM pg_index index
           JOIN pg_class class ON class.oid = index.indrelid
           JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
           JOIN pg_class index_class ON index_class.oid = index.indexrelid
  WHERE index.indpred IS NOT NULL
    AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')`

// An equality rejects a NULL only through a strict operator. Every `=` PostgreSQL
// ships is one; a single non-strict `=` anywhere is enough to stop reading equality as
// a qualifier at all, since the plan prints the operator's name and not its oid.
const STRICT_EQUALITY_QUERY = `
  SELECT NOT EXISTS (SELECT
                     FROM pg_operator operator
                              JOIN pg_proc procedure ON procedure.oid = operator.oprcode
                     WHERE operator.oprname = '='
                       AND NOT procedure.proisstrict) AS strict`

// The built-in spellings the non-nullness rules of `plan-expressions.ts` lean on —
// `count`, `min`, `max`, `sum`, `avg` as functions, `+ - * / % || = <> < <= > >=` as
// operators, and `smallint`/`integer`/`bigint`/`numeric`/`text`/`character` as the
// type families a cast is read by. Keywords (`COALESCE`, `CASE`, `AND`, …) cannot be
// shadowed: the grammar reserves them.
const RULE_SPELLINGS = [
  'count',
  'min',
  'max',
  'sum',
  'avg',
  '+',
  '-',
  '*',
  '/',
  '%',
  '||',
  '=',
  '<>',
  '<',
  '<=',
  '>',
  '>=',
  'smallint',
  'integer',
  'bigint',
  'numeric',
  'text',
  'character',
  'character varying'
]

// The user-defined (non-built-in) functions, operators and types the database holds
// under a spelling the rules lean on, read from the whole catalog. A built-in object
// is pinned — it sits below the first normal object id — so every row here is an
// object a user created: one that can take a built-in's spelling and be printed by it
// in a plan. A plan prints a name, not an oid, so a user `count`, or a user type
// spelled `integer`, printed where the built-in's name would be looks exactly like the
// built-in, and the rule it does not obey has to stand down. The stand-down is taken
// over the whole database and not over one view's dependencies: a user object a view
// reaches only through an inlined function's body leaves no dependency edge on the
// view, so a per-view set would miss it and trust the built-in's name for someone
// else's object.
const SHADOWED_NAMES_QUERY = `
  SELECT proname AS name FROM pg_proc WHERE oid >= 16384 AND proname = ANY ($1)
  UNION
  SELECT oprname FROM pg_operator WHERE oid >= 16384 AND oprname = ANY ($1)
  UNION
  SELECT typname FROM pg_type WHERE oid >= 16384 AND typname = ANY ($1)`

// The stored analysed body of each view (`pg_node_tree`), read for the facts the plan
// cannot state: the column names of every `WITH` query, and the base relation and
// column each of the view's own columns came from. Read field by field
// (`view-tree.ts`), not parsed as SQL; a view whose tree cannot be read leaves the
// plan's own refusals in place.
const VIEW_ACTION_QUERY = `
  SELECT namespace.nspname    AS schema,
         class.relname        AS view,
         rule.ev_action::text AS action
  FROM pg_rewrite rule
           JOIN pg_class class ON class.oid = rule.ev_class
           JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
  WHERE class.relkind IN ('v', 'm')
    -- The view's own query: a writable view's \`DO INSTEAD\` rules are rows of
    -- pg_rewrite too, and their trees are other queries.
    AND rule.rulename = '_RETURN'
    AND namespace.nspname = ANY ($1)`

// Column types, for the one question the plan cannot answer: whether a cast over a
// column reference leaves the value alone.
const COLUMN_QUERY = `
  SELECT namespace.nspname     AS schema,
         class.relname         AS relation,
         class.relkind::text   AS relkind,
         attribute.attname::text AS column_name,
         attribute.atttypid::int AS type_id,
         attribute.atttypmod   AS type_mod,
         attribute.attnotnull  AS not_null
  FROM pg_attribute attribute
           JOIN pg_class class ON class.oid = attribute.attrelid
           JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
  WHERE attribute.attnum > 0
    AND NOT attribute.attisdropped
    AND class.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')`

// `castmethod = 'b'` is PostgreSQL's own statement that the two types share a
// representation, so the cast hands the datum on untouched. A domain is binary
// coercible to the type it is over without any `pg_cast` row saying so, which is
// what the second query is for.
// The views every view is built on, and the column order that is each one's select
// list.
//
// PostgreSQL leaves a `Subquery Scan` in the plan wherever it could not flatten a view
// into the query above it — a security-barrier view is never flattened, and one whose
// columns the query above narrows keeps a node of its own. Such a node prints its
// alias and spells its `Output` with the inner view's column names, and that is all:
// no schema, no relation name, and no map from those names to the positions of the
// select list its child prints. The catalog has that map — a view's columns in
// `attnum` order are the positions of its select list — and it is a fact about the
// schema rather than about the day's plan, which is why crossing a view boundary this
// way does not make the answer move with the planner.
//
// The alias is matched against this relation's own sources, not against every view in
// the database: a same-named view in another schema is not a relation this reader may
// follow. `pg_depend` over `pg_rewrite` is where a view's sources are written down;
// the closure of it is taken because an intermediate view that is flattened away
// leaves its own source's `Subquery Scan` behind.
const VIEW_SOURCE_QUERY = `
  SELECT namespace.nspname   AS schema,
         class.relname       AS name,
         (SELECT array_agg(attribute.attname::text ORDER BY attribute.attnum)
          FROM pg_attribute attribute
          WHERE attribute.attrelid = class.oid
            AND attribute.attnum > 0
            AND NOT attribute.attisdropped) AS columns,
         (SELECT coalesce(
                   array_agg(DISTINCT source_namespace.nspname || '.' || source.relname),
                   '{}'::text[])
          FROM pg_depend dependency
                   JOIN pg_rewrite rule ON rule.oid = dependency.objid
                   JOIN pg_class source ON source.oid = dependency.refobjid
                   JOIN pg_namespace source_namespace
                        ON source_namespace.oid = source.relnamespace
          WHERE dependency.classid = 'pg_rewrite'::regclass
            AND dependency.refclassid = 'pg_class'::regclass
            AND rule.ev_class = class.oid
            AND rule.rulename = '_RETURN'
            AND source.oid <> class.oid
            AND source.relkind IN ('v', 'm')) AS sources
  FROM pg_class class
           JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
  WHERE class.relkind IN ('v', 'm')
    AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')
  ORDER BY 1, 2`

const COERCION_QUERY = `
  SELECT castsource::int AS source, casttarget::int AS target
  FROM pg_cast
  WHERE castmethod = 'b'`

const DOMAIN_QUERY = `
  SELECT oid::int AS domain, typbasetype::int AS base
  FROM pg_type
  WHERE typtype = 'd' AND typbasetype <> 0`

// `attname` is of type `name`, which the pg driver hands back unparsed inside an
// array literal; `::text` keeps the array an array on the JavaScript side.
const BARE_IDENTIFIER = /^[a-z_][a-z0-9_$]*$/

function quoteIdentifier(name: string): string {
  return BARE_IDENTIFIER.test(name) ? name : `"${name.replaceAll('"', '""')}"`
}

export async function readCatalogRelations(
  query: RunQuery,
  includeIndexes = false
): Promise<Map<string, CatalogRelation>> {
  const catalog = new Map<string, CatalogRelation>()
  // Every relation the later queries describe is a relation with columns, read first with
  // its kind; one this reader read no column of is not in the catalog and is skipped.
  const relationOf = (schema: string, relation: string): CatalogRelation | undefined =>
    catalog.get(`${schema}.${relation}`)

  for (const row of await query<ColumnRow>(COLUMN_QUERY)) {
    const key = `${row.schema}.${row.relation}`
    let relation = catalog.get(key)
    if (!relation) {
      relation = {
        schema: row.schema,
        relation: row.relation,
        relkind: row.relkind,
        foreignKeys: [],
        uniqueKeys: [],
        partialIndexes: [],
        indexes: [],
        columns: new Map()
      }
      catalog.set(key, relation)
    }
    relation.columns.set(row.column_name, {
      typeId: row.type_id,
      typeMod: row.type_mod,
      notNull: row.not_null
    })
  }
  for (const row of await query<ForeignKeyRow>(FOREIGN_KEY_QUERY)) {
    const foreignKey: CatalogForeignKey = {
      constraintName: row.constraint_name,
      columns: row.columns,
      foreignSchema: row.foreign_schema,
      foreignRelation: row.foreign_relation,
      foreignColumns: row.foreign_columns
    }
    relationOf(row.schema, row.relation)?.foreignKeys.push(foreignKey)
  }
  for (const row of await query<UniqueKeyRow>(UNIQUE_KEY_QUERY)) {
    relationOf(row.schema, row.relation)?.uniqueKeys.push({
      name: row.index_name,
      isPrimary: row.is_primary,
      columns: row.columns
    })
  }
  for (const row of await query<{
    schema: string
    relation: string
    index_name: string
    predicate: string
  }>(PARTIAL_INDEX_QUERY)) {
    relationOf(row.schema, row.relation)?.partialIndexes.push({
      name: row.index_name,
      predicate: row.predicate
    })
  }
  if (includeIndexes) {
    for (const row of await query<{
      schema: string
      relation: string
      index_name: string
      usable: boolean
      partial: boolean
      key_columns: string[] | null
    }>(INDEX_QUERY)) {
      relationOf(row.schema, row.relation)?.indexes.push({
        name: row.index_name,
        keyColumns: row.key_columns ?? [],
        usable: row.usable === true,
        partial: row.partial === true
      })
    }
  }
  for (const relation of catalog.values()) {
    relation.partialIndexes.sort((left, right) => left.name.localeCompare(right.name))
    relation.foreignKeys.sort((left, right) =>
      left.constraintName.localeCompare(right.constraintName)
    )
    relation.uniqueKeys.sort((left, right) => left.name.localeCompare(right.name))
    relation.indexes.sort((left, right) => left.name.localeCompare(right.name))
  }
  return catalog
}

/** Whether every `=` operator in the database is strict. */
export async function readStrictEquality(query: RunQuery): Promise<boolean> {
  const [row] = await query<{ strict: boolean }>(STRICT_EQUALITY_QUERY)
  return row?.strict === true
}

/** The rule spellings a user object has taken over somewhere in the database. */
export async function readShadowedNames(query: RunQuery): Promise<Set<string>> {
  const rows = await query<{ name: string }>(SHADOWED_NAMES_QUERY, [RULE_SPELLINGS])
  return new Set(rows.map((row) => row.name))
}

/** What a plan reader asks of the catalog, out of what `readCatalogRelations` read. */
export function planCatalogFrom(
  catalog: ReadonlyMap<string, CatalogRelation>,
  strictEquality: boolean,
  shadowedNames: ReadonlySet<string> = new Set(),
  cteColumns: ReadonlyMap<string, string[]> = new Map(),
  cteOrigins: ReadonlyMap<string, (CteColumnOrigin | null)[]> = new Map(),
  cteMaterialized: ReadonlyMap<string, boolean> = new Map(),
  cteRefCount: ReadonlyMap<string, number> = new Map(),
  fencedSubqueries: ReadonlyMap<string, FencedSubqueryColumns> = new Map(),
  namesSpelledOnce: NamesSpelledOnce = NO_NAMES_SPELLED_ONCE
): PlanCatalog {
  return {
    uniqueKeysOf: (schema, relation) => catalog.get(`${schema}.${relation}`)?.uniqueKeys ?? [],
    partialIndexPredicate: (schema, relation, index) =>
      catalog
        .get(`${schema}.${relation}`)
        ?.partialIndexes.find((candidate) => candidate.name === index)?.predicate ?? null,
    strictEquality,
    columnNotNull: (schema, relation, column) =>
      catalog.get(`${schema}.${relation}`)?.columns.get(column)?.notNull,
    shadowedNames,
    cteColumns,
    cteOrigins,
    cteMaterialized,
    cteRefCount,
    fencedSubqueries,
    namesSpelledOnce
  }
}

/** One base column a view's own `WITH` query column is a reference to; `null` for an expression. */
export interface CteColumnOrigin {
  schema: string
  relation: string
  column: string
}

/** Resolves a view's `WITH` query origins to the base columns they name, by query. */
export function resolveCteOrigins(
  index: RelationOidIndex,
  origins: ReadonlyMap<string, (TreeOrigin | null)[]>
): Map<string, (CteColumnOrigin | null)[]> {
  const resolved = new Map<string, (CteColumnOrigin | null)[]>()
  for (const [name, columns] of origins) {
    resolved.set(
      name,
      columns.map((origin) => {
        if (origin === null) return null
        const relation = index.get(origin.tableId)
        const column = relation?.columns.get(origin.attnum)
        if (!relation || column === undefined) return null
        return { schema: relation.schema, relation: relation.relation, column }
      })
    )
  }
  return resolved
}

/**
 * Resolves a view's row-preserving fences' origins to the base columns they name, by fence,
 * following an origin that names a plain view through that view's own tree as a view's own
 * columns are (`resolveTreeColumns`): the plan prints the base column, not the view's.
 */
export function resolveFencedSubqueries(
  index: RelationOidIndex,
  fences: ReadonlyMap<string, FencedSubquery>,
  trees: ReadonlyMap<string, Pick<ViewTreeFacts, 'ok' | 'treeOrigins'>>
): Map<string, FencedSubqueryColumns> {
  const resolved = new Map<string, FencedSubqueryColumns>()
  for (const [name, fence] of fences) {
    const origins = resolveTreeColumns(
      index,
      new Map([...fence.origins].map(([position, origin]) => [position, [origin]])),
      trees
    )
    resolved.set(name, {
      columns: fence.columns,
      // The plan prints one base column under a fence's position: one that resolves to a
      // union view's several branches is no single column to match.
      origins: fence.columns.map((_, position) => {
        const found = origins.get(position)
        const origin = found?.length === 1 ? found[0] : undefined
        return origin === undefined
          ? null
          : { schema: origin.schema, relation: origin.relation, column: origin.column }
      })
    })
  }
  return resolved
}

/**
 * What one view's stored tree adds to a plan that expands it (`view-tree.ts`, `PlanNames`),
 * with its `FROM` functions resolved to whether PostgreSQL may inline one: a SQL function
 * there is inlined where its body allows, and its body's names then stand in the plan too.
 */
export interface ViewPlanNames {
  scans: ReadonlyMap<string, number>
  withQueries: ReadonlyMap<string, number>
  relations: readonly number[]
  inlinesFunction: boolean
}

/** No name proved: what a caller that cannot count the plan's names passes. */
export const NO_NAMES_SPELLED_ONCE: NamesSpelledOnce = {
  scans: new Set(),
  withQueries: new Set()
}

const SQL_FUNCTIONS_QUERY = `
  SELECT proc.oid::text AS oid
  FROM pg_proc proc
           JOIN pg_language language ON language.oid = proc.prolang
  WHERE language.lanname = 'sql'
    AND proc.oid = ANY ($1::oid[])`

/** Which of these functions are written in SQL, and so may be inlined where they are called. */
async function readSqlFunctions(query: RunQuery, oids: number[]): Promise<Set<number>> {
  if (oids.length === 0) return new Set()
  const rows = await query<{ oid: string }>(SQL_FUNCTIONS_QUERY, [[...new Set(oids)]])
  return new Set(rows.map((row) => Number(row.oid)))
}

// How many trees one plan's count may walk before it gives up: a bound on work, not on what
// is true — a plan past it proves no name, and nothing is crossed by name.
const PLAN_EXPANSION_LIMIT = 1000

/**
 * The names the plan of one view spells exactly once (`NamesSpelledOnce`). The plan is the
 * sum of the trees the planner expands: the analysed view's own; once per range-table entry
 * that reads one, every plain view it reads; and once per entry that reads any other
 * relation, every row-level security policy of that relation (`policies`) — transitively, a
 * policy's sublinks reading views and relations of their own. A plain view is planned as
 * `SELECT … FROM <schema>.<view>`, whose own entry is spelled by the view's name
 * (`outerName`); a materialized view's defining query has no such entry. Where the sum cannot
 * be counted — a tree on the way or a policy was not read, a relation is not in the index, a
 * function in a `FROM` may be inlined — no name is proved.
 *
 * `EXPLAIN` prints each entry under a name of its own, adding `_<n>` to a name an earlier
 * entry already took, so a name is spelled once only where one entry carries it and no
 * other entry's name, so suffixed, could be printed as it.
 */
export function namesSpelledOnceInPlan(
  viewKey: string,
  outerName: string | null,
  trees: ReadonlyMap<string, Pick<ViewTreeFacts, 'ok' | 'planNames'>>,
  index: RelationOidIndex,
  policies: PolicyNames
): NamesSpelledOnce {
  const scans = new Map<string, number>()
  const withQueries = new Map<string, number>()
  const add = (counts: Map<string, number>, name: string, count: number): void => {
    counts.set(name, (counts.get(name) ?? 0) + count)
  }
  if (outerName !== null) add(scans, outerName, 1)
  const viewNames = (key: string): ViewPlanNames | null => {
    const facts = trees.get(key)
    return facts?.ok === true ? facts.planNames : null
  }
  const pending: (ViewPlanNames | null)[] = [viewNames(viewKey)]
  let expanded = 0
  while (pending.length > 0) {
    const names = pending.pop()
    if (names === undefined || names === null || names.inlinesFunction) return NO_NAMES_SPELLED_ONCE
    expanded += 1
    if (expanded > PLAN_EXPANSION_LIMIT) return NO_NAMES_SPELLED_ONCE
    for (const [name, count] of names.scans) add(scans, name, count)
    for (const [name, count] of names.withQueries) add(withQueries, name, count)
    for (const relid of names.relations) {
      const relation = index.get(relid)
      if (relation === undefined) return NO_NAMES_SPELLED_ONCE
      if (relation.relkind === 'v') {
        pending.push(viewNames(`${relation.schema}.${relation.relation}`))
        continue
      }
      const ofRelation = policies.get(relid)
      if (ofRelation === null) return NO_NAMES_SPELLED_ONCE
      pending.push(...(ofRelation ?? []))
    }
  }
  const once = (counts: ReadonlyMap<string, number>): Set<string> =>
    new Set([...counts].filter(([, count]) => count === 1).map(([name]) => name))
  return {
    scans: new Set(
      [...once(scans)].filter((name) => {
        const suffixed = /^(.*)_\d+$/.exec(name)
        return suffixed === null || !scans.has(suffixed[1] ?? '')
      })
    ),
    withQueries: once(withQueries)
  }
}

/**
 * The view's columns read through a row-preserving fence: its own (`fencedColumns`), and a
 * column whose stored origin is, view by view, a column another view reads through one — the
 * same reading of `resorigtbl`/`resorigcol` `resolveTreeColumns` follows. PostgreSQL pushes no
 * condition into a query with an `OFFSET`, so no condition on such a column reaches an index.
 */
export function columnsThroughFence(
  index: RelationOidIndex,
  facts: Pick<ViewTreeFacts, 'fencedColumns' | 'treeOrigins'> | undefined,
  trees: ReadonlyMap<string, Pick<ViewTreeFacts, 'ok' | 'treeOrigins' | 'fencedColumns'>>
): Set<number> {
  const fenced = new Set(facts?.fencedColumns ?? [])
  // Whether any branch of the origin, view by view, is a column a view reads through a fence.
  const throughFence = (origin: TreeOrigin): boolean => {
    const relation = index.get(origin.tableId)
    const tree =
      relation?.relkind === 'v' ? trees.get(`${relation.schema}.${relation.relation}`) : undefined
    if (tree?.ok !== true) return false
    if (tree.fencedColumns.has(origin.attnum - 1)) return true
    return (tree.treeOrigins.get(origin.attnum - 1) ?? []).some(throughFence)
  }
  for (const [position, branches] of facts?.treeOrigins ?? []) {
    if (!fenced.has(position) && branches.some(throughFence)) fenced.add(position)
  }
  return fenced
}

/** One view of the database, with its select-list order and the views it is built on. */
export interface ViewSourceRow {
  schema: string
  name: string
  columns: string[]
  /** `schema.name` of every view this one is built directly on. */
  sources: string[]
}

export async function readViewSources(query: RunQuery): Promise<readonly ViewSourceRow[]> {
  return query<ViewSourceRow>(VIEW_SOURCE_QUERY)
}

/** What a view's stored rewrite tree says: its CTE columns and its columns' origins. */
export interface ViewTreeFacts {
  /** Whether the tree parsed; `false` means none of the rest is trusted. */
  ok: boolean
  cteColumns: Map<string, string[]>
  /** CTE name → the origin of each of its columns (a `Var`'s base column, or `null`). */
  cteOrigins: Map<string, (TreeOrigin | null)[]>
  /** CTE names the tree defines at more than one query level. */
  cteAmbiguous: Set<string>
  /** Each view column's stored origin, one per set-operation branch (see `view-tree.ts`). */
  treeOrigins: Map<number, TreeOrigin[]>
  /**
   * The view's columns whose value stands on a query a plan may spell either way — a `WITH`
   * query it inlines that is not simple, or a subquery that is, or either read through
   * another: refused, because the plan may print such a query's columns flattened or behind
   * a kept subquery, and the two are read differently (see `view-tree.ts` and `derive.ts`).
   */
  optionallyFlattenedColumns: Set<number>
  /** The view's row-preserving fences, by the name a kept `Subquery Scan` carries (see `view-tree.ts`). */
  fencedSubqueries: Map<string, FencedSubquery>
  /** The view's columns read through a row-preserving fence (see `view-tree.ts`). */
  fencedColumns: Set<number>
  /** The names the view's tree adds to a plan that expands it (see `namesSpelledOnceInPlan`). */
  planNames: ViewPlanNames
  /** The view's columns whose own select-list entry is never NULL by its shape (see `view-tree.ts`). */
  neverNullColumns: Set<number>
  /** The relation each range-table alias of the view names, by alias. */
  relationAliases: Map<string, number>
  /** Whether each `WITH` query of the view is materialized (see `view-tree.ts`). */
  cteMaterialized: Map<string, boolean>
  /** How many times each `WITH` query is referenced in the view's own query. */
  cteRefCount: Map<string, number>
  /** Whether any query of the view's stored tree uses `DISTINCT ON` (`hasDistinctOn`). */
  distinctOn: boolean
}

// The oid, schema, relation and column names of every relation, so a stored tree's
// `resorigtbl`/`resorigcol` (an oid and an attribute number) resolves to the base
// column it names.
const RELATION_OIDS_QUERY = `
  SELECT class.oid              AS oid,
         namespace.nspname      AS schema,
         class.relname          AS relation,
         class.relkind::text    AS relkind,
         attribute.attnum       AS attnum,
         attribute.attname::text AS column_name
  FROM pg_class class
           JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
           JOIN pg_attribute attribute ON attribute.attrelid = class.oid
  WHERE attribute.attnum > 0
    AND NOT attribute.attisdropped
    AND class.relkind IN ('r', 'p', 'v', 'm', 'f')
    AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')`

/** An index of every relation by oid, so a stored tree's origin resolves by name. */
export type RelationOidIndex = ReadonlyMap<
  number,
  { schema: string; relation: string; relkind: string; columns: ReadonlyMap<number, string> }
>

export async function readRelationOids(query: RunQuery): Promise<RelationOidIndex> {
  const rows = await query<{
    oid: number
    schema: string
    relation: string
    relkind: string
    attnum: number
    column_name: string
  }>(RELATION_OIDS_QUERY)
  const index = new Map<
    number,
    { schema: string; relation: string; relkind: string; columns: Map<number, string> }
  >()
  for (const row of rows) {
    let entry = index.get(row.oid)
    if (!entry) {
      entry = {
        schema: row.schema,
        relation: row.relation,
        relkind: row.relkind,
        columns: new Map()
      }
      index.set(row.oid, entry)
    }
    entry.columns.set(row.attnum, row.column_name)
  }
  return index
}

/**
 * Resolves each of a view's tree origins to the relation it names, by position, and
 * follows an origin that names a plain view on through that view's own stored tree: a
 * view's column `n` is the `n`-th entry of its select list, and that entry's own
 * `resorigtbl`/`resorigcol` is where its value came from. The walk is the same reading of
 * the same field, one view at a time, so a view built on a view built on a table traces to
 * the table. A column of a set operation has an origin per branch, and each is followed on
 * its own, so the column resolves to one relation per branch. It never crosses a
 * materialized view — its stored row outlives the row its source's key referenced — and it
 * ends at a plain view whose tree was not read, or whose column there is no bare reference
 * (an expression, an aggregate), which the parser records with no origin. A position one
 * branch of which names no relation the index knows is left out whole.
 */
export function resolveTreeColumns(
  index: RelationOidIndex,
  origins: ReadonlyMap<number, readonly TreeOrigin[]>,
  trees: ReadonlyMap<string, Pick<ViewTreeFacts, 'ok' | 'treeOrigins'>> = new Map()
): Map<number, TreeColumn[]> {
  const follow = (origin: TreeOrigin, throughView: boolean): TreeColumn[] | null => {
    const relation = index.get(origin.tableId)
    const column = relation?.columns.get(origin.attnum)
    if (!relation || column === undefined) return null
    const tree =
      relation.relkind === 'v' ? trees.get(`${relation.schema}.${relation.relation}`) : undefined
    // A view's attribute `n` is its select list's `n`-th entry.
    const next = tree?.ok === true ? tree.treeOrigins.get(origin.attnum - 1) : undefined
    if (next === undefined) {
      return [
        {
          schema: relation.schema,
          relation: relation.relation,
          column,
          relkind: relation.relkind,
          throughView
        }
      ]
    }
    return followEvery(next, true)
  }
  const followEvery = (branches: readonly TreeOrigin[], throughView: boolean) => {
    const found: TreeColumn[] = []
    for (const branch of branches) {
      const columns = follow(branch, throughView)
      if (columns === null) return null
      found.push(...columns)
    }
    return found
  }
  const resolved = new Map<number, TreeColumn[]>()
  for (const [position, branches] of origins) {
    const columns = followEvery(branches, false)
    if (columns !== null && columns.length > 0) resolved.set(position, columns)
  }
  return resolved
}

// The `pg_node_tree` a view's rewrite rule stores is PostgreSQL-internal and its
// format carries no cross-version promise. The lab reads it against every major this
// reader has been checked on, and a major outside that set is left unread — the plan's
// own refusals stand where the tree's facts would have — because a format nobody has
// read against is a guess, and a guess here is a wrong tag rather than a missed one.
const SUPPORTED_TREE_MAJORS = [15, 16, 17, 18]
/** The same range, said in prose: one place, so a message cannot name a major that moved. */
const TREE_MAJOR_RANGE = `${SUPPORTED_TREE_MAJORS[0]}–${SUPPORTED_TREE_MAJORS.at(-1)}`
const SERVER_VERSION_QUERY = `SELECT current_setting('server_version_num')::int AS version`

/** What reading the views' stored trees gave: the facts, and whether they were read. */
export interface ViewTreeRead {
  /** Whether this server's major is one the stored format is read against. */
  supported: boolean
  trees: Map<string, ViewTreeFacts>
  /**
   * The names each relation's row-level security policies add to a plan that reads it
   * (`POLICY_QUERY`, `readPlanNames`), by relation oid; `null` for a relation one of whose policies' trees
   * was not read.
   */
  policies: PolicyNames
}

/** Each relation's policies' names, by relation oid; `null` where a policy was not read. */
export type PolicyNames = ReadonlyMap<number, readonly ViewPlanNames[] | null>

// Every row-level security policy's expressions. A plan applies a relation's policies to its
// scans by the role it runs as and the command; every policy is read, whatever its role and
// command, so the names counted are never fewer than a plan of any role can print.
const POLICY_QUERY = `
  SELECT policy.polrelid::text     AS relid,
         policy.polqual::text      AS qual,
         policy.polwithcheck::text AS with_check
  FROM pg_policy policy`

/** What `ViewPlanNames` says of a raw count, its `FROM` functions resolved against `sqlFunctions`. */
function resolvedPlanNames(names: PlanNames, sqlFunctions: ReadonlySet<number>): ViewPlanNames {
  return {
    scans: names.scans,
    withQueries: names.withQueries,
    relations: names.relations,
    inlinesFunction:
      names.functionsInFrom === null ||
      names.functionsInFrom.some((funcid) => sqlFunctions.has(funcid))
  }
}

/** Each view's CTE column map and column origins, by `schema.view`. */
export async function readViewTrees(query: RunQuery, schemas: string[]): Promise<ViewTreeRead> {
  const [version] = await query<{ version: number }>(SERVER_VERSION_QUERY)
  const major = Math.floor((version?.version ?? 0) / 10000)
  if (!SUPPORTED_TREE_MAJORS.includes(major)) {
    return { supported: false, trees: new Map(), policies: new Map() }
  }
  const rows = await query<{ schema: string; view: string; action: string | null }>(
    VIEW_ACTION_QUERY,
    [schemas]
  )
  const read = rows.flatMap((row) =>
    row.action === null ? [] : [{ row, tree: readViewTree(row.action) }]
  )
  const policyRows = await query<{ relid: string; qual: string | null; with_check: string | null }>(
    POLICY_QUERY
  )
  const policyRead = policyRows.map((row) => ({
    relid: Number(row.relid),
    names: [row.qual, row.with_check].flatMap((dump) =>
      dump === null ? [] : [readPlanNames(dump)]
    )
  }))
  const sqlFunctions = await readSqlFunctions(query, [
    ...read.flatMap(({ tree }) => tree.planNames.functionsInFrom ?? []),
    ...policyRead.flatMap(({ names }) => names.flatMap((name) => name?.functionsInFrom ?? []))
  ])
  const policies = new Map<number, ViewPlanNames[] | null>()
  for (const { relid, names } of policyRead) {
    const seen = policies.get(relid)
    if (seen === null) continue
    if (names.some((name) => name === null)) {
      policies.set(relid, null)
      continue
    }
    const resolved = names.flatMap((name) =>
      name === null ? [] : [resolvedPlanNames(name, sqlFunctions)]
    )
    policies.set(relid, [...(seen ?? []), ...resolved])
  }
  const trees = new Map<string, ViewTreeFacts>()
  for (const { row, tree } of read) {
    trees.set(`${row.schema}.${row.view}`, {
      ok: tree.ok,
      cteColumns: tree.cteColumns,
      cteOrigins: tree.cteOrigins,
      cteAmbiguous: tree.cteAmbiguous,
      treeOrigins: tree.treeOrigins,
      optionallyFlattenedColumns: tree.optionallyFlattenedColumns,
      fencedSubqueries: tree.fencedSubqueries,
      fencedColumns: tree.fencedColumns,
      planNames: resolvedPlanNames(tree.planNames, sqlFunctions),
      neverNullColumns: tree.neverNullColumns,
      relationAliases: tree.relationAliases,
      cteMaterialized: tree.cteMaterialized,
      cteRefCount: tree.cteRefCount,
      distinctOn: tree.distinctOn
    })
  }
  return { supported: true, trees, policies }
}

/**
 * The views a `Subquery Scan` may be pinned to, by the name it carries: the source
 * views of this relation by their own names, and — for a source some query on the way
 * referred to by an explicit alias (`FROM deposit.v bank_range`) — by that alias, read
 * from the relation each range-table alias names.
 *
 * The aliases are read from the stored trees of **every** view the analysed view goes
 * through, not from its own tree alone. A query above flattens a projection view into
 * itself, and a `Subquery Scan` it keeps for the relation under that view is spelled
 * with the alias the flattened view wrote — `FROM client_link direct` in the view is
 * what the plan's node is called, though the analysed view's own tree never wrote it.
 * An alias two queried views give two relations is dropped rather than guessed
 * between: the plan prints the name and nothing says which query's entry it is.
 */
export function subqueryCandidatesFor(
  views: readonly ViewSourceRow[],
  trees: ReadonlyMap<string, ViewTreeFacts>,
  oids: RelationOidIndex,
  schema: string,
  name: string
): Map<string, ViewShape> {
  const candidates = subqueryViewCandidates(views, schema, name)
  if (candidates.size === 0) return candidates
  const byKey = new Map(views.map((view) => [`${view.schema}.${view.name}`, view]))
  // The analysed view and every view it reaches, whose own trees the plan may print an
  // alias from once the planner flattens the levels between.
  const reached = new Set<string>()
  const queue = [`${schema}.${name}`]
  while (queue.length > 0) {
    const key = queue.pop()
    if (key === undefined || reached.has(key)) continue
    reached.add(key)
    queue.push(...(byKey.get(key)?.sources ?? []))
  }
  const targets = new Map<string, Set<number>>()
  for (const key of reached) {
    for (const [alias, relid] of trees.get(key)?.relationAliases ?? []) {
      const set = targets.get(alias)
      if (set) set.add(relid)
      else targets.set(alias, new Set([relid]))
    }
  }
  for (const [alias, relids] of targets) {
    if (relids.size !== 1) continue
    const [relid] = relids
    const relation = relid === undefined ? undefined : oids.get(relid)
    const shape = relation === undefined ? undefined : candidates.get(relation.relation)
    if (!shape) continue
    const seen = candidates.get(alias)
    if (seen !== undefined && seen !== shape) continue
    candidates.set(alias, shape)
  }
  return candidates
}

/**
 * The views one relation is built on, by the name a `Subquery Scan` over one of them
 * carries — which is the relation's own name, since PostgreSQL spells such a node
 * with the range-table entry's name.
 *
 * A name two of the sources share is left out rather than picked between: the plan
 * says the name and nothing else, so a name that could mean either view means
 * neither. So is a name PostgreSQL had to disambiguate itself (`v1_1` for a second
 * reference to `v1`), which simply does not match any source.
 */
export function subqueryViewCandidates(
  views: readonly ViewSourceRow[],
  schema: string,
  name: string
): Map<string, ViewShape> {
  const byKey = new Map(views.map((view) => [`${view.schema}.${view.name}`, view]))
  const start = byKey.get(`${schema}.${name}`)
  if (!start) return new Map()
  const reached = new Set<string>()
  const queue = [...(start.sources ?? [])]
  while (queue.length > 0) {
    const key = queue.pop()
    if (key === undefined || reached.has(key)) continue
    reached.add(key)
    queue.push(...(byKey.get(key)?.sources ?? []))
  }
  const candidates = new Map<string, ViewShape>()
  const ambiguous = new Set<string>()
  for (const key of [...reached].sort()) {
    const source = byKey.get(key)
    if (!source) continue
    if (candidates.has(source.name)) ambiguous.add(source.name)
    candidates.set(source.name, {
      schema: source.schema,
      name: source.name,
      columns: source.columns ?? []
    })
  }
  for (const name_ of ambiguous) candidates.delete(name_)
  return candidates
}

export async function readTypeCoercions(query: RunQuery): Promise<TypeCoercions> {
  const binary = new Set<string>()
  for (const row of await query<{ source: number; target: number }>(COERCION_QUERY)) {
    binary.add(`${row.source}>${row.target}`)
  }
  const domainBase = new Map<number, number>()
  for (const row of await query<{ domain: number; base: number }>(DOMAIN_QUERY)) {
    domainBase.set(row.domain, row.base)
  }
  return { binary, domainBase }
}

/** The `EXPLAIN` this reader issues, exposed so a report can print what was asked. */
/**
 * The views and materialized views of `schemas` this role has business with, with
 * their columns in attribute order. Exported because the unit fixture is built by
 * asking a real database the questions this module asks, rather than by transcribing
 * them a second time.
 */
export async function readViews(query: RunQuery, schemas: string[]): Promise<readonly ViewRow[]> {
  return query<ViewRow>(VIEW_QUERY, [schemas])
}

/** The tables of `schemas` this role has business with; see `TABLE_QUERY`. */
export async function readTables(
  query: RunQuery,
  schemas: string[]
): Promise<readonly { schema: string; table: string }[]> {
  return query<{ schema: string; table: string }>(TABLE_QUERY, [schemas])
}

export function explainStatement(view: {
  schema: string
  view: string
  reach: ViewReach
  definition: string | null
  columns: ViewColumn[]
}): string {
  const query =
    view.reach === 'stored'
      ? (view.definition ?? '').trim().replace(/;$/, '')
      : `SELECT ${view.columns.map((column) => quoteIdentifier(column.name)).join(', ')} FROM ${quoteIdentifier(view.schema)}.${quoteIdentifier(view.view)}`
  return `EXPLAIN (VERBOSE, COSTS OFF, FORMAT JSON) ${query}`
}

/**
 * Why a view planned on the privileged connection — a materialized view's defining query,
 * a view the role receives only from a function — was left unplanned when the surface's
 * service names none; the skipped entry's `reach` says which. Said out loud rather than
 * swallowed: a view nobody planned has no derivation, and "no relations derived" and
 * "never looked" are not the same answer.
 */
export const NO_PRIVILEGED_CONNECTION_REASON =
  'planned on a privileged connection, and this service configures none ' +
  '(pgService superuserConnectionString)'

/**
 * The name of the range-table entry the statement `explainStatement` plans adds above the
 * view's own tree: a plain view is selected from by its name, and a materialized view's
 * defining query is planned as it stands, with no such entry.
 */
export function outerNameOf(view: { view: string; reach: ViewReach }): string | null {
  return view.reach === 'stored' ? null : view.view
}

/** Whether a view of this reach is planned on the privileged connection. */
function plannedPrivileged(reach: ViewReach): boolean {
  switch (reach) {
    case 'selectable':
      return false
    case 'returned':
    case 'stored':
      return true
  }
}

/**
 * Why the views' stored rewrite trees were left unread: the `pg_node_tree` format is
 * PostgreSQL-internal, and a major the reader has not been checked against is not read
 * at all. Said out loud because the tree is what a `WITH` query's columns and a column's
 * stored origin come from, and "no `WITH` query was crossed" must be distinguishable
 * from "there was no `WITH` query".
 */
export const TREE_FORMAT_UNCHECKED_REASON =
  'stored rewrite tree (pg_rewrite.ev_action) not read: this PostgreSQL major is ' +
  `outside the range the reader is checked against (${TREE_MAJOR_RANGE}), so its stored ` +
  'format is not read, and no `WITH` query of this view is crossed and no column origin ' +
  'is taken from it; nothing is derived for this view'

export interface CollectResult {
  derivations: ViewDerivation[]
  /** Every table of the schemas this role may read, with what its foreign keys led to. */
  tables: TableDerivation[]
  /** Views whose plan could not be obtained at all, with the database's reason. */
  failures: { schema: string; view: string; reach: ViewReach; error: string }[]
  /** Views this reader deliberately did not plan, with the reason it did not. */
  skipped: { schema: string; view: string; reach: ViewReach; reason: string }[]
  /**
   * The built-in spellings a user object has taken over somewhere in the database. The
   * rules those spellings carry stand down for every view, so a surface that derives
   * less than expected can be read against this list rather than mistaken for a surface
   * that had nothing to derive.
   */
  shadowedNames: string[]
  /** The catalog the derivation read, for the relation marks that stand on it. */
  catalog: ReadonlyMap<string, CatalogRelation>
}

/**
 * The schemas whose stored trees have to be read: the service's own, plus every schema a
 * view of it reaches through a source view. A `DISTINCT ON` of a crossed view is a fact
 * of that view's tree, and reading only the service's schemas would miss it.
 */
function treeSchemasOf(schemas: readonly string[], views: readonly ViewSourceRow[]): string[] {
  const byKey = new Map(views.map((view) => [`${view.schema}.${view.name}`, view]))
  const queue = views
    .filter((view) => schemas.includes(view.schema))
    .map((view) => ({ key: `${view.schema}.${view.name}`, schema: view.schema }))
  const reached = new Set<string>()
  const result = new Set(schemas)
  while (queue.length > 0) {
    const next = queue.pop()
    if (!next || reached.has(next.key)) continue
    reached.add(next.key)
    result.add(next.schema)
    for (const source of byKey.get(next.key)?.sources ?? []) {
      const found = byKey.get(source)
      if (found) queue.push({ key: source, schema: found.schema })
    }
  }
  return [...result]
}

/**
 * Everything the reader takes from the catalog for one surface: what its role may read
 * of the schemas asked about, the views' stored trees and sources, the operators and
 * coercions. None of it is a statistic or a plan, and the reader keys or orders what it
 * keeps, so it is the same whatever the planner's settings and statistics.
 */
export interface SurfaceCatalog {
  catalog: Map<string, CatalogRelation>
  /** Whether `catalog` carries each relation's indexes (the read ran `INDEX_QUERY`). */
  deriveIndexes: boolean
  strictEquality: boolean
  coercions: TypeCoercions
  viewSources: readonly ViewSourceRow[]
  shadowedNames: Set<string>
  treeSupported: boolean
  viewTrees: ViewTreeRead['trees']
  /** Each relation's row-level security policies' names (`ViewTreeRead['policies']`). */
  policies: PolicyNames
  relationOids: RelationOidIndex
  views: readonly ViewRow[]
  tables: readonly { schema: string; table: string }[]
}

/** Reads a surface's catalog, as `collectViewConstraints` reads it for itself. */
export async function readSurfaceCatalog(
  query: RunQuery,
  schemas: string[],
  deriveIndexes = false
): Promise<SurfaceCatalog> {
  const catalog = await readCatalogRelations(query, deriveIndexes)
  const strictEquality = await readStrictEquality(query)
  const coercions = await readTypeCoercions(query)
  const viewSources = await readViewSources(query)
  const shadowedNames = await readShadowedNames(query)
  const {
    supported: treeSupported,
    trees: viewTrees,
    policies
  } = await readViewTrees(query, treeSchemasOf(schemas, viewSources))
  const relationOids = await readRelationOids(query)
  const views = await readViews(query, schemas)
  const tables = await readTables(query, schemas)
  return {
    catalog,
    deriveIndexes,
    strictEquality,
    coercions,
    viewSources,
    shadowedNames,
    treeSupported,
    viewTrees,
    policies,
    relationOids,
    views,
    tables
  }
}

/**
 * `privilegedQuery` plans a materialized view's defining query and a plain view the role
 * may not read but a function of the surface returns (`plannedPrivileged`), and nothing
 * else. A plain view the role may read is planned on `query` — the surface's own
 * connection — because it needs nothing more: `EXPLAIN` over a view runs with the view
 * owner's rights on the bases, exactly as a `SELECT` from it does. Widening that to the
 * privileged connection would hand this reader a reach over the sources it has no
 * question for.
 *
 * `read` is the surface's catalog when the caller has already read it with
 * `readSurfaceCatalog` for the same role and schemas; without it the catalog is read here
 * on `query` with `deriveIndexes`. The derivation uses the read's own `deriveIndexes`, so
 * what it assumes about indexes is always what the catalog it holds was read with.
 */
export async function collectViewConstraints(
  query: RunQuery,
  schemas: string[],
  privilegedQuery: RunQuery | null,
  publishedAsEnumeration?: PublishedAsEnumeration,
  declaredRowIdentity?: DeclaredRowIdentity,
  deriveUnique = true,
  deriveIndexes = false,
  read?: SurfaceCatalog
): Promise<CollectResult> {
  const surfaceRead = read ?? (await readSurfaceCatalog(query, schemas, deriveIndexes))
  const {
    catalog,
    deriveIndexes: deriveIndexesRead,
    strictEquality,
    coercions,
    viewSources,
    shadowedNames,
    treeSupported,
    viewTrees,
    policies,
    relationOids,
    views,
    tables: tableRows
  } = surfaceRead
  const distinctOnViews = new Set(
    [...viewTrees].filter(([, facts]) => facts.ok && facts.distinctOn).map(([key]) => key)
  )
  const derivations: ViewDerivation[] = []
  const failures: CollectResult['failures'] = []
  const skipped: CollectResult['skipped'] = []
  for (const view of views) {
    const columns: ViewColumn[] = (view.columns ?? []).map((column) => ({
      name: column.name,
      typeId: column.type_id,
      typeMod: column.type_mod
    }))
    if (columns.length === 0) continue
    const explain = plannedPrivileged(view.reach) ? privilegedQuery : query
    if (!explain) {
      skipped.push({
        schema: view.schema,
        view: view.view,
        reach: view.reach,
        reason: NO_PRIVILEGED_CONNECTION_REASON
      })
      continue
    }
    let plan: ExplainPlanNode
    try {
      const rows = await explain<{ 'QUERY PLAN': [{ Plan: ExplainPlanNode }] }>(
        explainStatement({ ...view, columns })
      )
      const first = rows[0]?.['QUERY PLAN']?.[0]?.Plan
      if (!first) throw new Error('EXPLAIN returned no plan')
      plan = first
    } catch (error) {
      failures.push({
        schema: view.schema,
        view: view.view,
        reach: view.reach,
        error: error instanceof Error ? error.message : String(error)
      })
      continue
    }
    const facts = viewTrees.get(`${view.schema}.${view.view}`)
    // Whether this view's stored tree was read. It is what says which levels a plan may
    // print two ways, so a view whose tree is not at hand has no answer that holds across
    // plans and derives nothing (`derive.ts`, `treeRead`).
    const treeRead = treeSupported && facts !== undefined && facts.ok
    const derivation = deriveViewConstraints(
      view.schema,
      view.view,
      view.reach,
      columns,
      readPlanOrigins(
        plan,
        columns.length,
        subqueryCandidatesFor(viewSources, viewTrees, relationOids, view.schema, view.view),
        planCatalogFrom(
          catalog,
          strictEquality,
          shadowedNames,
          facts?.cteColumns ?? new Map(),
          resolveCteOrigins(relationOids, facts?.cteOrigins ?? new Map()),
          facts?.cteMaterialized ?? new Map(),
          facts?.cteRefCount ?? new Map(),
          resolveFencedSubqueries(relationOids, facts?.fencedSubqueries ?? new Map(), viewTrees),
          namesSpelledOnceInPlan(
            `${view.schema}.${view.view}`,
            outerNameOf(view),
            viewTrees,
            relationOids,
            policies
          )
        ),
        deriveIndexesRead
      ),
      catalog,
      coercions,
      deriveUnique,
      resolveTreeColumns(relationOids, facts?.treeOrigins ?? new Map(), viewTrees),
      facts?.optionallyFlattenedColumns ?? new Set(),
      facts?.neverNullColumns ?? new Set(),
      treeRead,
      deriveIndexesRead,
      distinctOnViews,
      columnsThroughFence(relationOids, facts, viewTrees)
    )
    // A tree the walk could not place is said out loud: its CTE map is empty, so a
    // `WITH` query reads as refused, and the reason the map is empty is named here
    // rather than left to look like a query that has no `WITH` at all — together with the
    // one thing that follows from it, that this view derives nothing.
    if (!treeSupported) {
      derivation.notes.push(TREE_FORMAT_UNCHECKED_REASON)
    } else if (facts && !facts.ok) {
      derivation.notes.push(
        'stored rewrite tree (pg_rewrite.ev_action) not read: its format was not ' +
          'recognised, so no `WITH` query of this view is crossed and no column origin ' +
          'is taken from it; nothing is derived for this view'
      )
    } else if (!treeRead) {
      derivation.notes.push(
        'stored rewrite tree (pg_rewrite.ev_action) not read: nothing is derived for this ' + 'view'
      )
    }
    derivations.push(derivation)
  }
  const tables: TableDerivation[] = tableRows.map((table) => ({
    schema: table.schema,
    table: table.table,
    foreignKeys: [],
    declinedViewTargets: [],
    notes: []
  }))
  // Every view of this surface is derived before any of them is led to a projection:
  // which view is keyed by a base key is an answer over the whole surface, not over
  // one view, and the reader may not begin answering it half-read.
  deriveProjectionRelations(
    derivations,
    catalog,
    publishedAsEnumeration,
    declaredRowIdentity,
    tables
  )
  return {
    derivations,
    tables,
    failures,
    skipped,
    shadowedNames: [...shadowedNames].sort(),
    catalog
  }
}
