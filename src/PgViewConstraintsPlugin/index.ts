// Relations of a view, derived from the catalog instead of asserted by hand.
//
// A view has no `pg_constraint` rows, so `PgRelationsPlugin` builds no relations for
// one, and today each view states its own with a `@foreignKey` smart tag. That tag is
// an unchecked claim that a view column is the very base-table column a real foreign
// key hangs on; a wrong one is as easy to write as a wrong comment, and nothing in the
// repository would notice.
//
// This plugin replaces the claim with a derivation. It asks the planner where each
// view column comes from (`plan-origins.ts`), accepts a column whose value in every
// row is a base column's value or NULL, and then asks `pg_constraint` and `pg_index`
// whether that base column really carries the key it is about to point at
// (`derive.ts`). A materialized view is read the same way, through the plan of its
// defining query rather than of the stored copy — and because the role that may read
// the stored copy is ordinarily the one that may not read what it was copied from,
// that one plan is taken on the service's privileged connection, the rest of the
// reading staying on the surface's own. So is the plan of a plain view the role may not
// read but whose rows a function of the surface returns (`collect.ts`, `VIEW_QUERY`).
// Where both answers
// agree it writes the `@foreignKey` / `@primaryKey` tag the author would have written,
// and `PgFakeConstraintsPlugin` — which already knows how to turn such a tag into a
// constraint the rest of PostGraphile understands — does the rest.
//
// `@notNull` on a column is the same derivation over one column instead of a key: the
// base column is NOT NULL in `pg_attribute` and no shape of the plan — an outer join, a
// `UNION` branch of NULLs, a `GROUPING SETS` superaggregate row — puts a NULL over it;
// or the column is a computed one, no base column to ask, and the select-list expression
// itself proves the value never NULL (`plan-expressions.ts`), by shapes whose SQL
// definition is the claim and not by any function's name or strictness. That is why this
// plugin runs `after: ['smart-tags']` and `before: ['PgFakeConstraintsPlugin']`, on the
// same `pgIntrospection_introspection` hook: the tag has to exist by the time fake
// constraints are built, and the view's own tags have to be readable to compare with.
//
// What a view already declares by hand is left alone: a derived relation whose
// reference the view's own `@foreignKey` already carries is not declared a second
// time, because two tags for one reference are two relations over one pair of
// columns. That is also what lets a hand tag that exists only to name the field —
// `|@fieldName currency` — stay where it is while the assertion under it becomes
// derived. The one thing added to such a hand tag is the `@backedBy` below, the fact
// the derivation found and the hand tag cannot state from the catalog.
//
// A relation led from real foreign keys carries `|@backedBy <schema>.<table>.<constraint>`,
// one per branch read: the keys that guarantee its target row exists. A reader that
// wants that guarantee — whether the relation may be published non-null — re-reads
// the named constraints itself; the tag only says where to look.
//
// `declare` is on unless disabled, so that adding the plugin adds the relations it
// derives. `report` may observe the same derivation without changing that default.
//
// `indexes: true` adds one more derivation over the same plan: whether a condition on a
// plain view's column can be served by an index of the base column it proxies. The
// answer is written to `attribute.extensions.isIndexed`, which `PgIndexBehaviorsPlugin`
// reads to withhold filter and order exactly as it does for a table column, and the
// backward relation of a foreign key whose referencing side is a view is closed on the
// same answer. The four conditions are in `README.md`, "Index-backed columns".

import type {} from 'postgraphile'
import { collectViewConstraints } from './collect.ts'
import type { RunQuery } from './collect.ts'
import { relationIndexBacked } from './derive.ts'
import type {
  CatalogRelation,
  DerivedForeignKey,
  TableDerivation,
  ViewDerivation,
  ViewReach
} from './derive.ts'

export type { TableDerivation, ViewDerivation, ViewReach } from './derive.ts'
export type { ColumnOrigin, ColumnSources } from './plan-origins.ts'

/** What one view was found to declare by hand, next to what was derived for it. */
export interface ViewConstraintsComparison {
  derived: ViewDerivation
  /** `@foreignKey` tags already on the view, from smart tags or SQL comments. */
  declaredForeignKeys: string[]
  /** The `@primaryKey` tag already on the view, if any. */
  declaredPrimaryKey: string | null
  /** `@unique` tags already on the view, from smart tags or SQL comments. */
  declaredUnique: string[]
  /** View columns already carrying `@notNull` by hand, in attribute order. */
  declaredNotNullColumns: string[]
}

/** What one table's foreign keys were led to, next to the `@foreignKey` tags it carries. */
export interface TableConstraintsComparison {
  derived: TableDerivation
  /** `@foreignKey` tags already on the table, from smart tags or SQL comments. */
  declaredForeignKeys: string[]
}

/**
 * A relation that declares a key or a non-null column by hand and this plugin never
 * looked at. A table is looked at only for its foreign keys, so a table's own
 * `@primaryKey` and `@notNull` tags are reported here, and its `@foreignKey` tags
 * beside what it led in `ViewConstraintsReport.tables`. Reported rather than skipped silently: the diff between what
 * is derived and what is asserted is only complete if the unreachable assertions
 * are named too.
 */
export interface UnexaminedDeclaration {
  schema: string
  relation: string
  /** `pg_class.relkind`: `r` table, `m` materialized view, `c` composite type, … */
  relkind: string
  /** Why it was out of reach. */
  reason: string
  declaredForeignKeys: string[]
  declaredPrimaryKey: string | null
  declaredNotNullColumns: string[]
}

export interface ViewConstraintsReport {
  serviceName: string
  schemas: string[]
  views: ViewConstraintsComparison[]
  tables: TableConstraintsComparison[]
  unexamined: UnexaminedDeclaration[]
  /** Views whose plan the database refused to produce, with its reason. */
  failures: { schema: string; view: string; reach: ViewReach; error: string }[]
  /** Views this plugin did not ask the database to plan, with the reason it did not. */
  skipped: { schema: string; view: string; reach: ViewReach; reason: string }[]
  /**
   * The built-in spellings a user object has taken over in the database. The rules those
   * spellings carry stand down for every view, so this list separates "derived nothing
   * because another object bears the name" from "had nothing to derive".
   */
  shadowedNames: string[]
  /**
   * Whether this instance derived the index-backed answer. A report without it has no
   * index lines: the derivation was not asked for, so nothing is said about it.
   */
  indexes: boolean
}

export interface ViewConstraintsOptions {
  /**
   * Write the derived relations onto the view as smart tags. On unless turned off.
   * `declare: false` only inspects: the instance derives and reports and leaves the
   * schema as it found it, and a schema in which something stands on a derived key —
   * a relational `@interface` whose variant is a view, say — is not built without the
   * tags that declare it.
   */
  declare?: boolean
  /**
   * Derive a `@unique` tag where the plan proves a key whose columns may be NULL.
   * On unless turned off: a proven key is a fact of the plan, not a guess, and the
   * tag is what publishes the row-lookup the key authorises. Turn it off to keep the
   * derived surface to `@primaryKey`/`@notNull`/`@foreignKey` alone.
   */
  deriveUnique?: boolean
  /**
   * Open a plain view's columns whose values arrive from indexed base columns through a
   * path a condition can be pushed down: set `extensions.isIndexed` true where the
   * derivation proves it and false everywhere else, so `PgIndexBehaviorsPlugin` withholds
   * the filter and order behaviors it withholds for an unindexed table column. Off unless
   * asked for, so an existing surface keeps every view column filterable and sortable.
   * The `declare: false` instance derives the same answer for its report and changes no
   * schema.
   */
  indexes?: boolean
  /** Receives the derivation and the view's own declarations, once per service. */
  report?: (report: ViewConstraintsReport) => void | Promise<void>
}

/**
 * The comparable half of a `@foreignKey` tag: the reference itself, without the
 * `|@fieldName …|@notNull` tail. The tail says how to publish the relation, not
 * whether it exists, and only the existence half is what this plugin derives.
 * Whitespace and quoting are levelled so that `(a) references s.t (b)` and
 * `(a) references s.t(b)` compare equal.
 *
 * Two tags for one reference would be two relations over one pair of columns, and
 * PostGraphile would publish both. So a derived relation the view already states by
 * hand is not stated a second time — which is also what lets a hand tag that exists
 * only to name the field stay where it is while the assertion under it becomes
 * derived.
 */
export function foreignKeyReference(tag: string): string {
  const [spec = ''] = tag.split('|')
  return spec.replaceAll('"', '').replaceAll(/\s+/g, ' ').replaceAll(' (', '(').trim().toLowerCase()
}

/**
 * The `|@backedBy` tail of a view's derived relation: the real foreign keys that
 * authorise it, one per branch read, each `<schema>.<table>.<constraint>`. Empty where
 * any branch is authorised by something other than a foreign key to the same target —
 * a carried primary key, whose relation is the base row's own identity — and on a
 * materialized view, whose stored row outlives the row its key referenced.
 */
export function backedByTail(
  foreignKey: DerivedForeignKey,
  reach: ViewReach,
  catalog: ReadonlyMap<string, CatalogRelation>
): string {
  if (reach === 'stored' || foreignKey.via.length === 0) return ''
  const backed = foreignKey.via.every((via) =>
    catalog
      .get(`${via.schema}.${via.relation}`)
      ?.foreignKeys.some(
        (key) =>
          key.constraintName === via.constraintName &&
          key.foreignSchema === foreignKey.foreignSchema &&
          key.foreignRelation === foreignKey.foreignRelation
      )
  )
  if (!backed) return ''
  // Sorted, so the tag does not move with the order a plan reads the branches in.
  const names = [
    ...new Set(foreignKey.via.map((via) => `${via.schema}.${via.relation}.${via.constraintName}`))
  ].sort()
  return `|@backedBy ${names.join(', ')}`
}

/** Whether a `@foreignKey` tag already carries a `@backedBy`. */
function statesBacking(tag: string): boolean {
  return tag
    .split(/[|\n]/)
    .slice(1)
    .some((component) => /^@backedBy(\s|$)/.test(component.trim()))
}

function asStringArray(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.filter((entry) => typeof entry === 'string')
  return []
}

/**
 * A smart tag with no value is `true`; `jsonPgSmartTags` writes it as the boolean and
 * a SQL `COMMENT` writes it as the empty string. Either way it is the tag being there.
 */
function isSet(value: unknown): boolean {
  return value !== undefined && value !== false
}

/** View columns whose `@notNull` a human wrote, in attribute order. */
function declaredNotNullColumnsOf(pgClass: {
  getAttributes(): { attname: string; getTags(): Record<string, unknown> }[]
}): string[] {
  return pgClass
    .getAttributes()
    .filter((attribute) => isSet(attribute.getTags()['notNull']))
    .map((attribute) => attribute.attname)
}

/** The only thing `collect.ts` asks of a connection, over a PostGraphile client. */
function runQueryOn(client: {
  query<Row>(spec: { text: string; values?: unknown[] }): Promise<{ rows: readonly Row[] }>
}): RunQuery {
  return async <Row>(text: string, values?: unknown[]) => {
    const result = await client.query<Row>({ text, values })
    return result.rows
  }
}

/**
 * Whether this service names a connection of its own for the statements that need more
 * rights than the surface has: the `EXPLAIN` of a materialized view's defining query and
 * of a view the role receives only from a function. PostGraphile calls the setting
 * `superuserConnectionString`, but no superuser is wanted here; what the role needs is in
 * README, "Which views are read" — ordinarily the views' owner has it.
 *
 * The question has to be asked of the settings rather than of
 * `withSuperuserPgClientFromPgService`, which falls back to the ordinary connection
 * when nothing is configured. Taking that fall-back would plan the defining query as
 * the surface's own role and report the permission error it raises as if it were the
 * materialized view's answer.
 */
function namesPrivilegedConnection(pgService: { adaptorSettings?: unknown }): boolean {
  const settings = pgService.adaptorSettings
  if (typeof settings !== 'object' || settings === null) return false
  const named = settings as Record<string, unknown>
  return Boolean(
    named['superuserPool'] ?? named['superuserPoolClient'] ?? named['superuserConnectionString']
  )
}

export function PgViewConstraintsPlugin(
  options: ViewConstraintsOptions = {}
): GraphileConfig.Plugin {
  const declare = options.declare ?? true
  const deriveUnique = options.deriveUnique ?? true
  const indexes = options.indexes ?? false
  // The index-backed answers are read by two other gather hooks below. They are the
  // same answer the report carries, by service and by `schema.view`, and only a plain
  // view's columns are opened: a materialized view has its own indexes, which
  // `PgIndexBehaviorsPlugin` already reads.
  const indexState = new Map<
    string,
    {
      schemas: Set<string>
      catalog: ReadonlyMap<string, CatalogRelation>
      views: Map<string, ViewDerivation>
    }
  >()
  const applyIndexes = indexes && declare
  return {
    name: 'PgViewConstraintsPlugin',
    version: '0.1.0',
    description:
      "Derives a view's foreign keys, primary key, unique keys and non-null columns " +
      "from the planner's account of where its columns come from, confirmed against " +
      'pg_constraint, pg_index and pg_attribute, and states them as the smart tags ' +
      "PgFakeConstraintsPlugin already understands; and leads a view's or a " +
      "table's foreign key to the projection of the surface keyed by the key it references.",
    after: ['smart-tags'],
    before: ['PgFakeConstraintsPlugin'],
    gather: {
      hooks: {
        async pgIntrospection_introspection(info, event) {
          const { withPgClientFromPgService, withSuperuserPgClientFromPgService } =
            info.lib.dataplanPg
          const { introspection, serviceName } = event
          const pgServices = info.resolvedPreset.pgServices as
            readonly GraphileConfig.PgServiceConfiguration[] | undefined
          const pgService = pgServices?.find((service) => service.name === serviceName)
          if (!pgService) return
          const schemas = pgService.schemas ?? []
          if (schemas.length === 0) return

          const classOf = (schema: string, relation: string) =>
            introspection.classes.find(
              (candidate) =>
                candidate.relname === relation && candidate.getNamespace()?.nspname === schema
            )

          // A view the surface publishes as an enumeration rather than as an object.
          // `PgEnumTablesPlugin` turns a column referencing one into that enum, so a
          // relation led there would retype a published field rather than lead
          // anywhere; the tag lives in the smart tags, not in the catalog, which is
          // why the question is answered here and handed down.
          const publishedAsEnumeration = (schema: string, view: string): boolean => {
            const tag = classOf(schema, view)?.getTagsAndDescription().tags['enum']
            return tag === true || typeof tag === 'string'
          }

          // The `@primaryKey` a human wrote on a view. Handed down for the same
          // reason: it lives in the smart tags and it is the key the view is
          // published under, because the derived one is declared below only where
          // the view states none. A relation may only point at the key that reaches
          // the schema. Presence is what matters, so a tag that is there and is not a
          // string — `@primaryKey` with no value — names no columns and matches no
          // derived key, exactly as it declares none below.
          const declaredRowIdentity = (schema: string, view: string): string | null => {
            const tag = classOf(schema, view)?.getTagsAndDescription().tags['primaryKey']
            if (tag === undefined) return null
            return typeof tag === 'string' ? tag : ''
          }

          const pgSettings = pgService.pgSettingsForIntrospection ?? null
          const collected = await withPgClientFromPgService(
            pgService,
            pgSettings,
            async (client) => {
              const query = runQueryOn(client)
              if (!namesPrivilegedConnection(pgService)) {
                return collectViewConstraints(
                  query,
                  [...schemas],
                  null,
                  publishedAsEnumeration,
                  declaredRowIdentity,
                  deriveUnique,
                  indexes
                )
              }
              return withSuperuserPgClientFromPgService(pgService, pgSettings, (privilegedClient) =>
                collectViewConstraints(
                  query,
                  [...schemas],
                  runQueryOn(privilegedClient),
                  publishedAsEnumeration,
                  declaredRowIdentity,
                  deriveUnique,
                  indexes
                )
              )
            }
          )

          if (indexes) {
            indexState.set(serviceName, {
              schemas: new Set(schemas),
              catalog: collected.catalog,
              views: new Map(
                collected.derivations.map(
                  (derived) => [`${derived.schema}.${derived.view}`, derived] as const
                )
              )
            })
          }

          const views: ViewConstraintsComparison[] = []
          for (const derived of collected.derivations) {
            const pgClass = introspection.classes.find(
              (candidate) =>
                candidate.relname === derived.view &&
                candidate.getNamespace()?.nspname === derived.schema
            )
            if (!pgClass) continue
            const tags = pgClass.getTagsAndDescription().tags
            // What a human wrote is read here, before this instance declares anything on
            // the view below: the report's hand-written side must not count a derived
            // tag as a hand tag. Every `declared*` value is a copy, not the tag object.
            views.push({
              derived,
              declaredForeignKeys: asStringArray(tags['foreignKey']),
              declaredPrimaryKey:
                typeof tags['primaryKey'] === 'string' ? tags['primaryKey'] : null,
              declaredUnique: asStringArray(tags['unique']),
              declaredNotNullColumns: declaredNotNullColumnsOf(pgClass)
            })
            if (!declare) continue
            for (const column of derived.notNullColumns) {
              const attribute = pgClass.getAttribute({ name: column })
              if (attribute) attribute.getTagsAndDescription().tags['notNull'] = true
            }
            const backing = new Map(
              derived.foreignKeys.map(
                (foreignKey) =>
                  [
                    foreignKeyReference(foreignKey.tag),
                    backedByTail(foreignKey, derived.reach, collected.catalog)
                  ] as const
              )
            )
            // A hand tag for a derived reference keeps its own words and gains the
            // backing the derivation found, unless it states one itself.
            const handDeclared = asStringArray(tags['foreignKey'])
            const handBacked = handDeclared.map((tag) => {
              const tail = backing.get(foreignKeyReference(tag)) ?? ''
              return tail === '' || statesBacking(tag) ? tag : `${tag}${tail}`
            })
            const alreadyDeclared = new Set(handDeclared.map(foreignKeyReference))
            const toDeclare = derived.foreignKeys
              .filter((foreignKey) => !alreadyDeclared.has(foreignKeyReference(foreignKey.tag)))
              .map(
                (foreignKey) =>
                  `${foreignKey.tag}${backedByTail(foreignKey, derived.reach, collected.catalog)}`
              )
            const handChanged = handBacked.some((tag, index) => tag !== handDeclared[index])
            if (toDeclare.length > 0 || handChanged) {
              tags['foreignKey'] = [...handBacked, ...toDeclare]
            }
            if (derived.primaryKey && tags['primaryKey'] === undefined) {
              tags['primaryKey'] = derived.primaryKey.tag
            }
            if (derived.unique && tags['unique'] === undefined) {
              tags['unique'] = derived.unique.tag
            }
          }

          // A table's foreign keys led to a projection are declared the way a view's
          // are, and on the same terms: a reference the table already states by hand is
          // not stated a second time.
          const tables: TableConstraintsComparison[] = []
          for (const derived of collected.tables) {
            const pgClass = classOf(derived.schema, derived.table)
            if (!pgClass) continue
            const tags = pgClass.getTagsAndDescription().tags
            // Read before the declaring below, as a view's are.
            tables.push({ derived, declaredForeignKeys: asStringArray(tags['foreignKey']) })
            if (!declare) continue
            const alreadyDeclared = new Set(
              asStringArray(tags['foreignKey']).map(foreignKeyReference)
            )
            const toDeclare = derived.foreignKeys
              .map((foreignKey) => foreignKey.tag)
              .filter((tag) => !alreadyDeclared.has(foreignKeyReference(tag)))
            if (toDeclare.length > 0) {
              tags['foreignKey'] = [...asStringArray(tags['foreignKey']), ...toDeclare]
            }
          }

          const examined = new Set(
            collected.derivations.map((derived) => `${derived.schema}.${derived.view}`)
          )
          const examinedTables = new Set(
            collected.tables.map((derived) => `${derived.schema}.${derived.table}`)
          )
          const refused = new Map([
            ...collected.failures.map(
              (failure) => [`${failure.schema}.${failure.view}`, failure.error] as const
            ),
            ...collected.skipped.map(
              (skip) => [`${skip.schema}.${skip.view}`, skip.reason] as const
            )
          ])
          const unexamined: UnexaminedDeclaration[] = []
          for (const pgClass of introspection.classes) {
            const namespace = pgClass.getNamespace()?.nspname
            if (!namespace || !schemas.includes(namespace)) continue
            if (examined.has(`${namespace}.${pgClass.relname}`)) continue
            const tags = pgClass.getTags()
            // A table's `@foreignKey` tags are compared beside what it led, above.
            const declaredForeignKeys = examinedTables.has(`${namespace}.${pgClass.relname}`)
              ? []
              : asStringArray(tags['foreignKey'])
            const declaredPrimaryKey =
              typeof tags['primaryKey'] === 'string' ? tags['primaryKey'] : null
            const declaredNotNullColumns = declaredNotNullColumnsOf(pgClass)
            if (
              declaredForeignKeys.length === 0 &&
              declaredPrimaryKey === null &&
              declaredNotNullColumns.length === 0
            ) {
              continue
            }
            unexamined.push({
              schema: namespace,
              relation: pgClass.relname,
              relkind: pgClass.relkind,
              reason:
                refused.get(`${namespace}.${pgClass.relname}`) ??
                (pgClass.relkind === 'v'
                  ? // The collector asks for a view's whole select list and skips a view
                    // no column of which this role may read and no function of the
                    // surface this role may execute returns; a refusal on a view it did
                    // ask about would have arrived as a failure above.
                    'no column of it is readable by this role, and no function of the ' +
                    'surface this role may execute returns its rows'
                  : 'not a view or materialized view'),
              declaredForeignKeys,
              declaredPrimaryKey,
              declaredNotNullColumns
            })
          }

          await options.report?.({
            serviceName,
            schemas: [...schemas],
            views,
            tables,
            unexamined,
            failures: collected.failures,
            skipped: collected.skipped,
            shadowedNames: collected.shadowedNames,
            indexes
          })
        },
        // The codec of a plain view's column is what `PgIndexBehaviorsPlugin`'s behavior
        // callback reads. Its own gather hook gives a view the benefit of the doubt; this
        // one closes the column unless the derivation proved it. A column another plugin
        // has already answered is left alone.
        pgCodecs_attribute(_info, event) {
          if (!applyIndexes) return
          const state = indexState.get(event.serviceName)
          if (!state) return
          const pgClass = event.pgAttribute.getClass()
          if (!pgClass || pgClass.relkind !== 'v') return
          const namespace = pgClass.getNamespace()?.nspname
          if (!namespace || !state.schemas.has(namespace)) return
          const derived = state.views.get(`${namespace}.${pgClass.relname}`)
          const answer =
            derived?.indexBacked?.find((entry) => entry.column === event.pgAttribute.attname)
              ?.indexed === true
          const extensions =
            event.attribute.extensions ?? (event.attribute.extensions = Object.create(null))
          if (!('isIndexed' in extensions)) {
            extensions.isIndexed = answer
          }
        },
        // The backward relation of a foreign key whose referencing side is a view is
        // one-to-many only if the referencing view's columns proxy one indexed base
        // relation — the table test `PgIndexBehaviorsPlugin` applies to a real foreign
        // key and skips for a `FAKE_` constraint.
        pgRelations_relation(_info, event) {
          if (!applyIndexes) return
          const { relation, pgConstraint, serviceName } = event
          if (!relation.isReferencee) return
          const state = indexState.get(serviceName)
          if (!state) return
          const referencing = pgConstraint.getClass()
          if (referencing?.relkind !== 'v') return
          const namespace = referencing.getNamespace()?.nspname
          if (!namespace || !state.schemas.has(namespace)) return
          const derived = state.views.get(`${namespace}.${referencing.relname}`)
          const columns = (pgConstraint.getAttributes() ?? []).map((attribute) => attribute.attname)
          if (derived && relationIndexBacked(derived, columns, state.catalog)) return
          const extensions = relation.extensions ?? (relation.extensions = Object.create(null))
          if (!('isIndexed' in extensions)) extensions.isIndexed = false
        }
      }
    }
  }
}
