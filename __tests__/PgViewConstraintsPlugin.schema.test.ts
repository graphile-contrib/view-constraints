// The parts meet only in a real schema build: the derivation's `indexBacked` answer,
// the codec extensions this plugin writes, `PgIndexBehaviorsPlugin`'s behavior callback
// and the backward-relation mark; and the derived keys a schema needs to build at all,
// which `reportingPreset`'s reporting instance has to declare. That build needs a live
// PostgreSQL, so this file is run by `yarn test:lab` in the CI `lab` job (PostgreSQL
// 15-18) and is not part of `yarn test`: a job without a server would otherwise report
// a skipped test, which is not a green result.

import assert from 'node:assert/strict'
import process from 'node:process'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { isEnumType, isInputObjectType, isInterfaceType, isObjectType, printSchema } from 'graphql'
import type { GraphQLSchema } from 'graphql'
import pg from 'pg'
import { makeSchema } from 'postgraphile'
import { defaultPreset as graphileBuildPreset } from 'graphile-build'
import { defaultPreset as graphileBuildPgPreset } from 'graphile-build-pg'
import { makePgService } from '@dataplan/pg/adaptors/pg'
import { PgViewConstraintsPlugin } from '../src/PgViewConstraintsPlugin/index.ts'
import type { ViewConstraintsReport } from '../src/PgViewConstraintsPlugin/index.ts'
import {
  reportingPreset,
  ViewConstraintsReportRenderer
} from '../src/PgViewConstraintsPlugin/report.ts'

/**
 * Creates `database`, runs `setup` in it, and hands `run` a PostGraphile service over
 * it; the database is dropped afterwards, whatever `run` did. With `role`, the role is
 * created (with login) before `setup` runs, so `setup` can grant to it; the service then
 * connects as that role and names the setup's own user as its privileged connection, and
 * the role is dropped with the database.
 */
async function withLabDatabase(
  database: string,
  schema: string,
  setup: string,
  run: (service: ReturnType<typeof makePgService>) => Promise<void>,
  role?: string
): Promise<void> {
  const host = process.env['PGHOST'] ?? '127.0.0.1'
  const port = process.env['PGPORT'] ?? '5432'
  const user = process.env['PGUSER'] ?? 'postgres'
  const adminDatabase = process.env['PGDATABASE'] ?? 'postgres'
  const adminUrl = `postgres://${user}@${host}:${port}/${adminDatabase}`
  const labUrl = `postgres://${user}@${host}:${port}/${database}`
  const admin = new pg.Client({ connectionString: adminUrl })
  await admin.connect()
  let service: ReturnType<typeof makePgService> | undefined
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
    if (role !== undefined) {
      await admin.query(`DROP ROLE IF EXISTS ${role}`)
      await admin.query(`CREATE ROLE ${role} LOGIN`)
    }
    await admin.query(`CREATE DATABASE ${database}`)
    const lab = new pg.Client({ connectionString: labUrl })
    await lab.connect()
    try {
      await lab.query(setup)
    } finally {
      await lab.end()
    }
    service =
      role === undefined
        ? makePgService({ connectionString: labUrl, schemas: [schema] })
        : makePgService({
            connectionString: `postgres://${role}@${host}:${port}/${database}`,
            superuserConnectionString: labUrl,
            schemas: [schema]
          })
    await run(service)
  } finally {
    await service?.release?.()
    await backendsGone(admin, database)
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => undefined)
    if (role !== undefined) await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined)
    await admin.end()
  }
}

/**
 * `release()` returns when the pool has sent its goodbyes, not when the server has reaped
 * the backends; `DROP DATABASE … WITH (FORCE)` would then terminate them under a client
 * that logs the termination as an error. Waits (for two seconds at most) until none is left.
 */
async function backendsGone(admin: pg.Client, database: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { rowCount } = await admin.query('select 1 from pg_stat_activity where datname = $1', [
      database
    ])
    if (rowCount === 0) return
    await sleep(20)
  }
}

test('a built schema withholds filter and order on an unbacked view column', async () => {
  await withLabDatabase(
    'view_constraints_hook',
    'hook_lab',
    `
      create schema hook_lab;
      create table hook_lab.target (id bigint primary key, title text not null);
      create table hook_lab.ref (
        id bigint primary key,
        target_id bigint not null references hook_lab.target(id),
        unindexed_id bigint not null references hook_lab.target(id),
        payload text not null
      );
      create index ref_target_id_idx on hook_lab.ref (target_id);
      create view hook_lab.v_hook as
        select target_id, unindexed_id, payload from hook_lab.ref;
    `,
    async (service) => {
      const { schema } = await makeSchema({
        extends: [graphileBuildPreset, graphileBuildPgPreset],
        pgServices: [service],
        plugins: [PgViewConstraintsPlugin({ indexes: true })]
      })
      const fields = (name: string): string[] => {
        const type = schema.getType(name)
        assert.ok(type, name)
        return Object.keys((type as { getFields(): Record<string, unknown> }).getFields())
      }
      const values = (name: string): string[] => {
        const type = schema.getType(name)
        assert.ok(type, name)
        const getValues = (type as { getValues?(): { name: string }[] }).getValues
        return (getValues?.call(type) ?? []).map((value) => value.name)
      }
      // The indexed view column is filterable and sortable; the columns with no index are
      // in neither input.
      assert.ok(fields('VHookCondition').includes('targetId'))
      assert.ok(!fields('VHookCondition').includes('unindexedId'))
      assert.ok(!fields('VHookCondition').includes('payload'))
      assert.ok(values('VHookOrderBy').includes('TARGET_ID_ASC'))
      assert.ok(!values('VHookOrderBy').includes('UNINDEXED_ID_ASC'))
      assert.ok(!values('VHookOrderBy').includes('PAYLOAD_ASC'))
      // The backward relation through the indexed referencing column is present; the one
      // through the unindexed column has lost its list and connection behaviors.
      const targetFields = fields('Target')
      assert.ok(targetFields.includes('vHooksByTargetId'))
      assert.ok(!targetFields.includes('vHooksByUnindexedId'))
    }
  )
})

// A relational interface names its variants by `@type … references:`, and
// `PgPolymorphismPlugin` throws while the schema is built unless the referenced relation
// has a primary key and a foreign key to the root. A variant that is a view has neither
// until `PgViewConstraintsPlugin` declares what it derives, so the reporting instance
// that `reportingPreset` swaps in has to declare too: a schema that cannot be built has
// nothing to report on. The variant's own table lies in a schema the service does not
// publish, as a door's does, so the view is the only variant the surface has. A table of
// the surface (`bonus_note`) holds a real foreign key to that table, which the plugin
// leads to the view.
const REPORTING_FIXTURE = `
  create schema preset_lab;
  create schema preset_base;
  create table preset_lab.tx (id bigint primary key, kind_code text not null);
  create table preset_base.tx__kind__bonus (
    id bigint primary key references preset_lab.tx(id),
    amount bigint not null
  );
  create view preset_lab.v_tx__kind__bonus as
    select id, amount from preset_base.tx__kind__bonus;
  create table preset_lab.bonus_note (
    id bigint primary key,
    bonus_id bigint not null references preset_base.tx__kind__bonus(id)
  );
  comment on table preset_lab.tx is E'@interface mode:relational type:kind_code\\n@type bonus references:preset_lab.v_tx__kind__bonus';
  comment on column preset_lab.v_tx__kind__bonus.amount is '@notNull';
`

/** `Type.member` of every field, input field and enum value of the schema. */
function members(schema: GraphQLSchema): Set<string> {
  const names = new Set<string>()
  for (const type of Object.values(schema.getTypeMap())) {
    if (type.name.startsWith('__')) continue
    if (isObjectType(type) || isInterfaceType(type) || isInputObjectType(type)) {
      for (const name of Object.keys(type.getFields())) names.add(`${type.name}.${name}`)
    } else if (isEnumType(type)) {
      for (const value of type.getValues()) names.add(`${type.name}.${value.name}`)
    }
  }
  return names
}

/** What `left` has and `right` has not, sorted. */
function without(left: Set<string>, right: Set<string>): string[] {
  return [...left].filter((name) => !right.has(name)).sort()
}

test('reportingPreset builds the schema of a consumer with its options and reports it without counting its own tags', async () => {
  await withLabDatabase(
    'view_constraints_preset',
    'preset_lab',
    REPORTING_FIXTURE,
    async (service) => {
      const preset = {
        extends: [graphileBuildPreset, graphileBuildPgPreset],
        pgServices: [service]
      }
      const consumer = { ...preset, plugins: [PgViewConstraintsPlugin({ indexes: true })] }

      // The fixture needs the derived keys: without them the schema cannot be built.
      await assert.rejects(
        makeSchema({
          ...preset,
          plugins: [PgViewConstraintsPlugin({ indexes: true, declare: false })]
        }),
        /missing primary key/
      )

      const built = await makeSchema(consumer)
      const reports: ViewConstraintsReport[] = []
      const reporting = await makeSchema(
        reportingPreset(consumer, (report) => {
          reports.push(report)
        })
      )
      assert.equal(printSchema(reporting.schema), printSchema(built.schema))
      const root = reporting.schema.getType('Tx')
      assert.ok(isInterfaceType(root), 'the root is published as an interface')
      assert.deepEqual(
        reporting.schema.getImplementations(root).objects.map((type) => type.name),
        ['VTxKindBonus']
      )

      // The tally compares the derivation to what a human wrote: the reporting instance
      // declares what it derives, and none of that is a hand tag. The view's first.
      assert.equal(reports.length, 1)
      const [reported] = reports
      assert.ok(reported)
      const view = reported.views.find((entry) => entry.derived.view === 'v_tx__kind__bonus')
      assert.ok(view)
      assert.equal(view.derived.primaryKey?.tag, 'id')
      assert.ok(
        view.derived.foreignKeys.some((key) => key.tag === '(id) references preset_lab.tx (id)')
      )
      assert.equal(view.declaredPrimaryKey, null)
      assert.deepEqual(view.declaredForeignKeys, [])
      assert.deepEqual(view.declaredUnique, [])
      assert.deepEqual(view.declaredNotNullColumns, ['amount'])
      assert.deepEqual([...view.derived.notNullColumns].sort(), ['amount', 'id'])
      const lines = new ViewConstraintsReportRenderer().service('lab', reported)
      for (const expected of ['     nn both         amount', '     nn DERIVED-ONLY id']) {
        assert.ok(lines.includes(expected), `${expected}\n${lines.join('\n')}`)
      }
      assert.ok(lines.some((line) => line.startsWith('     pk DERIVED-ONLY ')))
      assert.ok(lines.some((line) => line.startsWith('     fk DERIVED-ONLY ')))
      assert.ok(
        lines.some((line) => line.includes('1 hand tags confirmed, 1 derived where no hand tag'))
      )

      // The same for a table of the surface: the foreign key it is led to the view by is
      // the instance's, not a hand tag.
      const note = reported.tables.find((entry) => entry.derived.table === 'bonus_note')
      assert.ok(note)
      const led = '(bonus_id) references preset_lab.v_tx__kind__bonus (id)'
      assert.deepEqual(
        note.derived.foreignKeys.map((key) => key.tag),
        [led]
      )
      assert.deepEqual(note.declaredForeignKeys, [])
      const heading = lines.findIndex((line) => line.includes('preset_lab.bonus_note  (table)'))
      assert.ok(heading >= 0, lines.join('\n'))
      assert.ok(
        lines[heading + 1]?.startsWith(`     fk DERIVED-ONLY ${led}`),
        lines.slice(heading, heading + 3).join('\n')
      )
    }
  )
})

// The reporting instance runs with its own options. A consumer that does not derive
// indexes publishes the filter and order of every view column, and the reporting build
// withholds them from a view column no index backs: the README states that difference,
// and this is its size.
test('a consumer without indexes differs from the reporting build by the unindexed view columns', async () => {
  await withLabDatabase(
    'view_constraints_options',
    'preset_lab',
    REPORTING_FIXTURE,
    async (service) => {
      const consumer = {
        extends: [graphileBuildPreset, graphileBuildPgPreset],
        pgServices: [service],
        plugins: [PgViewConstraintsPlugin()]
      }
      const built = members((await makeSchema(consumer)).schema)
      const reporting = members((await makeSchema(reportingPreset(consumer, () => {}))).schema)
      // `amount` has no index; `id` is the primary key of the table the view reads.
      assert.deepEqual(without(built, reporting), [
        'VTxKindBonusCondition.amount',
        'VTxKindBonusOrderBy.AMOUNT_ASC',
        'VTxKindBonusOrderBy.AMOUNT_DESC'
      ])
      assert.deepEqual(without(reporting, built), [])
    }
  )
})

// The other option the reporting instance does not take from the consumer. A view whose
// only key is a nullable unique column has no row lookup unless its `@unique` is derived.
test('a consumer without deriveUnique differs from the reporting build by the lookups of a derived unique', async () => {
  await withLabDatabase(
    'view_constraints_unique',
    'unique_lab',
    `
      create schema unique_lab;
      create schema unique_base;
      create table unique_base.coded (code text unique, label text not null);
      create view unique_lab.v_coded as select code, label from unique_base.coded;
    `,
    async (service) => {
      const consumer = {
        extends: [graphileBuildPreset, graphileBuildPgPreset],
        pgServices: [service],
        plugins: [PgViewConstraintsPlugin({ deriveUnique: false, indexes: true })]
      }
      const built = members((await makeSchema(consumer)).schema)
      const reporting = members((await makeSchema(reportingPreset(consumer, () => {}))).schema)
      assert.deepEqual(without(built, reporting), [])
      assert.ok(
        without(reporting, built).includes('Query.vCodedByCode'),
        without(reporting, built).join('\n')
      )
    }
  )
})

// A relation led from real foreign keys says which ones in its `@backedBy`, the tag a
// reader re-reads to know the target row exists. What reaches the schema is read off the
// relations `PgRelationsPlugin` registers, after `PgFakeConstraintsPlugin` turned the
// declared tags into constraints.
test('a relation led from real foreign keys carries @backedBy naming them', async () => {
  await withLabDatabase(
    'view_constraints_backed_by',
    'backed_lab',
    `
      create schema backed_lab;
      create table backed_lab.target (id bigint primary key);
      create table backed_lab.ref (
        id bigint primary key,
        target_id bigint not null references backed_lab.target(id)
      );
      create table backed_lab.other_ref (
        id bigint primary key,
        target_id bigint not null references backed_lab.target(id)
      );
      -- A derived relation over one real key.
      create view backed_lab.v_ref as select id, target_id from backed_lab.ref;
      -- A union: one key per branch.
      create view backed_lab.v_both as
        select target_id from backed_lab.ref
        union all select target_id from backed_lab.other_ref;
      -- The table's own primary key, carried: its relation is the base row's identity,
      -- no foreign key.
      create view backed_lab.v_target as select id from backed_lab.target;
      -- A hand tag for the derived reference, naming the field; and one stating its own
      -- backing, which is left as written.
      create view backed_lab.v_named as select id, target_id from backed_lab.ref;
      comment on view backed_lab.v_named is E'@foreignKey (target_id) references backed_lab.target (id)|@fieldName namedTarget';
      create view backed_lab.v_stated as select id, target_id from backed_lab.ref;
      comment on view backed_lab.v_stated is E'@foreignKey (target_id) references backed_lab.target (id)|@backedBy backed_lab.other_ref.other_ref_target_id_fkey';
    `,
    async (service) => {
      const backedBy = new Map<string, unknown>()
      const probe: GraphileConfig.Plugin = {
        name: 'BackedByProbe',
        version: '0.0.0',
        gather: {
          hooks: {
            pgRelations_relation(_info, event) {
              if (event.relation.isReferencee) return
              const target = event.pgConstraint.getForeignClass()?.relname
              backedBy.set(
                `${event.pgClass.relname}(${event.relation.localAttributes.join(',')})->${target}`,
                event.relation.extensions?.tags?.['backedBy']
              )
            }
          }
        }
      }
      await makeSchema({
        extends: [graphileBuildPreset, graphileBuildPgPreset],
        pgServices: [service],
        plugins: [PgViewConstraintsPlugin(), probe]
      })
      assert.equal(backedBy.get('v_ref(target_id)->target'), 'backed_lab.ref.ref_target_id_fkey')
      assert.equal(
        backedBy.get('v_both(target_id)->target'),
        'backed_lab.other_ref.other_ref_target_id_fkey, backed_lab.ref.ref_target_id_fkey'
      )
      assert.ok(backedBy.has('v_target(id)->target'), [...backedBy.keys()].join('\n'))
      assert.equal(backedBy.get('v_target(id)->target'), undefined)
      assert.equal(backedBy.get('v_named(target_id)->target'), 'backed_lab.ref.ref_target_id_fkey')
      assert.equal(
        backedBy.get('v_stated(target_id)->target'),
        'backed_lab.other_ref.other_ref_target_id_fkey'
      )
      // A real foreign key is no declared key and is given nothing.
      assert.equal(backedBy.get('ref(target_id)->target'), undefined)
    }
  )
})

// A relation stands on a base column's real foreign key in every shape that keeps the
// column a proxy — a join filtered by EXISTS and NOT EXISTS, a UNION ALL whose branches
// all reference the target, a GROUP BY key, and a grouping `WITH` query the plan leaves
// unread, which the stored trees trace through every plain view on the way — and it
// names the keys in `@backedBy`. Where a branch, an outer join or a materialized view
// could put a value the target does not hold in the column, no relation is led, and the
// derivation names why.
test('a relation is derived through EXISTS filters, a union, a grouping and plain views, and refused by name where it could be false', async () => {
  await withLabDatabase(
    'view_constraints_relations',
    'rel_lab',
    `
      create schema rel_lab;
      create table rel_lab.currency (code text primary key);
      create table rel_lab.region (code text primary key);
      create table rel_lab.route (
        id bigint primary key,
        cur_code text not null references rel_lab.currency(code),
        amount numeric not null
      );
      create table rel_lab.wallet (
        id bigint primary key,
        cur_code text not null references rel_lab.currency(code)
      );
      create table rel_lab.store (
        id bigint primary key,
        region_code text not null references rel_lab.region(code)
      );
      create table rel_lab.loose (id bigint primary key, cur_code text not null);
      create view rel_lab.v_live as select id, cur_code, amount from rel_lab.route where amount > 0;
      create view rel_lab.v_live_again as select id, cur_code, amount from rel_lab.v_live;
      create view rel_lab.v_wrapped as
        select id, upper(cur_code) as cur_code, amount from rel_lab.route;
      create materialized view rel_lab.m_route as select id, cur_code, amount from rel_lab.route;

      create view rel_lab.v_exists as
        select r.id, r.cur_code
        from rel_lab.route r join rel_lab.currency c on c.code = r.cur_code
        where exists (select 1 from rel_lab.wallet w where w.cur_code = r.cur_code)
          and not exists (select 1 from rel_lab.loose l where l.id = r.id);
      create view rel_lab.v_union as
        select cur_code from rel_lab.route union all select cur_code from rel_lab.wallet;
      create view rel_lab.v_grouped as
        select cur_code, count(*) as n from rel_lab.route group by cur_code;
      create view rel_lab.v_grouped_two_hops as
        with totals as (
          select cur_code, sum(amount) as total from rel_lab.v_live_again group by cur_code
        )
        select totals.cur_code, piece.n
        from totals cross join lateral unnest(array[totals.total]) piece(n);
      create view rel_lab.v_grouped_wrapped as
        with totals as (
          select cur_code, sum(amount) as total from rel_lab.v_wrapped group by cur_code
        )
        select totals.cur_code, piece.n
        from totals cross join lateral unnest(array[totals.total]) piece(n);
      create view rel_lab.v_grouped_materialized as
        with totals as (
          select cur_code, sum(amount) as total from rel_lab.m_route group by cur_code
        )
        select totals.cur_code, piece.n
        from totals cross join lateral unnest(array[totals.total]) piece(n);
      create view rel_lab.v_union_different as
        select cur_code as code from rel_lab.route
        union all select region_code from rel_lab.store;
      create view rel_lab.v_full_join as
        select cur_code from rel_lab.route full join rel_lab.loose using (cur_code);
    `,
    async (service) => {
      const backedBy = new Map<string, unknown>()
      const probe: GraphileConfig.Plugin = {
        name: 'RelationProbe',
        version: '0.0.0',
        gather: {
          hooks: {
            pgRelations_relation(_info, event) {
              if (event.relation.isReferencee) return
              const target = event.pgConstraint.getForeignClass()?.relname
              backedBy.set(
                `${event.pgClass.relname}(${event.relation.localAttributes.join(',')})->${target}`,
                event.relation.extensions?.tags?.['backedBy']
              )
            }
          }
        }
      }
      const reports: ViewConstraintsReport[] = []
      await makeSchema({
        extends: [graphileBuildPreset, graphileBuildPgPreset],
        pgServices: [service],
        plugins: [
          PgViewConstraintsPlugin({
            report: (report) => {
              reports.push(report)
            }
          }),
          probe
        ]
      })
      const route = 'rel_lab.route.route_cur_code_fkey'
      assert.equal(backedBy.get('v_exists(cur_code)->currency'), route)
      assert.equal(
        backedBy.get('v_union(cur_code)->currency'),
        `${route}, rel_lab.wallet.wallet_cur_code_fkey`
      )
      assert.equal(backedBy.get('v_grouped(cur_code)->currency'), route)
      assert.equal(backedBy.get('v_grouped_two_hops(cur_code)->currency'), route)

      const [report] = reports
      assert.ok(report)
      const derivedOf = (view: string) => {
        const derived = report.views.find((entry) => entry.derived.view === view)?.derived
        assert.ok(derived, view)
        return derived
      }
      const refusals = (view: string): Record<string, string> => {
        const derived = derivedOf(view)
        return Object.fromEntries(
          derived.relationRefusals.flatMap((refusal, index) =>
            refusal === null ? [] : [[derived.columns[index] ?? '?', refusal]]
          )
        )
      }
      const related = [...backedBy.keys()]
      for (const view of [
        'v_grouped_wrapped',
        'v_grouped_materialized',
        'v_union_different',
        'v_full_join'
      ]) {
        assert.ok(!related.some((key) => key.startsWith(`${view}(`)), `${view}: ${related}`)
      }
      assert.deepEqual(refusals('v_grouped_wrapped'), { cur_code: 'through-an-unfollowed-view' })
      assert.deepEqual(refusals('v_grouped_materialized'), {
        cur_code: 'through-a-materialized-view'
      })
      assert.deepEqual(refusals('v_union_different'), { code: 'union-branches-share-no-key' })
      // The merged column is no reference at all, and the plan's own refusal names it.
      assert.deepEqual(derivedOf('v_full_join').columnRefusals, ['not-a-column-reference'])
    }
  )
})

// A view's row type is on the surface without SELECT on the view when a function the role
// may execute returns it: the role reads the row only through that function. Such a view is
// derived as any plain view is, its plan taken on the privileged connection; a view the
// role neither reads nor is handed by an executable function of the surface's schemas
// stays out.
test('a view reached only through an executable function is derived, and one reached by neither is not', async () => {
  await withLabDatabase(
    'view_constraints_returned',
    'returned_lab',
    `
      create schema returned_lab;
      create schema returned_base;
      create table returned_base.room (id bigint primary key, code text not null unique);
      create table returned_base.participant (
        id bigint primary key,
        room_id bigint not null references returned_base.room(id)
      );
      create table returned_base.lobby (id bigint primary key);
      create table returned_base.vault (id bigint primary key);
      create table returned_base.sealed (id bigint primary key);
      create view returned_lab.room as select id, code from returned_base.room;
      create function returned_lab.room_by_code(p_code text) returns returned_lab.room
        language sql stable security definer
        as 'select * from returned_lab.room where code = p_code';
      create view returned_lab.lobby as select id from returned_base.lobby;
      create function returned_lab.open_lobbies() returns setof returned_lab.lobby
        language sql stable security definer as 'select * from returned_lab.lobby';
      create view returned_lab.participant as select id, room_id from returned_base.participant;
      -- Neither readable nor returned by a function of the surface: one schema the service
      -- does not introspect hands it out.
      create view returned_lab.vault as select id from returned_base.vault;
      create function returned_base.any_vault() returns returned_lab.vault
        language sql stable security definer as 'select * from returned_lab.vault limit 1';
      -- Returned by a function of the surface the role may not execute.
      create view returned_lab.sealed as select id from returned_base.sealed;
      create function returned_lab.sealed_one() returns returned_lab.sealed
        language sql stable security definer as 'select * from returned_lab.sealed limit 1';
      revoke execute on function returned_lab.sealed_one() from public;
      grant usage on schema returned_lab to returned_user;
      grant select on returned_lab.participant to returned_user;
    `,
    async (service) => {
      const reports: ViewConstraintsReport[] = []
      const { schema } = await makeSchema({
        extends: [graphileBuildPreset, graphileBuildPgPreset],
        pgServices: [service],
        plugins: [
          PgViewConstraintsPlugin({
            report: (report) => {
              reports.push(report)
            }
          })
        ]
      })
      const [report] = reports
      assert.ok(report)
      const derivedOf = (view: string) =>
        report.views.find((entry) => entry.derived.view === view)?.derived
      assert.deepEqual(report.failures, [])
      assert.deepEqual(report.skipped, [])
      assert.equal(derivedOf('room')?.primaryKey?.tag, 'id')
      assert.equal(derivedOf('lobby')?.primaryKey?.tag, 'id')
      assert.equal(derivedOf('participant')?.primaryKey?.tag, 'id')
      assert.ok(
        derivedOf('participant')?.foreignKeys.some(
          (key) => key.tag === '(room_id) references returned_lab.room (id)'
        ),
        JSON.stringify(derivedOf('participant')?.foreignKeys.map((key) => key.tag))
      )
      assert.equal(derivedOf('vault'), undefined)
      assert.equal(derivedOf('sealed'), undefined)

      const fields = (name: string): Record<string, { type: unknown }> => {
        const type = schema.getType(name)
        assert.ok(type && isObjectType(type), name)
        return type.getFields()
      }
      // The row a function returns is identified: its key is non-null.
      assert.equal(String(fields('Room')['rowId']?.type), 'BigInt!')
      assert.equal(String(fields('Lobby')['rowId']?.type), 'BigInt!')
      // The relation is declared both ways, and each side reaches the schema as the role's
      // permissions allow: the function-returned row leads to the children the role may read, while
      // `PgRBACPlugin` withholds the child's field to a row the role may not select.
      assert.ok('participantsByRoomId' in fields('Room'), Object.keys(fields('Room')).join())
      assert.ok(
        !('roomByRoomId' in fields('Participant')),
        Object.keys(fields('Participant')).join()
      )
    },
    'returned_user'
  )
})

// A readable view that is the one readable projection of a key keeps the relations led to
// it when a view returned by a function — one the role may not read — carries the same
// key: the returned view adds what the role reaches through the function and takes
// nothing the role already had.
test('a view returned by a function does not take the relation from the readable projection of the same key', async () => {
  await withLabDatabase(
    'view_constraints_returned_projection',
    'proj_lab',
    `
      create schema proj_lab;
      create table proj_lab.room (id bigint primary key, code text not null);
      create table proj_lab.booking (
        id bigint primary key,
        room_id bigint not null references proj_lab.room(id)
      );
      create view proj_lab.room_pub as select id, code from proj_lab.room;
      create view proj_lab.room_returned as select id from proj_lab.room;
      create function proj_lab.room_returned_by_id(p_id bigint) returns proj_lab.room_returned
        language sql stable security definer
        as 'select * from proj_lab.room_returned where id = p_id';
      grant usage on schema proj_lab to proj_user;
      grant select on proj_lab.booking, proj_lab.room_pub to proj_user;
    `,
    async (service) => {
      const reports: ViewConstraintsReport[] = []
      const { schema } = await makeSchema({
        extends: [graphileBuildPreset, graphileBuildPgPreset],
        pgServices: [service],
        plugins: [
          PgViewConstraintsPlugin({
            report: (report) => {
              reports.push(report)
            }
          })
        ]
      })
      const [report] = reports
      assert.ok(report)
      const booking = report.tables.find((entry) => entry.derived.table === 'booking')
      assert.ok(booking)
      assert.deepEqual(
        booking.derived.foreignKeys.map((key) => key.tag),
        ['(room_id) references proj_lab.room_pub (id)'],
        JSON.stringify(booking.derived.declinedViewTargets)
      )
      const type = schema.getType('Booking')
      assert.ok(type && isObjectType(type))
      assert.ok('roomPubByRoomId' in type.getFields(), Object.keys(type.getFields()).join())
    },
    'proj_user'
  )
})

// Where no view the role reads carries a key, the views returned by functions are the
// candidates, and two of them are a guess like any two: nothing is led, and the refusal
// names both.
test('two views returned by functions carrying one key, and no readable one, refuse the key', async () => {
  await withLabDatabase(
    'view_constraints_returned_pair',
    'pair_lab',
    `
      create schema pair_lab;
      create table pair_lab.room (id bigint primary key, code text not null);
      create table pair_lab.booking (
        id bigint primary key,
        room_id bigint not null references pair_lab.room(id)
      );
      create view pair_lab.room_a as select id, code from pair_lab.room;
      create view pair_lab.room_b as select id from pair_lab.room;
      create function pair_lab.room_a_by_id(p_id bigint) returns pair_lab.room_a
        language sql stable security definer
        as 'select * from pair_lab.room_a where id = p_id';
      create function pair_lab.room_b_by_id(p_id bigint) returns pair_lab.room_b
        language sql stable security definer
        as 'select * from pair_lab.room_b where id = p_id';
      grant usage on schema pair_lab to pair_user;
      grant select on pair_lab.booking to pair_user;
    `,
    async (service) => {
      const reports: ViewConstraintsReport[] = []
      await makeSchema({
        extends: [graphileBuildPreset, graphileBuildPgPreset],
        pgServices: [service],
        plugins: [
          PgViewConstraintsPlugin({
            report: (report) => {
              reports.push(report)
            }
          })
        ]
      })
      const [report] = reports
      assert.ok(report)
      assert.deepEqual(
        report.views.map((entry) => `${entry.derived.view}/${entry.derived.reach}`).sort(),
        ['room_a/returned', 'room_b/returned']
      )
      const booking = report.tables.find((entry) => entry.derived.table === 'booking')
      assert.ok(booking)
      assert.deepEqual(booking.derived.foreignKeys, [])
      assert.deepEqual(booking.derived.declinedViewTargets, [
        {
          viewColumns: ['room_id'],
          key: 'pair_lab.room(id)',
          refusal: 'more-than-one-projection-carries-the-key',
          candidates: ['pair_lab.room_a', 'pair_lab.room_b']
        }
      ])
    },
    'pair_user'
  )
})

/**
 * Derives every view of `schema` in a database made by `setup`, with `indexes: true`; with
 * `role`, as that role (see `withLabDatabase`).
 */
async function deriveFenceLab(database: string, schema: string, setup: string, role?: string) {
  const reports: ViewConstraintsReport[] = []
  await withLabDatabase(
    database,
    schema,
    setup,
    async (service) => {
      await makeSchema({
        extends: [graphileBuildPreset, graphileBuildPgPreset],
        pgServices: [service],
        plugins: [
          PgViewConstraintsPlugin({
            declare: false,
            indexes: true,
            report: (r) => void reports.push(r)
          })
        ]
      })
    },
    role
  )
  const [report] = reports
  assert.ok(report)
  return (view: string) => {
    const derived = report.views.find((entry) => entry.derived.view === view)?.derived
    assert.ok(derived, view)
    return derived
  }
}

test('a kept Subquery Scan of another query that shares the fence’s name is not read as the fence', async () => {
  // `w` is a plain view with a kept subquery `q` of its own whose columns are named the
  // other way round: `w.id` is `tx.bank_id`, nullable. `v`'s own fence `q` is trivial, so
  // its scan is removed and the plan's only `Subquery Scan on q` is `w`'s.
  const derivedOf = await deriveFenceLab(
    'view_constraints_fence_name',
    'fence_name_lab',
    `
      create schema fence_name_lab;
      set search_path = fence_name_lab;
      create table tx (id bigint primary key, bank_id bigint);
      create view w as
        select q.id
        from (select t.id as bank_id, t.bank_id as id from tx t offset 0) q
        where q.bank_id > 0;
      create view v as
        select q.id, q.bank_id, w.id as wid
        from (select t.id, t.bank_id from tx t offset 0) q
             cross join w;
    `
  )
  const v = derivedOf('v')
  assert.ok(!v.notNullColumns.includes('wid'), JSON.stringify(v.notNullColumns))
  assert.deepEqual(
    v.foreignKeys.filter((key) => key.viewColumns.includes('wid')).map((key) => key.tag),
    []
  )
  assert.equal(v.primaryKey, null)
})

test('a column read through a fence is not index-backed: no condition is pushed into OFFSET 0', async () => {
  // PostgreSQL pushes no qualifier into a subquery with an OFFSET
  // (`subquery_is_pushdown_safe`), so `where id = 5` over `fb` filters a sequential scan of
  // `tx`, while over the twin it is an index scan of `tx_pkey`.
  const derivedOf = await deriveFenceLab(
    'view_constraints_fence_index',
    'fence_index_lab',
    `
      create schema fence_index_lab;
      set search_path = fence_index_lab;
      create table tx (id bigint primary key);
      create view fb as select q.id from (select t.id from tx t offset 0) q;
    `
  )
  assert.deepEqual(
    derivedOf('fb').indexBacked?.find((entry) => entry.column === 'id')?.indexed,
    false
  )
})

test('a row-level security policy whose subquery carries the fence’s name refuses the crossing', async () => {
  // `v` keeps its fence `q` behind a qualifier, and reads `tx` as the role, whose policy
  // holds a subquery called `q` too: the planner adds the policy to the scan of `tx`, and the
  // plan then carries a name the view's tree does not account for. `v_open` is the same view
  // over a table no policy guards, whose fence is crossed.
  const derivedOf = await deriveFenceLab(
    'view_constraints_fence_policy',
    'fence_policy_lab',
    `
      create schema fence_policy_lab;
      set search_path = fence_policy_lab;
      create table bank (id bigint primary key);
      create table tx (id bigint primary key, bank_id bigint, amount numeric not null);
      create table tx_open (id bigint primary key, bank_id bigint, amount numeric not null);
      alter table tx enable row level security;
      create policy tx_of_a_bank on tx for select
        using (exists (select 1 from (select b.id from bank b offset 0) q where q.id = tx.bank_id));
      create view v with (security_invoker = true) as
        select q.id, q.bank_id
        from (select t.id, t.bank_id, t.amount from tx t offset 0) q
        where q.amount > 0;
      create view v_open with (security_invoker = true) as
        select q.id, q.bank_id
        from (select t.id, t.bank_id, t.amount from tx_open t offset 0) q
        where q.amount > 0;
      grant usage on schema fence_policy_lab to fence_policy_user;
      grant select on all tables in schema fence_policy_lab to fence_policy_user;
    `,
    'fence_policy_user'
  )
  assert.equal(derivedOf('v_open').primaryKey?.tag, 'id')
  const v = derivedOf('v')
  assert.equal(v.primaryKey, null)
  assert.ok(!v.notNullColumns.includes('id'), JSON.stringify(v.notNullColumns))
})
