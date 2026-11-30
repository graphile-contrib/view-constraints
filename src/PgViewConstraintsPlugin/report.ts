// Renders what `PgViewConstraintsPlugin` derives beside what a service's views
// declare by hand, from the report an instance of the plugin hands over.
//
// The comparison runs inside a real `makeSchema`, so the hand-written side is the
// merged smart tags PostGraphile itself sees — tag plugins and SQL `COMMENT`s alike —
// rather than a second reading of whatever wrote them.

import type {} from 'postgraphile'
import { foreignKeyReference, PgViewConstraintsPlugin } from './index.ts'
import type { ViewConstraintsReport } from './index.ts'
import { COLUMN_REFUSALS, PLAN_REFUSALS } from './plan-origins.ts'
import type { ColumnRefusal, PlanRefusal } from './plan-origins.ts'
import { RELATION_REFUSALS, TARGET_REFUSALS } from './derive.ts'
import type { RelationRefusal, TargetRefusal, ViewReach } from './derive.ts'

type Refusal = PlanRefusal | ColumnRefusal | TargetRefusal | RelationRefusal

/**
 * `preset` with its `PgViewConstraintsPlugin` replaced by a reporting instance: one that
 * declares what it derives, as the plugin does by default, and hands its report to
 * `onReport`.
 *
 * It declares because the schema the report is built from needs the derived keys. A
 * schema in which something stands on a view's derived key — a relational `@interface`
 * whose variant is a view, a reference to a view — cannot be built without the tags that
 * declare it, and a build that throws has nothing to report on.
 *
 * The instance runs with its own options, not the consumer's: `declare` on,
 * `indexes: true` and `deriveUnique` at its default. Its schema is the consumer's where
 * the consumer's options are the same, and differs where they are not. A consumer without
 * `indexes` publishes the filter and order of every view column, and the reporting build
 * withholds them from a view column no index backs; a consumer with `deriveUnique: false`
 * publishes no row lookup by a derived `@unique`, and the reporting build does.
 *
 * The comparison is still a derivation against the tags a human wrote: the instance
 * reads a relation's hand-written tags before it declares anything on that relation, so a
 * tag it derived is never counted as a hand tag.
 */
export function reportingPreset(
  preset: GraphileConfig.Preset,
  onReport: (report: ViewConstraintsReport) => void
): GraphileConfig.Preset {
  return {
    ...preset,
    plugins: [
      ...(preset.plugins ?? []).filter((plugin) => plugin.name !== 'PgViewConstraintsPlugin'),
      PgViewConstraintsPlugin({ report: onReport, indexes: true })
    ]
  }
}

/** What a view's heading adds after its name, by how the view is on the surface. */
const REACH_MARK: Record<ViewReach, string> = {
  selectable: '',
  returned: '  (returned by a function)',
  stored: '  (materialized)'
}

function tail(tag: string): string {
  const [, ...rest] = tag.split('|')
  return rest.join('|')
}

/**
 * Why a view has no index answer of its own: a materialized view is owned by
 * `PgIndexBehaviorsPlugin`, a plan refusal or a stored tree not read leaves the
 * derivation with nothing to say, and anything else is the closed default.
 */
function indexNotDerivedReason(derived: ViewConstraintsReport['views'][number]['derived']): string {
  if (derived.reach === 'stored')
    return 'materialized view: PgIndexBehaviorsPlugin owns its indexes'
  if (derived.planRefusal !== null) return `plan refused: ${derived.planRefusal}`
  if (derived.notes.some((note) => note.includes('stored rewrite tree'))) {
    return 'stored rewrite tree not read'
  }
  return 'not derived'
}

/** The `@notNull` tally of one surface, and the names behind its worrying third. */
interface NotNullTally {
  /** Hand-written `@notNull` the derivation confirms. */
  confirmed: number
  /** Derived where no hand tag stands. */
  derivedOnly: number
  /** Hand-written `@notNull` the derivation does not reach, `schema.view.column`. */
  handOnly: string[]
}

function renderService(
  title: string,
  report: ViewConstraintsReport,
  census: Map<Refusal, number>,
  line: (text?: string) => void
): NotNullTally {
  const tally: NotNullTally = { confirmed: 0, derivedOnly: 0, handOnly: [] }
  line(`\n════ ${title} (schemas: ${report.schemas.length})`)
  // The rules a user object has taken a spelling from stand down for every view, so a
  // surface that derives less than expected is read against this line rather than taken
  // for a surface with nothing to derive.
  line(
    report.shadowedNames.length === 0
      ? '  ~~ built-in spellings a user object has taken over: none'
      : `  ~~ built-in spellings a user object has taken over: ${report.shadowedNames.join(', ')} — the rules they carry stand down for every view`
  )
  for (const failure of report.failures) {
    line(
      `  !! ${failure.schema}.${failure.view} (${failure.reach}): EXPLAIN refused: ${failure.error}`
    )
  }
  for (const skip of report.skipped) {
    line(`  ?? ${skip.schema}.${skip.view} (${skip.reach}): not planned: ${skip.reason}`)
  }
  for (const view of report.views) {
    const { derived } = view
    const derivedKeys = new Map(
      derived.foreignKeys.map((foreignKey) => [foreignKeyReference(foreignKey.tag), foreignKey])
    )
    const declaredKeys = new Map(
      view.declaredForeignKeys.map((tag) => [foreignKeyReference(tag), tag])
    )
    const derivedNotNull = new Set(derived.notNullColumns)
    const declaredNotNull = new Set(view.declaredNotNullColumns)
    const showIndexes = report.indexes
    const interesting =
      derivedKeys.size > 0 ||
      declaredKeys.size > 0 ||
      derived.primaryKey !== null ||
      view.declaredPrimaryKey !== null ||
      derived.unique !== null ||
      view.declaredUnique.length > 0 ||
      derivedNotNull.size > 0 ||
      declaredNotNull.size > 0 ||
      showIndexes ||
      derived.origins === null
    if (!interesting) continue

    line(`\n  ── ${derived.schema}.${derived.view}${REACH_MARK[derived.reach]}`)
    if (derived.origins === null) {
      line('     plan: not readable positionally — nothing derived')
    }
    for (const [key, foreignKey] of derivedKeys) {
      const marker = declaredKeys.has(key) ? 'both  ' : 'DERIVED-ONLY'
      const via = foreignKey.via
        .map((entry) => `${entry.schema}.${entry.relation} ${entry.constraintName}`)
        .join(' + ')
      line(`     fk ${marker} ${foreignKey.tag}   [via ${via}]`)
      const declared = declaredKeys.get(key)
      if (declared && tail(declared)) line(`        hand tail: |${tail(declared)}`)
    }
    for (const [key, tag] of declaredKeys) {
      if (derivedKeys.has(key)) continue
      line(`     fk HAND-ONLY   ${tag}`)
    }
    const derivedPk = derived.primaryKey
    if (derivedPk) {
      const same = view.declaredPrimaryKey === derivedPk.tag
      line(
        `     pk ${same ? 'both  ' : 'DERIVED-ONLY'} ${derivedPk.tag}   [${derivedPk.via ? `via ${derivedPk.via.schema}.${derivedPk.via.relation} ${derivedPk.via.constraintName}` : 'made by the plan'}]`
      )
    }
    if (view.declaredPrimaryKey && view.declaredPrimaryKey !== derivedPk?.tag) {
      line(`     pk HAND-ONLY   ${view.declaredPrimaryKey}`)
    }
    // A `@unique` is the key a `@primaryKey` could not be: proven unique, but with a
    // column that may be NULL. It is compared to what the view declares by hand the
    // way a foreign key is — the reference, not the `|@fieldName` tail.
    const derivedUnique = derived.unique
    if (derivedUnique) {
      line(
        `     unique DERIVED-ONLY ${derivedUnique.tag}   [${derivedUnique.via ? `via ${derivedUnique.via.schema}.${derivedUnique.via.relation} ${derivedUnique.via.constraintName}` : 'made by the plan'}]`
      )
    }
    for (const tag of view.declaredUnique) {
      if (derivedUnique && foreignKeyReference(tag) === foreignKeyReference(derivedUnique.tag)) {
        continue
      }
      line(`     unique HAND-ONLY   ${tag}`)
    }
    // The three ways a column's non-nullness can stand. The third is the one to read:
    // either the derivation is too weak to see what the author saw, or the hand tag
    // promises a non-nullness the structure does not give.
    const both = [...declaredNotNull].filter((column) => derivedNotNull.has(column))
    const derivedOnly = [...derivedNotNull].filter((column) => !declaredNotNull.has(column))
    const handOnly = [...declaredNotNull].filter((column) => !derivedNotNull.has(column))
    tally.confirmed += both.length
    tally.derivedOnly += derivedOnly.length
    if (both.length > 0) line(`     nn both         ${both.join(', ')}`)
    if (derivedOnly.length > 0) line(`     nn DERIVED-ONLY ${derivedOnly.join(', ')}`)
    if (handOnly.length > 0) {
      line(`     nn HAND-ONLY    ${handOnly.join(', ')}`)
      for (const column of handOnly) {
        tally.handOnly.push(`${derived.schema}.${derived.view}.${column}`)
      }
    }
    // The index-backed columns are the ones whose filter and order behaviors a
    // `PgIndexBehaviorsPlugin` instance leaves in place; every other column names the
    // condition that kept it closed. A view whose answer could not be derived is not
    // silent: its columns carry `isIndexed = false`, and each says so with the reason.
    if (showIndexes) {
      if (derived.indexBacked !== null) {
        const indexed = derived.indexBacked
          .filter((entry) => entry.indexed)
          .map((entry) => entry.column)
        if (indexed.length > 0) line(`     idx INDEXED      ${indexed.join(', ')}`)
        for (const entry of derived.indexBacked) {
          if (entry.indexed) continue
          line(`     idx no           ${entry.column}: ${entry.reason ?? 'not derived'}`)
        }
      } else {
        const why = indexNotDerivedReason(derived)
        for (const column of derived.columns) {
          line(`     idx no           ${column}: not-derived (${why})`)
        }
      }
    }
    for (const note of derived.notes) line(`     note: ${note}`)
  }
  // A table is read for its foreign keys led to a projection and nothing else, so only
  // a table that led one, declined one or states a `@foreignKey` by hand is shown.
  for (const table of report.tables) {
    const { derived } = table
    const derivedKeys = new Map(
      derived.foreignKeys.map((foreignKey) => [foreignKeyReference(foreignKey.tag), foreignKey])
    )
    const declaredKeys = new Map(
      table.declaredForeignKeys.map((tag) => [foreignKeyReference(tag), tag])
    )
    if (derivedKeys.size === 0 && declaredKeys.size === 0 && derived.notes.length === 0) continue
    line(`\n  ── ${derived.schema}.${derived.table}  (table)`)
    for (const [key, foreignKey] of derivedKeys) {
      const marker = declaredKeys.has(key) ? 'both  ' : 'DERIVED-ONLY'
      const via = foreignKey.via
        .map((entry) => `${entry.schema}.${entry.relation} ${entry.constraintName}`)
        .join(' + ')
      line(`     fk ${marker} ${foreignKey.tag}   [via ${via}]`)
      const declared = declaredKeys.get(key)
      if (declared && tail(declared)) line(`        hand tail: |${tail(declared)}`)
    }
    for (const [key, tag] of declaredKeys) {
      if (derivedKeys.has(key)) continue
      line(`     fk HAND-ONLY   ${tag}`)
    }
    for (const note of derived.notes) line(`     note: ${note}`)
  }
  for (const declaration of report.unexamined) {
    line(
      `\n  ── ${declaration.schema}.${declaration.relation}  (relkind ${declaration.relkind}, never examined: ${declaration.reason})`
    )
    for (const tag of declaration.declaredForeignKeys) line(`     fk HAND-ONLY   ${tag}`)
    if (declaration.declaredPrimaryKey) {
      line(`     pk HAND-ONLY   ${declaration.declaredPrimaryKey}`)
    }
    if (declaration.declaredNotNullColumns.length > 0) {
      line(`     nn HAND-ONLY    ${declaration.declaredNotNullColumns.join(', ')}`)
      for (const column of declaration.declaredNotNullColumns) {
        tally.handOnly.push(`${declaration.schema}.${declaration.relation}.${column}`)
      }
    }
  }
  // The census: every relation this surface asked about, said out loud whether it is
  // interesting or not. "Nothing was derived" and "nothing was looked at" are
  // different answers, and a view that derives nothing has to say which of the closed
  // list of refusals it is.
  line('\n  ── census')
  for (const view of report.views) {
    const { derived } = view
    const kind = derived.reach === 'stored' ? 'm' : 'v'
    const refused =
      derived.planRefusal ??
      [...new Set(derived.columnRefusals.filter((refusal) => refusal !== null))].sort().join(' + ')
    // A relation the catalog authorises and this reader did not lead to a projection
    // is the third category of the closed list, and belongs in this line and in the
    // tally below beside the other two.
    const declined = [...new Set(derived.declinedViewTargets.map((target) => target.refusal))]
      .sort()
      .join(' + ')
    // A column that reaches a relation and is led to no key of it is the fourth category:
    // "no relation could be proved" beside "nothing to prove".
    const unrelated = [...new Set(derived.relationRefusals.filter((refusal) => refusal !== null))]
      .sort()
      .join(' + ')
    const got =
      `${derived.foreignKeys.length} fk` +
      `${derived.primaryKey ? ', pk' : ''}` +
      `${derived.unique ? ', unique' : ''}` +
      `, ${derived.notNullColumns.length} nn`
    const read = derived.origins?.filter((sources) => sources !== null).length ?? 0
    line(
      `     ${derived.schema}.${derived.view} [${kind}] ${read}/${derived.columns.length} columns read` +
        ` — ${got}${refused ? ` — refused: ${refused}` : ''}` +
        `${declined ? ` — declined: ${declined}` : ''}` +
        `${unrelated ? ` — no relation: ${unrelated}` : ''}`
    )
    for (const refusal of derived.columnRefusals) {
      if (refusal) census.set(refusal, (census.get(refusal) ?? 0) + 1)
    }
    for (const refusal of derived.relationRefusals) {
      if (refusal) census.set(refusal, (census.get(refusal) ?? 0) + 1)
    }
    if (derived.planRefusal) {
      census.set(derived.planRefusal, (census.get(derived.planRefusal) ?? 0) + 1)
    }
    for (const target of derived.declinedViewTargets) {
      census.set(target.refusal, (census.get(target.refusal) ?? 0) + 1)
    }
  }
  for (const table of report.tables) {
    const { derived } = table
    if (derived.foreignKeys.length === 0 && derived.declinedViewTargets.length === 0) continue
    const declined = [...new Set(derived.declinedViewTargets.map((target) => target.refusal))]
      .sort()
      .join(' + ')
    line(
      `     ${derived.schema}.${derived.table} [table] — ${derived.foreignKeys.length} fk led` +
        `${declined ? ` — declined: ${declined}` : ''}`
    )
    for (const target of derived.declinedViewTargets) {
      census.set(target.refusal, (census.get(target.refusal) ?? 0) + 1)
    }
  }
  for (const failure of report.failures) {
    line(`     ${failure.schema}.${failure.view} [${failure.reach}] — EXPLAIN refused`)
  }
  for (const skip of report.skipped) {
    line(`     ${skip.schema}.${skip.view} [${skip.reach}] — not planned`)
  }
  for (const declaration of report.unexamined) {
    line(
      `     ${declaration.schema}.${declaration.relation} [${declaration.relkind}] — ${declaration.reason}`
    )
  }

  line(
    `\n  ── notNull: ${tally.confirmed} hand tags confirmed, ` +
      `${tally.derivedOnly} derived where no hand tag stands, ` +
      `${tally.handOnly.length} hand-only`
  )
  for (const column of tally.handOnly) line(`     hand-only: ${column}`)
  return tally
}

/**
 * Renders the reports of any number of services, then the totals over all of them:
 * the `@notNull` tally and the census of the closed lists of refusals — each of them,
 * including the ones no service takes, which carry their case in the lab instead.
 */
export class ViewConstraintsReportRenderer {
  private readonly census = new Map<Refusal, number>()
  private confirmed = 0
  private derivedOnly = 0
  private readonly handOnly = new Set<string>()

  /** The lines for one service. */
  service(title: string, report: ViewConstraintsReport): string[] {
    const lines: string[] = []
    const tally = renderService(title, report, this.census, (text = '') => lines.push(text))
    this.confirmed += tally.confirmed
    this.derivedOnly += tally.derivedOnly
    for (const column of tally.handOnly) this.handOnly.add(column)
    return lines
  }

  /** The lines over every service rendered so far. */
  totals(): string[] {
    const lines = [
      `\n════ notNull across every service: ${this.confirmed} hand tags confirmed, ` +
        `${this.derivedOnly} derived where no hand tag stands, ` +
        `${this.handOnly.size} distinct hand-only columns`
    ]
    for (const column of [...this.handOnly].sort()) lines.push(`  hand-only: ${column}`)
    lines.push('\n════ why something was not derived, over every service')
    for (const refusal of [
      ...Object.keys(PLAN_REFUSALS),
      ...Object.keys(COLUMN_REFUSALS),
      ...Object.keys(TARGET_REFUSALS),
      ...Object.keys(RELATION_REFUSALS)
    ] as Refusal[]) {
      lines.push(`  ${String(this.census.get(refusal) ?? 0).padStart(5)}  ${refusal}`)
    }
    return lines
  }
}
