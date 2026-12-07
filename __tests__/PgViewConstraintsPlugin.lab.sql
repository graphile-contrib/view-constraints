-- The schema behind fixture.json.
--
-- One relation per case the reader of a plan has to get right, positive and
-- negative alike. The fixture is PostgreSQL's answer for this schema, not a
-- transcription of it: apply this file to an empty database and read the plans back
-- through the plugin's own catalog queries (readCatalogRelations, readTypeCoercions,
-- explainStatement), keeping the plan fields plan-origins.ts and plan-keys.ts read.

create schema lab;
set search_path = lab;

create table currency (code text primary key, title text not null);
create table bank (id bigint primary key, title text not null);
create table wallet (id bigint primary key, cur_code text not null references currency(code));

create table tx (
  id bigint primary key,
  cur_code text not null references currency(code),
  bank_id bigint references bank(id),
  amount numeric not null
);
create table tx2 (
  id bigint primary key,
  cur_code varchar(8) not null references currency(code)
);
create domain cur_code_dom as text;
create table tx3 (
  id bigint primary key,
  cur_code cur_code_dom not null references currency(code)
);
create table refund (id bigint primary key, cur_code text not null references currency(code));

-- unique index as the only key a view can carry
create table asset (id bigint primary key, code text not null, label text);
create unique index asset_code_key on asset (code) include (id);

-- nullable unique: a key that identifies nothing where it is null
create table slot (id bigint primary key, tag text);
create unique index slot_tag_key on slot (tag);

-- POSITIVE
create view v_bare as select id, cur_code from tx;
create view v_left_join as
  select t.id, b.id as bank_id, t.cur_code from tx t left join bank b on b.id = t.bank_id;
-- NEGATIVE: a group key taken from the nulled side of an outer join is no row identity
-- for a `@unique` either, under the same guard a `@primaryKey` is taken under. Every
-- padded row carries the same NULL there, so the key cannot tell those rows apart.
create view v_left_group_nulled as
  select b.id as bank_id, count(*) as n
  from tx t left join bank b on b.id = t.bank_id
  group by b.id;
create view v_group as select cur_code, count(*) as n from tx group by cur_code;
create view v_window as
  select id, cur_code, row_number() over (partition by cur_code order by id) as rn from tx;
create view v_distinct_src as select distinct id, cur_code from tx;
create view v_over_view as select id, cur_code from v_distinct_src;
create view v_cast_varchar_to_text as select id, cur_code::text as cur_code from tx2;
create view v_cast_domain_to_base as select id, cur_code::text as cur_code from tx3;
create view v_union_same_column as
  select id, cur_code from tx where amount > 0
  union all
  select id, cur_code from tx where amount < 0;
create view v_union_same_target as
  select id, cur_code from tx union all select id, cur_code from wallet;
create view v_union_null_branch as
  select id, bank_id from tx union all select id, NULL::bigint from refund;
create view v_cte as
  with live as (select t.id, t.cur_code, t.amount from tx t)
  select live.id, live.cur_code, max(paired.amount) as top_amount
  from live join live paired on paired.cur_code = live.cur_code
  group by live.id, live.cur_code;
-- POSITIVE: a computed column of a materialized WITH query is read at the entry the
-- subplan prints — here a `count` inside the query, never NULL.
create view v_cte_aggregate as
  with totals as materialized (select cur_code, count(*) as n from tx group by cur_code)
  select cur_code, n from totals;
-- NEGATIVE: a column read from a `WITH` query this view inlines that is not simple —
-- it groups, or reads one that does — is refused its non-nullness and its key, whatever
-- the plan prints for it; its relation is taken from the tree and stands. PostgreSQL pulls
-- such a query up into the query above it only where it chooses to merge its grouping,
-- and where it does not the columns are printed behind a subquery of its own, which this
-- reader does not pin. `doubled` reads `scaled`, which reads the grouped `totals`;
-- `title` is read from a base relation and is derived.
create view v_inlined_with as
  with totals as (select bank_id, count(*) as n from tx group by bank_id),
       scaled as (select bank_id, n * 2 as doubled from totals)
  select scaled.bank_id, piece.n, scaled.doubled, bank.title
  from scaled
       cross join lateral unnest(array[scaled.doubled]) piece(n)
       join bank on bank.id = scaled.bank_id;
-- NEGATIVE: the same refusal where the plan's own key names the column. The group key
-- above an uncertain `WITH` query is a row identity of the plan, and neither `@primaryKey`
-- nor `@unique` may stand on a column whose never-NULLness this plan cannot answer.
create view v_inlined_with_key as
  with totals as (select bank_id, count(*) as n from tx group by bank_id)
  select totals.bank_id, count(*) as k from totals group by totals.bank_id;
create view v_unique_key as select code from asset;
create materialized view m_tx as select id, cur_code, amount from tx;

create view v_union_unreadable_branch as
  select id, cur_code from tx union all select id, upper(cur_code) from wallet;

-- POSITIVE, non-nullness: the planner folds the outer join into an inner one because
-- the qualifier is strict, so a column nullable by the view's text is not nullable
-- in fact — and the plan is the only place that shows it.
create view v_collapsed_left_join as
  select t.id, b.title from tx t left join bank b on b.id = t.bank_id where b.title > '';

-- NEGATIVE, non-nullness: which side an outer join nulls, one view per kind. The
-- preserved side of each is the positive half of the same case.
create view v_right_join as
  select t.id as t_id, b.title from tx t right join bank b on b.id = t.bank_id;
create view v_full_join as
  select t.id as t_id, b.title from tx t full join bank b on b.id = t.bank_id;
create view v_nested_outer_join as
  select r.id, paired.title
  from refund r
  left join (select b.id, b.title from bank b join currency c on c.code = b.title) paired
    on paired.id = r.id;
create view v_union_null_over_not_null as
  select id, cur_code from tx union all select id, NULL::text from refund;
create view v_grouping_sets as select id, count(*) as n from tx group by rollup (id);
create view v_not_null_predicate as select id, bank_id from tx where bank_id is not null;
create view v_cte_nulled_scan as
  with live as (select t.cur_code from tx t)
  select r.id, a.cur_code as a_code, b.cur_code as b_code
  from refund r
  left join live a on a.cur_code = r.id::text
  join live b on b.cur_code = 'x';
create view v_cte_reordered_scans as
  with live as (select t.id, t.cur_code from tx t)
  select r.id, a.cur_code, b.cur_code as b_cur_code
  from refund r
  left join live a on a.id = r.id
  left join live b on b.id = r.id + 1;

-- NEGATIVE
create view v_coalesce as
  select t.id, coalesce(t.cur_code, w.cur_code) as cur_code
  from tx t left join wallet w on w.id = t.id;
create view v_constant as select id, 'usdt'::text as cur_code from tx;
create view v_cast_truncating as select id, cur_code::varchar(4) as cur_code from tx;
create view v_cast_function as select id, bank_id::numeric as bank_id from tx;
create view v_distinct_over_union as
  select distinct * from (select id, cur_code from tx union all select id, cur_code from wallet) s;
create view v_self_join as
  select a.id as a_id, b.cur_code as b_cur_code from tx a join tx b on b.id = a.id + 1;
create view v_nullable_unique as select tag from slot;

-- The union is what the plan is built on; whether it is also the root of the plan is
-- the planner's judgement of cost. An `ORDER BY` puts a `Sort` or a `MergeAppend`
-- over it, a `LIMIT` puts a `Limit` over it, and parallelism puts a `Gather` over a
-- parallel `Append`. All three read the same, because the union under them is the
-- same union.
create view v_union_ordered as
  select id, cur_code from tx union all select id, cur_code from wallet order by 1;
create view v_union_limited as
  select id, cur_code
  from (select id, cur_code from tx union all select id, cur_code from wallet) s
  limit 10;

-- De-duplication over a union is refused whichever way the planner implements it.
-- `Unique` over a `Sort` and a hashed `Aggregate` grouping by every column are the
-- same query costed two ways, and the `Aggregate` computes, so neither is stepped
-- over. `v_distinct_over_union` above is the `SELECT DISTINCT` spelling of it; this
-- is the `UNION` one, which PostgreSQL plans the same way.
create view v_union_distinct as
  select id, cur_code from tx union select id, cur_code from wallet;

-- ── Views built on views ───────────────────────────────────────────────────────
--
-- PostgreSQL flattens a view into the query above it wherever it may, and then the
-- plan names the base relations directly. Two things stop it. A security-barrier
-- view is never pulled up — its qualifiers have to stay below whatever the query
-- above adds — and a `Subquery Scan` that projects a narrower list than its child's
-- is not the trivial one `setrefs.c` removes. So a barrier view asked for whole
-- dissolves all the same, and a barrier view asked for a subset leaves a node
-- spelled with its own column names and nothing else.
--
-- Every published projection of this repository is a barrier view, so this is the
-- shape the surfaces are actually made of.

create view v_barrier with (security_barrier = true) as
  select id, cur_code, bank_id, amount from tx;
-- Asked for its whole select list, the barrier is a trivial `Subquery Scan` and
-- `setrefs.c` removes it: the plan is the plan of `tx`.
create view v_barrier_whole as select id, cur_code, bank_id, amount from v_barrier;
-- Asked for a subset, it stays, and the descent has a boundary to cross.
create view v_over_barrier as select id, cur_code from v_barrier;
-- A barrier over a barrier, narrowing at each level: two boundaries in one plan.
create view v_barrier_over_barrier with (security_barrier = true) as
  select id, cur_code, bank_id from v_barrier;
create view v_barrier_chain as select id, cur_code from v_barrier_over_barrier;
-- A barrier over a plain view: the plain one is flattened into the barrier, and the
-- barrier is asked for its whole list, so nothing is left of either.
create view v_barrier_over_plain with (security_barrier = true) as
  select id, cur_code from v_bare;
-- A plain view over a barrier is the ordinary surface shape.
create view v_plain_over_barrier as select id, bank_id from v_barrier;
-- A union inside a barrier view, read branch by branch through the boundary.
create view v_barrier_union with (security_barrier = true) as
  select id, cur_code, amount from tx union all select id, cur_code, 0::numeric from wallet;
create view v_over_barrier_union as select id, cur_code from v_barrier_union;

-- NEGATIVE, across a boundary: what the inner view computes stays computed.
create view v_barrier_computed with (security_barrier = true) as
  select id, cur_code, upper(cur_code) as loud, amount from tx;
create view v_over_barrier_computed as select id, loud from v_barrier_computed;

-- NEGATIVE, across a boundary: the inner view narrows the value and the outer casts
-- it back to the base type. Read one step at a time each cast is binary-coercible;
-- read end to end the value is not the base column's any more.
create view v_barrier_narrowing with (security_barrier = true) as
  select id, cur_code::varchar(4) as cur_code, amount from tx;
create view v_over_barrier_narrowing as
  select id, cur_code::text as cur_code from v_barrier_narrowing;

-- NEGATIVE: an alias over a barrier view. The plan prints the alias and nothing else
-- — no schema, no relation name — so the name is all there is to pin the node to a
-- view with, and `t` is not the name of any view this one is built on.
create view v_aliased_barrier as select t.id, t.cur_code from v_barrier t;

-- NEGATIVE: a column that is a NULL literal all the way up contributes no value.
create view v_null_column as select id, NULL::text as cur_code from tx;

-- POSITIVE: a set operation's branches are read one by one wherever it stands. An
-- `EXCEPT`/`INTERSECT` prints its branches directly; a `UNION` under a grouping prints
-- the union's columns inside the aggregate, and a column of the result is the value at
-- that position of whichever branch a row came from.
create view v_except as
  select id, cur_code from tx except select id, cur_code from wallet;
create view v_intersect as
  select id, cur_code from tx intersect select id, cur_code from wallet;

-- POSITIVE: a grouping over a `UNION ALL` — the shape the ledger totals are built
-- from. The group key proxies both branches, and the aggregates read the union's
-- columns.
create view v_union_grouped as
  select sid, cur_code, sum(amount) as total, count(*) as n
  from (
    select t.id as sid, t.cur_code, t.amount from tx t
    union all
    select r.id, r.cur_code, 0::numeric from refund r
  ) u
  group by sid, cur_code;

-- POSITIVE: a set operation over another is read per position. The same spelling
-- names a column of both — the outer branch prints the inner operation's first
-- branch's Var — and the position on the node tells the two operations apart.
create view v_union_nested as
  select id, cur_code from tx
  union all
  select id, cur_code
  from (select id, cur_code from tx union select id, cur_code from wallet) w;

-- POSITIVE: a union whose branch reads another union view. The edge view's append
-- stands under the outer union's branch, and the branch's entries are spelled the
-- same as the edge view's own; the reader tells them apart by position, not by text.
create view v_union_edge as
  select id, cur_code from tx
  union all
  select id, cur_code from wallet;
create view v_union_over_union_view as
  select id, cur_code from tx
  union
  select e.id, e.cur_code
  from v_union_edge e join bank b on b.id = e.id;
create view v_over_union_over_union_view as
  select l.id, count(*) as n from v_union_over_union_view l group by l.id;

-- POSITIVE: two positions of a union print the very same entry. The consumer bent a
-- view around this once (a second row of the same relation so the positions printed
-- different texts); the position, not the spelling, is what names the column.
create view v_union_repeated_position as
  select a.id as first_id, a.id as second_id from tx a
  union all
  select b.id, b.id from wallet b;

-- NEGATIVE for the second column: one branch spells both union columns `a.id`, the other
-- puts a NULL into the second, so the second column is nullable; a grouping above the
-- union prints both in the first branch's spelling, and reading the second position as
-- the first would carry the first column's never-NULL answer to it.
create view v_union_spelling_twice as
  select a.id as first_id, a.id as second_id from tx a where a.bank_id is null
  union
  select b.id, null::bigint from tx b where b.bank_id is not null;
-- NEGATIVE: the same union without the branch conditions — one tx row is in both
-- branches, as (x, x) and as (x, NULL), so first_id is not unique.
create view v_union_spelling_twice_overlap as
  select a.id as first_id, a.id as second_id from tx a
  union
  select b.id, null::bigint from tx b;
create view v_over_union_spelling_twice as
  select u.first_id, u.second_id, count(*) as n
  from v_union_spelling_twice u
  group by u.first_id, u.second_id;

-- POSITIVE: a single SELECT over a union view, folded by a grouping, derives what the
-- flattened equivalent derives: the column is a column of every branch, whether the
-- planner flattens the union into this query or keeps it behind a `Subquery Scan`.
create view v_union_edge_distinct as
  select id, cur_code from tx
  union
  select id, cur_code from wallet;
create view v_link_over_union_distinct as
  select e.id, e.cur_code from v_union_edge_distinct e;
create view v_published_over_union_distinct as
  select l.id, count(*) as n from v_link_over_union_distinct l group by l.id;

-- NEGATIVE: a recursive WITH reads its own output as one tagged stream, so a column
-- has no branch to be read off.
create view v_recursive as
  with recursive walk as (
    select t.id, t.bank_id from tx t where t.bank_id is null
    union all
    select t.id, t.bank_id from tx t join walk w on w.id = t.bank_id
  )
  select id, bank_id from walk;

-- POSITIVE: a recursive WITH beside the relations, not under them. The column read
-- through the recursion is refused; the relation it stands beside keeps its key and its
-- columns, because a lateral query that aggregates over no group answers one row, and
-- the `COALESCE` with a constant the view's own select list wraps the value in is never
-- NULL whatever the recursion leaves.
create view v_recursive_beside as
  select t.id, coalesce(w.n, '0') as n
  from tx t
  cross join lateral (
    with recursive walk (k) as (
      select 1
      union all
      select walk.k + 1 from walk where walk.k < 3
    )
    select sum(walk.k) + t.id as n from walk
  ) w;

-- NEGATIVE: a row source the catalog has nothing to say about. A function scan
-- carries an alias like any other scan and names no relation.
create view v_function_scan as
  select t.id, u.val from tx t cross join lateral unnest(array [t.bank_id]) as u(val);

-- A union inside a barrier view that PostgreSQL cannot pull up into the query above
-- — an `ORDER BY` of its own is enough — keeps both the boundary and the union, so
-- the branches are read one by one on the far side of a `Subquery Scan`.
create view v_barrier_union_ordered with (security_barrier = true) as
  select id, cur_code, amount from tx
  union all
  select id, cur_code, 0::numeric from wallet
  order by 1;
create view v_over_barrier_union_ordered as
  select id, cur_code from v_barrier_union_ordered;

-- NEGATIVE: a `VALUES` list is a row source with an alias and no relation behind it.
-- Two rows, because PostgreSQL folds a one-row `VALUES` into constants and the case
-- would then be the constant one instead.
create view v_values_scan as
  select v.a, v.b from (values (1, 'usdt'), (2, 'btc')) as v(a, b);

-- NEGATIVE: a constant-false qualifier leaves a plan with no scan in it at all, while
-- the select list still spells the relation that is not read.
create view v_where_false as select id, cur_code from tx where 1 = 0;

-- ── A relation from one view to another ───────────────────────────────────────
--
-- A relation is led to a projection instead of only to a table when two catalog
-- facts stand under it: a real foreign key on the base column the referencing view
-- proxies, and a projection whose derived row identity is the very key that foreign
-- key points at. Row identity, not the proxy alone — a view that repeats the key
-- is not keyed by it.
--
-- These relations need their own tables. Every view above is a projection of `tx`,
-- so `tx`'s own key is the row identity of a dozen of them at once, which is the
-- ambiguous case and never the unambiguous one.

create table merchant (id bigint primary key, title text not null);
create table invoice (id bigint primary key, merchant_id bigint not null references merchant(id));
-- POSITIVE: exactly one projection of `merchant` is a row of it, so `v_invoice`'s
-- `merchant_id` is led to `v_merchant` as well as to `merchant`.
create view v_merchant with (security_barrier = true) as select id, title from merchant;
create view v_invoice as select id, merchant_id from invoice;

-- POSITIVE, through a unique index that is not the primary key: `entry` references
-- `ledger(code)`, and the projection keyed by `code` is the one the relation is led
-- to. The projection keyed by `ledger`'s primary key is not a candidate for it —
-- it is a row of the same table by a key the relation does not point at.
create table ledger (id bigint primary key, code text not null);
create unique index ledger_code_key on ledger (code);
create table entry (id bigint primary key, ledger_code text not null references ledger(code));
create view v_ledger_by_code as select code from ledger;
create view v_ledger_by_id as select id from ledger;
create view v_entry as select id, ledger_code from entry;

-- NEGATIVE: two projections of `carrier` are rows of it by the same key, and
-- nothing in the catalog says which of them a relation to `carrier(id)` was meant
-- for. The relation to the table stands; the one to a projection is declined by
-- name.
create table carrier (id bigint primary key, title text not null);
create table parcel (id bigint primary key, carrier_id bigint not null references carrier(id));
create view v_carrier_titled as select id, title from carrier;
create view v_carrier_bare as select id from carrier;
create view v_parcel as select id, carrier_id from parcel;

-- NEGATIVE: a projection that carries the key and is not keyed by it. The join
-- repeats every `depot` row once per `crate`, so `depot.id` is not unique in the
-- view and the view has no derived row identity — a relation pointing at it would
-- point at several rows.
create table depot (id bigint primary key, title text not null);
create table crate (id bigint primary key, depot_id bigint not null references depot(id));
create view v_depot_joined as
  select d.id, c.id as crate_id from depot d join crate c on c.depot_id = d.id;
create view v_crate as select id, depot_id from crate;

-- POSITIVE, a self-referencing table: `node.parent_id` points at `node(id)`, so the
-- only projection the relation can be led to is the projection asking for it. Two
-- relations point at that key and they are not the same statement — `(id)` is the
-- row's identity with its own row, which `@primaryKey` already says, while
-- `(parent_id)` reaches the parent, about which it says nothing.
create table node (id bigint primary key, parent_id bigint references node(id));
create view v_node as select id, parent_id from node;

-- POSITIVE, a composite key the projection spells in another order and under other
-- names, referenced by a foreign key that spells it in a third order. The key is
-- matched as a set, and each column is carried to the view column that proxies it,
-- so neither the order nor the names have to line up anywhere.
create table crew (ship_code text, seat int, name text not null, primary key (ship_code, seat));
create table shift (
  id bigint primary key,
  seat int not null,
  ship_code text not null,
  foreign key (seat, ship_code) references crew (seat, ship_code)
);
create view v_crew as select seat as berth, ship_code as vessel, name from crew;
create view v_shift as select id, seat, ship_code from shift;

-- Every table above is a referencing half as well: its own foreign key is the very
-- `pg_constraint` row a view's relation is derived down to, so `invoice.merchant_id`
-- is led to `v_merchant` exactly as `v_invoice.merchant_id` is, `parcel.carrier_id`
-- is declined between the two projections of `carrier`, and `crate.depot_id` is led
-- nowhere, `v_depot_joined` repeating `depot`'s key rather than being keyed by it.
--
-- NEGATIVE, a foreign key added NOT VALID: it promises nothing about the rows already
-- in the table, so it is no referencing half, though `v_merchant` is the one
-- projection of the key it names.
create table consignment (id bigint primary key, merchant_id bigint not null);
alter table consignment
  add constraint consignment_merchant_id_fkey foreign key (merchant_id) references merchant (id)
  not valid;

-- ── Row identity ───────────────────────────────────────────────────────────────
--
-- A key is carried up the plan the way a value is, and every node answers which of
-- its output column sets are unique from what its inputs answered. These tables are
-- the lab's own so that the projections keyed here are rows of no key the relation
-- cases above point at.

create table region (code text primary key, title text not null);
create table store (
  id bigint primary key,
  code text not null,
  region_code text not null references region(code)
);
create unique index store_code_key on store (code);
create table sale (
  id bigint primary key,
  store_id bigint not null references store(id),
  region_code text not null,
  amount numeric not null
);
create table berth (dock text, slot int, title text not null, primary key (dock, slot));
create table mooring (id bigint primary key, dock text not null, slot int not null);

-- POSITIVE: a many-to-one join multiplies no row of the side it keeps.
create view v_sale_store as
  select s.id, st.code as store_code from sale s join store st on st.id = s.store_id;
-- POSITIVE: and a chain of them, through a relation the view does not show.
create view v_sale_region as
  select s.id, r.title from sale s
  join store st on st.id = s.store_id
  join region r on r.code = st.region_code;
-- POSITIVE: the kept side is the preserved one, however the view spells the join.
create view v_sale_right_store as
  select s.id, st.code from store st right join sale s on st.id = s.store_id;
-- POSITIVE: a nullable unique index is a key of the other side all the same, because
-- the equality admits no NULL.
create view v_sale_slot as
  select s.id, sl.id as slot_id from sale s join slot sl on sl.tag = s.region_code;
-- POSITIVE: a composite key of the other side, every column of it equated.
create view v_mooring_berth as
  select m.id, b.title from mooring m join berth b on b.dock = m.dock and b.slot = m.slot;
-- POSITIVE: one column of it equated to a literal is equated all the same.
create view v_mooring_first_slot as
  select m.id, b.title from mooring m join berth b on b.dock = m.dock and b.slot = 1;
-- POSITIVE: a semi join emits each row of its outer side once, and an anti join too.
create view v_sale_in_live_region as
  select s.id from sale s where exists (select 1 from store st where st.region_code = s.region_code);
create view v_sale_outside_regions as
  select s.id from sale s where not exists (select 1 from store st where st.region_code = s.region_code);
-- POSITIVE: two relations neither of which is unique given the other: the pair of
-- their keys is a key, and a key made of two relations names no row of either.
create view v_sale_pairs as
  select s.id, other.id as other_id from sale s join sale other on other.store_id = s.store_id;
-- POSITIVE, across a boundary: a barrier view over a many-to-one join, narrowed.
create view v_barrier_sale with (security_barrier = true) as
  select s.id, s.amount, st.code from sale s join store st on st.id = s.store_id;
create view v_over_barrier_sale as select id, code from v_barrier_sale;

-- NEGATIVE: a join on part of the other side's key multiplies.
create view v_mooring_dock as
  select m.id, b.title from mooring m join berth b on b.dock = m.dock;
-- NEGATIVE: the same, the other way round: the key of the repeated side is not shown.
create view v_sale_repeated as
  select s.id from sale s join sale other on other.store_id = s.store_id;
-- NEGATIVE: a cast equates the value to something else.
create view v_sale_cast_join as
  select s.id from sale s join store st on st.id::text = s.region_code;
-- NEGATIVE: a disjunction equates nothing about any one row.
create view v_sale_or_join as
  select s.id from sale s join store st on st.id = s.store_id or st.id = 0;

-- POSITIVE: a group key is a key.
create view v_group_store as
  select s.store_id, st.code, sum(s.amount) as amount
  from sale s join store st on st.id = s.store_id
  group by s.store_id, st.code;
-- POSITIVE: so is what `DISTINCT` de-duplicates, whichever way it is planned.
create view v_distinct_code as select distinct cur_code from tx;
-- NEGATIVE: a group key over a column that can be NULL is no row identity.
create view v_group_nullable as
  select cur_code, bank_id, count(*) as n from tx group by cur_code, bank_id;
create view v_distinct_nullable as select distinct bank_id from tx;
-- NEGATIVE: a group key over an expression is a key of nothing the view can name.
create view v_group_expression as
  select upper(cur_code) as loud, count(*) as n from tx group by upper(cur_code);

-- POSITIVE: a union whose branches each write their own text literal into one column
-- keeps the branches apart, so a key of each branch with that column is a key.
create view v_union_discriminated as
  select 'tx'::text as source, id, cur_code from tx
  union all
  select 'wallet'::text, id, cur_code from wallet;
-- POSITIVE: a branch keyed through a many-to-one join is keyed all the same.
create view v_union_discriminated_joined as
  select 'sale'::text as source, s.id, st.code from sale s join store st on st.id = s.store_id
  union all
  select 'tx'::text, t.id, t.cur_code from tx t;
-- POSITIVE, across a boundary: the discriminated union inside a barrier view.
create view v_barrier_discriminated with (security_barrier = true) as
  select 'tx'::text as source, id, cur_code, amount from tx
  union all
  select 'wallet'::text, id, cur_code, 0::numeric from wallet;
create view v_over_barrier_discriminated as
  select source, id from v_barrier_discriminated;
-- NEGATIVE: one literal in two branches tells them apart no more than none.
create view v_union_same_literal as
  select 'tx'::text as source, id from tx union all select 'tx'::text, id from wallet;
-- NEGATIVE: a numeric literal is not a discriminator: two spellings, one number.
create view v_union_numeric_literal as
  select 1 as source, id from tx union all select 2, id from wallet;
-- NEGATIVE: a NULL is no literal of its own.
create view v_union_null_discriminator as
  select 'tx'::text as source, id from tx union all select NULL::text, id from wallet;
-- NEGATIVE: the branches are told apart, and a row of one branch is not.
create view v_union_discriminated_unkeyed as
  select 'tx'::text as source, cur_code from tx
  union all
  select 'wallet'::text, cur_code from wallet;

-- POSITIVE: a de-duplicated subquery joined on every column it has meets each row at
-- most once — the shape the planner itself builds to turn a semi join into an inner
-- join.
create view v_sale_distinct_region as
  select s.id from sale s
  join (select distinct region_code from store) live on live.region_code = s.region_code;
-- NEGATIVE: a grouped subquery with an aggregate beside its group key. Its group key
-- is a key, but whether the plan keeps a `Subquery Scan` over it — which renames its
-- columns to names nothing maps back — is the planner's choice of join method, so
-- below a join a grouping is taken as a key only where it is nothing but its key.
create view v_sale_store_totals as
  select s.id, totals.n
  from sale s
  left join (select store_id, count(*) as n from sale group by store_id) totals
    on totals.store_id = s.store_id;
-- NEGATIVE: a grouped `WITH` query read through a `FROM (SELECT …)` wrapper, so the walk
-- has to follow a `Var` through a subquery's own range table to find the doubt behind it.
-- A subquery's shape is the planner's to pull up or keep, so a column behind one is no
-- more settled than the query it reads.
create view v_inlined_with_wrapper as
  with totals as (select store_id, count(*) as n from sale group by store_id)
  select s.id, sub.n
  from sale s
       join (select store_id, n from totals) sub on sub.store_id = s.store_id;
-- NEGATIVE: and the same query read directly, with no wrapper between.
create view v_inlined_with_direct as
  with totals as (select store_id, count(*) as n from sale group by store_id)
  select s.id, totals.n
  from sale s
       join totals on totals.store_id = s.store_id;
-- NEGATIVE, and with no `WITH` at all: the select list reads an ordinary `FROM (SELECT …)`
-- grouping, which a plan may pull up into the join or keep behind a subquery of its own.
-- This is the inner join beside `v_sale_store_totals`, whose left join nulls the same
-- column and puts the doubt behind a refusal that holds on every plan.
create view v_group_sub_inner as
  select s.id, tot.n
  from sale s
       join (select store_id, count(*) as n from sale group by store_id) tot
         on tot.store_id = s.store_id;
-- NEGATIVE: the grouping stands in a subquery a *simple* `WITH` query reads, so the doubt
-- is the subquery level's, and it travels through the query in between.
create view v_cte_over_group_sub as
  with scaled as (
    select tot.store_id, tot.n * 2 as doubled
    from (select store_id, count(*) as n from sale group by store_id) tot
  )
  select s.id, scaled.doubled
  from sale s
       join scaled on scaled.store_id = s.store_id;
-- NEGATIVE: a subquery over a subquery: the grouping stands two levels down.
create view v_group_sub_over_group_sub as
  select s.id, outer_tot.doubled
  from sale s
       join (select inner_tot.store_id, inner_tot.n * 2 as doubled
             from (select store_id, count(*) as n from sale group by store_id) inner_tot) outer_tot
         on outer_tot.store_id = s.store_id;
-- NEGATIVE: and the doubt travels the other way: a subquery reads a `WITH` query that
-- groups, so the level read is the `WITH` and the reading level is the subquery.
create view v_group_sub_over_cte as
  with totals as (select store_id, count(*) as n from sale group by store_id)
  select s.id, wrap.n
  from sale s
       join (select store_id, n from totals) wrap on wrap.store_id = s.store_id;

-- NEGATIVE: a lateral grouping that reaches out to another relation. Once the grouping
-- is pinned, what stood inside it — the filter tying it to `st` — holds of the rows
-- it collapsed, not of the row it emits, so it determines nothing about `st`.
create view v_sale_lateral_grouping as
  select s.id, st.id as store_id
  from sale s
  join store st on true
  join lateral (select distinct x.region_code from sale x where x.store_id = st.id) r
    on r.region_code = s.region_code;
-- NEGATIVE: the same text in two lengths is one value, not two discriminators.
create view v_union_varchar_lengths as
  select 'x'::varchar(5) as source, id from tx
  union all
  select 'x'::varchar(10), id from wallet;
-- NEGATIVE, across a boundary: a cast over the discriminator can make two literals one
-- — `'tx'` and `'wallet'` are both something else in two characters. The barrier's
-- own `ORDER BY` keeps its boundary in the plan, so the cast is read across it.
create view v_barrier_discriminated_ordered with (security_barrier = true) as
  select 'deposit'::text as source, id from tx
  union all
  select 'debit'::text, id from wallet
  order by 2;
create view v_over_barrier_discriminated_cast as
  select source::varchar(2) as source, id from v_barrier_discriminated_ordered;
-- NEGATIVE: a deferrable unique constraint admits duplicates until commit.
create table deferred_code (
  code text not null,
  constraint deferred_code_key unique (code) deferrable initially deferred
);
create view v_deferred_code as select code from deferred_code;
-- POSITIVE: a semi join de-duplicated over an expression pins that expression.
create view v_sale_in_shifted_store as
  select s.id from sale s where s.store_id in (select st.id + 1 from store st);
-- NEGATIVE: a view that ends in a LIMIT is, under a join, the top of a subquery.
create view v_first_stores as select id, code from store order by id limit 10;
create view v_sale_first_store as
  select s.id, f.code from sale s join v_first_stores f on f.id = s.store_id;

-- ── Non-nullness from the plan's own qualifiers ─────────────────────────────────
--
-- A column the catalog calls nullable is never NULL in a view whose qualifiers reject
-- the NULL — `IS NOT NULL`, or a strict equality — wherever the qualifier holds of
-- every row the column arrives in.

-- POSITIVE: a join on the column rejects a NULL in it, whether the join keeps the
-- condition or a nested loop pushes it into the inner scan.
create view v_joined_on_nullable as
  select t.id, t.bank_id from tx t join bank b on b.id = t.bank_id;
-- POSITIVE: so does a filter to a literal.
create view v_filtered_to_literal as select id, tag from slot where tag = 'x';
-- POSITIVE: a semi join emits only rows that found a match.
create view v_semi_on_nullable as
  select t.id, t.bank_id from tx t where t.bank_id in (select b.id from bank b);
-- POSITIVE: a partial index built on the very predicate drops it from the scan's
-- `Filter`; the predicate the plan names the index of is read instead.
create table ticket (id bigint primary key, code text);
create index ticket_code_idx on ticket (code) where code is not null;
create view v_partial_index_predicate as
  select id, code from ticket where code is not null order by code;
-- POSITIVE: every branch of a union rejects the NULL.
create view v_union_both_filtered as
  select id, bank_id from tx where bank_id is not null
  union all
  select id, bank_id from tx where bank_id is not null and amount > 0;

-- NEGATIVE: an outer join keeps the rows its condition does not match.
create view v_left_join_condition as
  select t.id, t.bank_id, b.title from tx t left join bank b on b.id = t.bank_id;
-- NEGATIVE: so does an anti join, which keeps only those.
create view v_anti_on_nullable as
  select t.id, t.bank_id from tx t where not exists (select 1 from bank b where b.id = t.bank_id);
-- NEGATIVE: an arm of a disjunction holds of some rows, not of every row.
create view v_disjunction_not_null as
  select id, bank_id from tx where bank_id is not null or amount > 0;
-- NEGATIVE: a subplan's condition holds of the subplan's rows.
create view v_subplan_condition as
  select t.id, t.bank_id, exists (select 1 from bank b where b.id = t.bank_id) as known
  from tx t;
-- NEGATIVE: one branch of a union rejects the NULL and the other does not.
create view v_union_one_filtered as
  select id, bank_id from tx where bank_id is not null
  union all
  select id, bank_id from tx where amount > 0;

-- ── Non-nullness of computed columns ───────────────────────────────────────────
--
-- An entry that is not a column reference has no base column to ask about, but its
-- own shape answers a lot: a literal is never NULL, `count` never is, a `COALESCE`
-- with one never-NULL arm never is (plan-expressions.ts). The rules are recursive —
-- any depth of the shapes that carry them — and every other shape stays nullable
-- rather than guessed: a strict function, a window function, an aggregate over a
-- nullable column or over no group.

-- POSITIVE: a literal is never NULL, however cast.
create view v_expr_literal as select id, 'usdt'::text as code, 0::numeric as zero from tx;
-- POSITIVE: `EXISTS` and `NOT EXISTS` answer true or false and never NULL. PostgreSQL may
-- print either as a hashed `ANY`, which reads like an `ANY` sublink that can be NULL, so
-- the answer is taken from the view's stored tree, not from the plan.
create view v_expr_exists as
  select t.id,
         exists (select 1 from bank b where b.id = t.bank_id) as known,
         not exists (select 1 from bank b where b.id = t.bank_id or b.title = t.cur_code) as unmatched
  from tx t;
-- NEGATIVE: a writable view's `DO INSTEAD` rule is a row of pg_rewrite beside the view's
-- own query, and its tree is another query: a `COALESCE` with a constant in the rule's
-- target list says nothing of the view's column at that position.
create view v_extra_rule as select id, cur_code, bank_id from tx;
create rule v_extra_rule_insert as on insert to v_extra_rule do instead
  insert into tx (id, cur_code, bank_id, amount)
  values (new.id, new.cur_code, coalesce(new.bank_id, 1), 0);
-- POSITIVE: a COALESCE with a constant in the view's own select list is never NULL even
-- over a grouped subquery, whose column a plan may print flattened or behind a kept
-- subquery: the constant arm is the top query's own.
create view v_expr_coalesce_over_grouped as
  select t.id, coalesce(s.total, '0') as total
  from tx t
  cross join lateral (select sum(t2.amount) as total from tx t2 where t2.bank_id = t.bank_id) s;
-- NEGATIVE: a constant behind a cast call is not read: a cast is free to answer NULL.
create view v_expr_coalesce_cast_call as
  select t.id, coalesce(s.total, 0) as total
  from tx t
  cross join lateral (select sum(t2.amount) as total from tx t2 where t2.bank_id = t.bank_id) s;
-- POSITIVE: one never-NULL arm of a COALESCE is enough — here the literal at the end
-- of an arm that is itself a COALESCE over a NULL literal and a nullable column.
create view v_expr_coalesce as
  select id,
         coalesce(bank_id, 0::bigint) as bank_id,
         coalesce(bank_id, coalesce(null::bigint, 0)) as nested
  from tx;
-- NEGATIVE: every arm nullable is a nullable COALESCE.
create view v_expr_coalesce_nullable as select id, coalesce(bank_id, bank_id) as b from tx;
-- POSITIVE: a complete CASE over never-NULL arms, nested one in another.
create view v_expr_case_else as
  select id,
         case when bank_id is null then case when amount > 0 then 1 else 2 end
              else coalesce(bank_id, 3)
         end as filled
  from tx;
-- NEGATIVE: a CASE without ELSE answers NULL on its last arm.
create view v_expr_case_no_else as
  select id, case when bank_id is null then 0 end as filled from tx;
-- NEGATIVE: an ELSE over a nullable column does not repair the CASE.
create view v_expr_case_nullable_arm as
  select id, case when bank_id is null then 0 else bank_id end as filled from tx;
-- POSITIVE: count answers 0 over what it counted, however it counted.
create view v_expr_group_count as
  select cur_code, count(*) as n, count(bank_id) as nb, count(distinct bank_id) as nd
  from tx group by cur_code;
-- POSITIVE: min/max/sum/avg over a NOT NULL column answer a value in every row of
-- a grouping: each row stands for a non-empty group.
create view v_expr_group_values as
  select cur_code, min(amount) as lo, max(amount) as hi, sum(amount) as total, avg(amount) as mean
  from tx group by cur_code;
-- NEGATIVE: over the whole input they answer NULL when it is empty; count does not.
create view v_expr_aggregate_whole_input as
  select max(amount) as hi, sum(amount) as total, count(*) as n from tx;
-- NEGATIVE: so do they over a nullable column, group or no group.
create view v_expr_group_nullable_argument as
  select cur_code, max(bank_id) as hi from tx group by cur_code;
-- NEGATIVE: a FILTER can drop every row of the group the aggregate would have seen.
create view v_expr_group_filtered as
  select cur_code, max(amount) filter (where id < 0) as hi from tx group by cur_code;
-- POSITIVE: the whitelisted operators over never-NULL operands are a value or an
-- error, never NULL; the IS forms are a boolean whatever the operand.
create view v_expr_operators as
  select id, amount + 1 as plus, amount * 2 as twice, cur_code || 'x' as glued,
         bank_id is null as absent, cur_code is distinct from 'usdt' as other
  from tx;
-- NEGATIVE: a nullable operand is a NULL result for the same operators.
create view v_expr_operator_nullable as select id, bank_id + 1 as plus from tx;
-- NEGATIVE: a function's strictness proves nothing — lower of an empty range is
-- NULL from a non-NULL argument.
create view v_expr_function as select id, upper(cur_code) as loud from tx;
-- NEGATIVE: a window function runs per frame, and a frame can be empty.
create view v_expr_window as select id, row_number() over (order by id) as rn from tx;
-- POSITIVE: a cast hands its operand's answer on. The value it preserves is another
-- question, which is why this column has no origins, only non-nullness.
create view v_expr_cast as select id, cur_code::varchar(4) as code from tx;
-- NEGATIVE: NULLIF answers NULL whenever its arguments compare equal.
create view v_expr_nullif as select id, nullif(cur_code, 'usdt') as code from tx;
-- POSITIVE: a computed branch proves non-nullness the way a single entry does, and
-- a union column is never NULL only where every branch proves it.
create view v_expr_union_literal as
  select id, coalesce(bank_id, 0::bigint) as bank_id from tx where amount > 0
  union all
  select id, 0::bigint from tx where amount <= 0;
-- NEGATIVE: one branch that can be NULL makes the union column nullable.
create view v_expr_union_nullable_branch as
  select id, coalesce(bank_id, 0::bigint) as bank_id from tx where amount > 0
  union all
  select id, bank_id from tx where amount <= 0;
-- POSITIVE, across a boundary: a computed column of a crossed view is the same
-- expression one step down.
create view v_barrier_expr with (security_barrier = true) as
  select id, cur_code, coalesce(bank_id, 0::bigint) as bank_filled from tx;
create view v_over_barrier_expr as select id, bank_filled from v_barrier_expr;
-- NEGATIVE: an outer join over a grouping pads the computed column with NULL the
-- same way it pads a base column.
create view v_expr_group_under_outer_join as
  select r.id, v_group.n from refund r left join v_group on v_group.cur_code = r.id::text;
-- POSITIVE: an inner join over the same grouping pads nothing.
create view v_expr_group_over_join as
  select r.id, v_group.n from refund r join v_group on v_group.cur_code = r.id::text;
-- POSITIVE: an aggregate call with ORDER BY inside is still a call, and the
-- literal arm of the COALESCE around it answers never-NULL on its own —
-- wherever the planner prints the expression from.
create view v_expr_ordered_aggregate as
  select cur_code, coalesce(string_agg(cur_code, ',' order by id), ''::text) as glued
  from tx group by cur_code;

-- ── What a cast preserves ───────────────────────────────────────────────────────
--
-- A cast is not a shape whose SQL definition is the claim, the way `COALESCE` or
-- `count` is: the value it answers is the cast's own, and PostgreSQL lets a cast
-- answer NULL for a non-NULL input. `jsonb` to `integer` answers NULL for the
-- `jsonb` null; a `CREATE CAST` whose function returns NULL answers NULL wherever
-- it likes. The plan prints the target type by name and says nothing about the
-- operand's type, so the pair is read off the operand's own shape, and a cast is
-- taken for transparent only where both ends are one family PostgreSQL defines to
-- answer a value for every input of the other — the exact numbers, the text types.

-- POSITIVE: text to varchar is binary-coercible, and a NOT NULL column stays NOT NULL.
create view v_cast_text_to_varchar as select id, cur_code::varchar as cur_code from tx;
-- POSITIVE: the widening integer casts `pg_cast` sends through a function answer a
-- value for every input, so a NOT NULL bigint stays NOT NULL through `bigint` to
-- `numeric`.
create table document (id bigint primary key, payload jsonb not null, flag boolean);
create view v_cast_int_to_numeric as select id, id::numeric as scaled from document;
-- NEGATIVE: `jsonb` to `integer` answers NULL for the `jsonb` null.
create view v_cast_jsonb_to_int as select id, payload::int as payload from document;
-- NEGATIVE: a user-defined cast whose function answers NULL for a non-NULL input.
create type mystery as enum ('a');
create function to_mystery(bigint) returns mystery
  language plpgsql immutable as $$ begin if $1 < 0 then return null; end if; return 'a'; end $$;
create cast (bigint as mystery) with function to_mystery(bigint);
create view v_cast_user_defined as select id, id::mystery as mystery_id from document;

-- POSITIVE: the IS TRUE/FALSE/UNKNOWN tests answer a boolean whatever the operand,
-- however NULL it is.
create view v_expr_is_tests as
  select id,
         flag is true as is_true, flag is not true as is_not_true,
         flag is false as is_false, flag is not false as is_not_false,
         flag is unknown as is_unknown, flag is not unknown as is_not_unknown
  from document;

-- NEGATIVE: `GROUP BY ()` groups the whole input into one group that may be empty,
-- so an aggregate over it answers NULL when the input is empty.
create view v_expr_group_by_empty as
  select min(amount) as lo, avg(amount) as mean from tx group by ();

-- POSITIVE: `count` is 0 over no rows, so it is never NULL in the grand-total and
-- subtotal rows of `GROUP BY ()`, `ROLLUP`, `CUBE` and `GROUPING SETS` alike — the
-- one aggregate SQL defines over the rows themselves rather than over their values.
-- `ROLLUP`/`CUBE`/`()` all reach the plan as a node computing `GROUPING SETS`, the
-- same node an explicit `GROUPING SETS` builds; PostgreSQL does not pull a view using
-- the explicit spelling up into the query above it, so the case is written with the
-- spellings that do flatten.
create view v_group_by_empty_count as
  select min(amount) as lo, count(*) as n from tx group by ();
create view v_group_count_rollup as
  select id, count(*) as n, count(bank_id) as some_n from tx group by rollup (id);
create view v_group_count_cube as select id, count(*) as n from tx group by cube (id);

-- ── A `WITH` name at two query levels ───────────────────────────────────────────
--
-- The plan spells a `CTE Scan` with the `WITH` query's own name and never says which
-- level it reads, so a name two `WITH` queries share is ambiguous: the reader takes
-- neither rather than read one level's column off another level's subplan. The tables
-- carry rows so that a case which crossed the wrong level would emit a tag the rows
-- contradict.

create table need (id int primary key, nn int not null, nul int);
insert into need values (1, 10, null), (2, 20, 5);
create table need_ref (id int primary key, need_id int not null references need(id), note text);
insert into need_ref values (1, 1, 'a'), (2, 2, 'b');

-- NEGATIVE: the outer `live` and the lateral `live` share a name. The true `inner_x.y`
-- is `need.nul` (nullable), but the top `live`'s subplan computes `need.nn`; a reader
-- that picked the first subplan would call it never NULL.
create view v_cte_name_shadowed as
  with live as materialized (select id as x, nn as y from need)
  select outer_live.x, inner_x.y
  from live outer_live
  join lateral (
    with live as materialized (select n.nul as y, n.id as x from need n)
    select il.x, il.y from live il
  ) inner_x on inner_x.x = outer_live.x;

-- NEGATIVE: the same shape with a relation in play. The true `inner_x.inner_v` is
-- `need.nn` (no foreign key); the top `live`'s subplan computes `need_ref.need_id`
-- (which references `need`), so a reader that picked the first subplan would lead a
-- foreign key the rows do not carry.
create view v_cte_name_shadowed_fk as
  with live as materialized (select need_ref.need_id as v from need_ref)
  select outer_live.v, inner_x.inner_v
  from live outer_live
  join lateral (
    with live as materialized (select n.nn as v from need n)
    select il.v as inner_v from live il
  ) inner_x on inner_x.inner_v = outer_live.v;

-- POSITIVE: a constant array in the stored tree (`:constvalue … [ … ]`, what a
-- `WHERE false` writes) does not break the walk, so the `WITH` query still reads.
create view v_cte_where_false as
  with live as materialized (select id, cur_code from tx)
  select live.id, live.cur_code from live where false;

-- ── A `WITH` name shared across the views a query goes through ──────────────────
--
-- The plan spells a `CTE Scan` with the `WITH` query's own name and never says which
-- view's query it is. A name the analysed view and one of its source views both define
-- — the source's materialized, so it leaves a `CTE live` subplan, the analysed view's
-- inlined, so its own tree shows no clash — cannot be pinned to either, and reading it
-- off the analysed view's map puts the source's columns behind the wrong names. The
-- data is here so a case that crossed the wrong query would emit a tag the rows
-- contradict.

create table parent (id int primary key);
create table child (id int primary key, ref int not null references parent(id), plain int not null);
insert into parent values (1);
insert into child values (1, 1, 5);

-- NEGATIVE: `v_cte_cross_view.sx` is `v_cte_cross_src.x`, a nullable `need.nul`, but the
-- source's own `live` computes `need.nn` at the position `x` stands at in the analysed
-- view's `live`.
create view v_cte_cross_src as
  with live as materialized (select id as k, nn as y, nul as x from need)
  select a.k, a.x from live a join live b using (k);
create view v_cte_cross_view as
  with live as (select id as y, nn as x from need)
  select o.y as oy, s.x as sx from live o join v_cte_cross_src s on s.k = o.y;

-- NEGATIVE: the same with a key in play. `sx` is `child.plain`, no key, but the source's
-- `live` computes `child.ref` at that position, which references `parent`.
create view v_cte_cross_src_fk as
  with live as materialized (select id as k, ref as y, plain as x from child)
  select a.k, a.x from live a join live b using (k);
create view v_cte_cross_view_fk as
  with live as (select id as y, ref as x from child)
  select o.y as oy, s.x as sx from live o join v_cte_cross_src_fk s on s.k = o.y;

-- NEGATIVE: a source reached through two views, so the clash is not direct.
create view v_cte_cross_mid as
  with live as materialized (select id as k, nn as y, nul as x from need)
  select a.k, a.x from live a join live b using (k);
create view v_cte_cross_src2 as select k, x from v_cte_cross_mid;
create view v_cte_cross_view_two as
  with live as (select id as y, nn as x from need)
  select o.y as oy, s.x as sx from live o join v_cte_cross_src2 s on s.k = o.y;

-- NEGATIVE: both `live` queries inlined, so the plan carries no subplan of that name and
-- the source's `live` leaves no trace; the clash is still refused rather than read.
create view v_cte_cross_src_once as
  with live as (select id as k, nul as x from need)
  select k, x from live;
create view v_cte_cross_view_inlined as
  with live as (select id as y, nn as x from need)
  select o.y as oy, s.x as sx from live o join v_cte_cross_src_once s on s.k = o.y;

-- ── A `WITH` name reached through a source the surface does not read ─────────────
--
-- A `WITH` name can stand in a view outside the surface, or in a SQL function the view
-- inlines, where neither its tree nor its sources are read. Nothing then names the owner
-- of the `CTE <name>` subplan the plan carries, so the subplan is read only where it is
-- proved to be the analysed view's own query by its columns' origins, position for
-- position (`provedSubplan`). The data is here so a wrong reading would emit a tag the
-- rows contradict.

create schema lab_other;
set search_path = lab_other;
-- A source view outside the surface (its tree is never read for the surface's views).
create view src_os as
  with live as materialized (select id as k, nn as y, nul as x from lab.need)
  select a.k, a.x from live a join live b using (k);
-- The same shape as the analysed view's own `live`: the origins line up, so the subplan
-- is read correctly even though it is another query's.
create view src_coinciding as
  with live as materialized (select id as y, nn as x from lab.need)
  select a.y, a.x from live a join live b using (y);
-- The key variant's source.
create view src_os_fk as
  with live as materialized (select id as k, ref as y, plain as x from lab.child)
  select a.k, a.x from live a join live b using (k);
set search_path = lab;

-- NEGATIVE: `sx` is `lab_other.src_os.x`, a nullable `need.nul`; the source's own `live`
-- prints three columns where the analysed view's has two, so no subplan is proved.
create view v_cte_foreign_view as
  with live as (select id as y, nn as x from need)
  select o.y as oy, s.x as sx from live o join lab_other.src_os s on s.k = o.y;
-- NEGATIVE: and with a key: `sx` is `child.plain`, no key, where the foreign `live`'s
-- matching position computes `child.ref`.
create view v_cte_foreign_view_fk as
  with live as (select id as y, ref as x from child)
  select o.y as oy, s.x as sx from live o join lab_other.src_os_fk s on s.k = o.y;
-- POSITIVE: the foreign subplan's origins line up position for position, so it is read
-- and the column is the real `need.nn` — not NULL.
create view v_cte_coinciding as
  with live as (select id as y, nn as x from need)
  select o.y as oy, s.x as sx from live o join lab_other.src_coinciding s on s.y = o.y;

-- NEGATIVE: an inlined `STABLE` SQL function with its own `live`, its columns out of
-- step with the analysed view's.
create function f_live() returns table (x int, y int) language sql stable as $$
  with live as materialized (select nn as x, nul as y from need) select x, y from live $$;
create view v_cte_function_lateral as
  with live as (select id as y, nn as x from need)
  select o.y as oy, s.y as sy from live o cross join lateral f_live() s;
create view v_cte_function as
  with live as (select id as y, nn as x from need)
  select o.y as oy, s.y as sy from live o, f_live() s;
-- NEGATIVE: the same with a key in play.
create function f_live_fk() returns table (x int, y int) language sql stable as $$
  with live as materialized (select ref as x, plain as y from child) select x, y from live $$;
create view v_cte_function_fk as
  with live as (select id as y, ref as x from child)
  select o.y as oy, s.x as sx from live o cross join lateral f_live_fk() s;

-- ── A foreign `WITH` whose columns are swapped ──────────────────────────────────
--
-- A subplan can match the analysed view's own `WITH` query by every column's origin and
-- still be another query's, whose columns carry other names in another order. The
-- column's position is looked up by name in the analysed view's own map, so the scan is
-- read only where it is this view's own range-table entry reading its `WITH` query
-- (`cteRefAliases`, from the tree's `RTE_CTE`). Here the origins line up as `[nul, nn]`
-- both ways, but the source's names are `[q, p]` where the view's are `[p, q]`.

create view v_cte_swap_src as
  with live as materialized (select nul as q, nn as p from need)
  select a.q, a.p from live a join live b on a.q is not distinct from b.q;
create view v_cte_swap as
  with live as (select nul as p, nn as q from need)
  select o.p as op, s.q as sq, s.p as sp
  from live o join v_cte_swap_src s on s.p = o.q;

-- NEGATIVE: the same with a key. The source's `live` computes `[plain, ref]`; the view's
-- own `live` computes `[plain, ref]` too, so the origins line up, but the foreign names
-- are `[q, p]` where the view's are `[p, q]` and `sq` — really `plain` — must not be led
-- to `parent` over a `ref` read from the wrong position.
create view v_cte_swap_src_fk as
  with live as materialized (select plain as q, ref as p from child)
  select a.q, a.p from live a join live b on a.q is not distinct from b.q;
create view v_cte_swap_fk as
  with live as (select plain as p, ref as q from child)
  select o.p as op, s.q as sq, s.p as sp
  from live o join v_cte_swap_src_fk s on s.p = o.q;

-- ── A `WITH` name shared with a query whose alias matches ───────────────────────
--
-- The alias a `CTE Scan` carries is only a name, and a source and the view can both
-- write the same one: `live l` in both. What places the scan is that a plan carries a
-- `CTE Scan` only for a `WITH` query PostgreSQL materializes, and the view's own
-- `WITH` query of that name (its `:ctematerialized`, `:cterefcount`, `:cterecursive`)
-- says whether it is one of those.

-- NEGATIVE: the view's own `live` is referenced once, so the default inlines it and it
-- has no scan; the source's `live` (referenced twice, materialized) is the only one, and
-- its columns are `q, p` where the view's are `p, q`.
create view v_cte_alias_src as
  with live as materialized (select nul as q, nn as p from need)
  select l.q, l.p from live l join live l2 on l.q is not distinct from l2.q;
create view v_cte_alias as
  with live as (select nul as p, nn as q from need)
  select l.p as op, s.q as sq, s.p as sp
  from live l join v_cte_alias_src s on s.p = l.q;

-- NEGATIVE: both `live` queries are referenced twice, so both materialize and the plan
-- carries two `CTE live` subplans; nothing says which a scan reads.
create view v_cte_ab_src as
  with live as materialized (select nul as q, nn as p from need)
  select l.q, l.p from live l join live l2 on l.q is not distinct from l2.q;
create view v_cte_ab as
  with live as (select nul as p, nn as q from need)
  select a.p as op, b.q as oq
  from live a join live b on a.p = b.p
  join v_cte_ab_src s on s.p = a.q;

-- POSITIVE: a `WITH` query referenced once is inlined, so its columns come straight off
-- the base relation and know nothing of a `CTE Scan`.
create view v_cte_ref_once as
  with live as (select id as p, nn as q from need)
  select p, q from live;
-- POSITIVE: `NOT MATERIALIZED` inlines even a repeated `WITH` query.
create view v_cte_not_materialized as
  with live as not materialized (select id as p, nn as q from need)
  select a.p, a.q from live a join live b on a.p = b.p;
-- NEGATIVE: a `WITH` query the tree reads as inlined, but a volatile body materializes:
-- the plan carries a scan of it, and the reader refuses rather than trust the guess.
create view v_cte_volatile as
  with live as (select nul as p, nn as q, random() as r from need)
  select p, q from live;
-- NEGATIVE: a recursive `WITH` reads its own output as one tagged stream.
create view v_cte_recursive as
  with recursive walk as (
    select id, nul from need where id = 1
    union all
    select n.id, n.nul from need n join walk w on w.id = n.id
  )
  select id, nul from walk;

-- ── A computed value from the nulled side of an outer join ──────────────────────
--
-- A relation with no base column — a literal, a `CAST`, a `CASE`, a `COALESCE`, an
-- `IS` test — is printed by the join that nulls its input, and the join nulls it in
-- every padded row. The expression rules must not claim it never NULL there, and a
-- `UNION ALL` discriminator read from a nulled side is no discriminator.

create view v_oj_expr_src as
  select id, 'x'::text as c, '5'::int as n, (id is null) as f, (id is distinct from 0) as g,
         case when id > 0 then 'y' else 'z' end as cs, coalesce(id, 7) as co, greatest(id, 1) as gr
  from need;
-- NEGATIVE: every computed column of the nulled side is NULL wherever the join pads.
create view v_oj_expr as
  select a.id as aid, s.c, s.n, s.f, s.g, s.cs, s.co, s.gr
  from need a left join v_oj_expr_src s on s.id = a.id;
-- NEGATIVE: a FULL join leaves both sides nullable.
create view v_oj_full as
  select a.id as aid, s.c, s.n from need a full join v_oj_expr_src s on s.id = a.id;
-- POSITIVE: a literal computed above the join is not nulled by it.
create view v_oj_above as
  select a.id as aid, 'z'::text as lit from need a left join v_oj_expr_src s on s.id = a.id;
-- POSITIVE: an expression over the preserved side is not nulled.
create view v_oj_preserved as
  select a.id as aid, coalesce(a.id, 0) as preserved from need a left join v_oj_expr_src s on s.id = a.id;

-- NEGATIVE: a `UNION ALL` discriminator on the nulled side is no discriminator, and its
-- column is NULL wherever the join pads.
create view v_oj_union_src as
  select 'a'::text as src, id, nn from need
  union all
  select 'b'::text, id, nn from need;
create view v_oj_union as
  select a.id as aid, u.src from need a left join v_oj_union_src u on u.id = a.id;

-- ── Index-backed columns ───────────────────────────────────────────────────────
--
-- A plain view column is index-backed when the base column it proxies is a key column
-- of a usable, non-partial index, and the plan's path from the view's output to that
-- scan has no node a condition cannot be pushed through. Each condition has a positive
-- and a negative case here; the fixture is rebuilt from this file on every supported
-- major, so a plan shape that moves is a failure rather than a guess.

create table idx_lab (
  id bigint primary key,       -- first key position of the primary key
  later text not null,         -- later key position of a composite index
  group_key text not null,     -- a grouping key
  no_index text not null,      -- no index at all
  only_partial text,           -- a partial index only
  only_expression text,        -- an expression index only
  include_only text,           -- an INCLUDE column only
  invalid_only text            -- an index that is not valid
);
create index idx_lab_id_later_key on idx_lab (id, later);
create index idx_lab_group_key_idx on idx_lab (group_key);
create index idx_lab_partial_idx on idx_lab (only_partial) where only_partial is not null;
create index idx_lab_expression_idx on idx_lab (lower(only_expression));
create index idx_lab_include_idx on idx_lab (id) include (include_only);
create index idx_lab_invalid_idx on idx_lab (invalid_only);
-- The fixture records an index PostgreSQL knows but will not use.
update pg_index set indisvalid = false where indexrelid = 'idx_lab_invalid_idx'::regclass;

-- POSITIVE: the primary key's only column, a composite index's later key column, and a
-- grouping key; NEGATIVE: a column with no index beside them.
create view v_idx_plain as select id, later, group_key, no_index from idx_lab;
-- POSITIVE: a view over a view is flattened to the same scans.
create view v_idx_over_view as select id, later from v_idx_plain;
-- POSITIVE: a grouping key proxies; the aggregate beside it does not.
create view v_idx_group as
  select group_key, count(*) as n from idx_lab group by group_key;
-- NEGATIVE: an index exists under each column, but none a condition on every row can use.
create view v_idx_partial as select only_partial from idx_lab;
create view v_idx_expression as select only_expression from idx_lab;
create view v_idx_include as select include_only from idx_lab;
create view v_idx_invalid as select invalid_only from idx_lab;
-- NEGATIVE: a window function on the path. The partition key is selected beside it so
-- that the window is the view's own select list rather than a subquery the reader cannot
-- pin.
create view v_idx_window as
  select id, group_key, row_number() over (partition by group_key order by id) as rn
  from idx_lab;
-- NEGATIVE: a LIMIT inside the view.
create view v_idx_limit as select id from idx_lab order by id limit 10;
-- NEGATIVE: a DISTINCT ON de-duplicates on `id` alone, which is a strict subset of the
-- output; the ORDER BY on a column no index provides keeps a Sort in every regime.
create view v_idx_distinct_on as
  select distinct on (id) id, later, no_index from idx_lab order by id, no_index;
-- NEGATIVE: a set-returning function in the select list.
create view v_idx_srf as
  select id, unnest(array[id, id + 1]) as v from idx_lab;
-- POSITIVE: a set-returning function only in the input of a semi join, which emits the
-- outer side's column and never the inner side's.
create view v_idx_srf_semi as
  select t.id from idx_lab t where t.id in (select u.v from unnest(array[1, 2]) u(v));
-- POSITIVE: every branch of the UNION ALL carries an indexed base column.
create view v_idx_union_all as
  select id from idx_lab where id > 0
  union all
  select id from idx_lab where id < 0;
-- NEGATIVE: one branch of the UNION ALL carries a base column with no index.
create table idx_unindexed (id bigint not null, later text not null);
create view v_idx_union_mixed as
  select id from idx_lab
  union all
  select id from idx_unindexed;
-- A set operation's select list names its leftmost branch only; every branch is read for
-- each column.
-- POSITIVE: a UNION whose every branch reaches the index, the second through a subquery
-- that is pulled up.
create view v_idx_union_branches_indexed as
  select id from idx_lab where id > 0
  union
  select q.id from (select x.id from idx_lab x where x.id < 0) q;
-- NEGATIVE: the second branch reads `id` through a row-preserving fence, which takes no
-- condition from above and whose trivial scan the plan drops.
create view v_idx_union_fence_branch as
  select id from idx_lab where id > 0
  union all
  select q.id from (select x.id from idx_lab x where x.id < 0 offset 0) q;
-- NEGATIVE for `other_id` only: the second branch reads it through a lateral
-- `DISTINCT … OFFSET 0`, which is no fence and which a plan may print flattened or kept,
-- so the column is refused; `id` is read from the table in both branches and stays backed.
create view v_idx_union_lateral_distinct as
  select a.id, b.id as other_id
  from idx_lab a join idx_lab b on b.group_key = a.group_key and b.id <> a.id
  union
  select a.id, o.id
  from idx_lab a
       cross join lateral (
         select distinct x.id from idx_lab x
         where x.group_key = a.group_key and x.id <> a.id
         offset 0
       ) o;
-- POSITIVE: the leftmost branch is read column by column, as a single query is: `id` is read
-- from the table, and the de-duplicating subquery the branch joins to is no level `id`
-- stands on, so `id` is not refused (as in the same query without the union).
create view v_union_leftmost_branch_by_column as
  select a.id
  from idx_lab a join (select distinct x.group_key from idx_lab x) d on d.group_key = a.group_key
  union all
  select id from idx_lab;
-- NEGATIVE: a fence in the third branch of a three-way UNION ALL.
create view v_idx_union_fence_third_branch as
  select id from idx_lab where id > 0
  union all
  select id from idx_lab where id < -10
  union all
  select q.id from (select x.id from idx_lab x where x.id between -10 and 0 offset 0) q;
-- NEGATIVE: a set operation inside a `FROM` subquery, whose second branch reads a fence.
create view v_idx_union_in_from_fence as
  select s.id
  from (
    select id from idx_lab where id > 0
    union all
    select q.id from (select x.id from idx_lab x where x.id < 0 offset 0) q
  ) s;
-- NEGATIVE: a set operation inside a `WITH` query the view inlines, whose second branch
-- reads a de-duplicating subquery a plan may print either way: refused.
create view v_union_in_with_flattened as
  with u as (
    select id from idx_lab where id > 0
    union all
    select q.id from (select distinct x.id from idx_lab x where x.id < 0) q
  )
  select id from u;
-- A union column refused for a branch a plan may print either way keeps its relation, as a
-- column of a single query does: the stored tree traces it in every branch, and every branch
-- authorises the same target.
create view v_union_flattened_branch_keeps_relation as
  select cur_code from tx
  union all
  select q.cur_code from (select distinct w.cur_code from wallet w) q;
-- POSITIVE and NEGATIVE of a materialized view's own indexes: the origin read stops at
-- the scan of the stored copy, and only the columns it indexes are backed there.
create materialized view m_idx as select id, later from idx_lab;
create index m_idx_later_idx on m_idx (later);
create view v_over_m_idx as select id, later from m_idx;

-- A relation whose referencing side is a view: the backward relation's list and
-- connection fields are withheld unless every referencing view column is index-backed.
create table idx_target (id bigint primary key);
create table idx_ref (
  id bigint primary key,
  target_id bigint not null references idx_target(id),
  unindexed_id bigint not null references idx_target(id)
);
create index idx_ref_target_id_idx on idx_ref (target_id);
create view v_idx_ref_indexed as select target_id from idx_ref;
create view v_idx_ref_unindexed as select unindexed_id from idx_ref;

-- NEGATIVE: the DISTINCT ON key covers the sort key and the output, so the plan alone
-- cannot tell it from a plain DISTINCT; the view's stored tree can.
create view v_idx_distinct_on_covered as
  select distinct on (id) id, later from idx_lab order by id, later;
-- NEGATIVE: an index serves the DISTINCT ON ordering, so no Sort Key is printed; the
-- stored tree still says DISTINCT ON.
create view v_idx_distinct_on_indexed_order as
  select distinct on (id) id, later from idx_lab order by id;
-- NEGATIVE: a TABLESAMPLE is a Sample Scan on the path.
create view v_idx_sample as select id from idx_lab tablesample system (10);
-- A `WITH` query PostgreSQL materializes takes no condition from above: its `CTE Scan` keeps
-- the condition as a `Filter`. One it inlines is pulled up, and the condition reaches the scan.
-- NEGATIVE: `MATERIALIZED`.
create view v_idx_cte_materialized as
  with q as materialized (select id from idx_lab)
  select q.id from q;
-- NEGATIVE: a default `WITH` query referenced twice is materialized.
create view v_idx_cte_twice as
  with q as (select id from idx_lab)
  select a.id from q a join q b on b.id = a.id;
-- NEGATIVE: a default `WITH` query referenced once is materialized while its body calls a
-- volatile function.
create view v_idx_cte_volatile as
  with q as (select id from idx_lab where random() >= 0)
  select q.id from q;
-- POSITIVE: a default `WITH` query referenced once is inlined.
create view v_idx_cte_inlined as
  with q as (select id from idx_lab)
  select q.id from q;
-- POSITIVE: `NOT MATERIALIZED` is inlined however often it is referenced.
create view v_idx_cte_not_materialized as
  with q as not materialized (select id from idx_lab)
  select a.id from q a join q b on b.id = a.id;

-- NEGATIVE: the referencing columns of a composite key have two single-column indexes,
-- not one index of both, so the backward relation stays closed even though each column
-- is index-backed on its own.
create table idx_composite_target (a bigint, b bigint, primary key (a, b));
create table idx_composite_ref (
  id bigint primary key,
  a bigint not null,
  b bigint not null,
  foreign key (a, b) references idx_composite_target (a, b)
);
create index idx_composite_ref_a_idx on idx_composite_ref (a);
create index idx_composite_ref_b_idx on idx_composite_ref (b);
create view v_idx_composite_two_single as select a, b from idx_composite_ref;
-- POSITIVE: one composite index covers both referencing columns.
create table idx_pair_target (a bigint, b bigint, primary key (a, b));
create table idx_pair_ref (
  id bigint primary key,
  a bigint not null,
  b bigint not null,
  foreign key (a, b) references idx_pair_target (a, b)
);
create index idx_pair_ref_ab_idx on idx_pair_ref (a, b);
create view v_idx_pair_composite as select a, b from idx_pair_ref;

-- ── A relation through EXISTS filters, a union, and views the plan cannot read ───
--
-- A relation stands on a base column's real foreign key, whatever filters the rows the
-- column arrives in. Where the plan leaves a column unread — read from a grouping `WITH`
-- query PostgreSQL may or may not pull up — the view's stored tree traces it, through
-- every plain view on the way by that view's own tree, and never through a materialized
-- view. Every way a column that reaches a relation is led to no key of it is named.

create table route (
  id bigint primary key,
  cur_code text not null references currency(code),
  amount numeric not null
);
create table loose (id bigint primary key, cur_code text not null);
create view v_route_live as select r.id, r.cur_code, r.amount from route r where r.amount > 0;
create view v_route_live_again as select id, cur_code, amount from v_route_live;
create view v_route_renamed as select id, cur_code as code, amount from route;
create view v_route_wrapped as select id, upper(cur_code) as cur_code, amount from route;
create materialized view m_route as select id, cur_code, amount from route;

-- POSITIVE: the base relation joined to another and filtered by EXISTS and NOT EXISTS
-- still proxies its own columns, and their keys stand.
create view v_route_exists as
  select r.id, r.cur_code, c.title
  from route r join currency c on c.code = r.cur_code
  where exists (select 1 from wallet w where w.cur_code = r.cur_code)
    and not exists (select 1 from refund f where f.id = r.id);
-- POSITIVE: a grouping `WITH` query the plan may print two ways, read through one plain
-- view: the plan refuses the column, and the stored trees trace it to `route.cur_code`.
create view v_route_grouped_one_hop as
  with totals as (select cur_code, sum(amount) as total from v_route_live group by cur_code)
  select totals.cur_code, piece.n
  from totals cross join lateral unnest(array[totals.total]) piece(n);
-- POSITIVE: the same through two plain views.
create view v_route_grouped_two_hops as
  with totals as (select cur_code, sum(amount) as total from v_route_live_again group by cur_code)
  select totals.cur_code, piece.n
  from totals cross join lateral unnest(array[totals.total]) piece(n);
-- POSITIVE: a view that renames the column still hands the reference on.
create view v_route_grouped_renamed as
  with totals as (select code, sum(amount) as total from v_route_renamed group by code)
  select totals.code, piece.n
  from totals cross join lateral unnest(array[totals.total]) piece(n);
-- NEGATIVE: the view under it wraps the column in an expression, which its tree traces
-- to nothing: `through-an-unfollowed-view`.
create view v_route_grouped_wrapped as
  with totals as (select cur_code, sum(amount) as total from v_route_wrapped group by cur_code)
  select totals.cur_code, piece.n
  from totals cross join lateral unnest(array[totals.total]) piece(n);
-- NEGATIVE: a materialized view under it is never crossed: `through-a-materialized-view`.
create view v_route_grouped_materialized as
  with totals as (select cur_code, sum(amount) as total from m_route group by cur_code)
  select totals.cur_code, piece.n
  from totals cross join lateral unnest(array[totals.total]) piece(n);
-- NEGATIVE: a union whose branches reference different tables: `union-branches-share-no-key`.
create view v_union_different_targets as
  select cur_code as code from tx union all select region_code from store;
-- NEGATIVE: an outer join's merged `USING` column is either side's value, and `loose`
-- carries no key: the plan prints a `COALESCE` and the tree traces nothing.
create view v_full_join_using as
  select cur_code from route full join loose using (cur_code);

-- ── A row-preserving fence: `OFFSET 0` with no `LIMIT` ─────────────────────────
--
-- PostgreSQL never pulls a subquery with an `OFFSET` up, and drops an `OFFSET` that is the
-- constant `0` without a `LIMIT` from the plan, so the subquery keeps a boundary of its own
-- by rule and returns every row it reads. Each fenced view has an unfenced twin, the same
-- query without the `OFFSET 0`, and derives exactly what the twin derives: the fence adds no
-- proof and removes none.
--
-- POSITIVE: the fenced scan is trivial and `setrefs.c` removes it; the plan is the twin's.
create view v_fence_bare as
  select q.id, q.bank_id
  from (select t.id, t.bank_id from tx t where t.bank_id is not null offset 0) q;
create view v_fence_bare_twin as
  select q.id, q.bank_id
  from (select t.id, t.bank_id from tx t where t.bank_id is not null) q;
-- POSITIVE: a qualifier above the fence keeps its `Subquery Scan`, which is crossed by the
-- subquery's own column names; `amount`, read only by the qualifier, is a column nobody
-- above the scan selects.
create view v_fence_kept as
  select q.id, q.cur_code
  from (select t.id, t.cur_code, t.amount from tx t offset 0) q
  where q.amount > 0;
create view v_fence_kept_twin as
  select q.id, q.cur_code
  from (select t.id, t.cur_code, t.amount from tx t) q
  where q.amount > 0;
-- POSITIVE: the kept fence under a join, whose key pins the other side.
create view v_fence_join as
  select q.id, b.title
  from (select t.id, t.bank_id, t.amount from tx t offset 0) q
       join bank b on b.id = q.bank_id
  where q.amount > 0;
create view v_fence_join_twin as
  select q.id, b.title
  from (select t.id, t.bank_id, t.amount from tx t) q
       join bank b on b.id = q.bank_id
  where q.amount > 0;
-- POSITIVE: an open queue read before a lateral lookup, both fenced, every column of both
-- selected: both scans are trivial and removed, and the plan is the twin's.
create view v_fence_lateral as
  select queue.id, account.title, queue.bank_id
  from (select t.id, t.bank_id from tx t where t.bank_id is not null offset 0) queue
       cross join lateral (select b.title from bank b where b.id = queue.bank_id offset 0) account;
create view v_fence_lateral_twin as
  select queue.id, account.title, queue.bank_id
  from (select t.id, t.bank_id from tx t where t.bank_id is not null) queue
       cross join lateral (select b.title from bank b where b.id = queue.bank_id) account;
-- The one shape where the fenced view derives less than its twin: a qualifier above the
-- lateral fence keeps its `Subquery Scan`, and the equality that ties the lookup to the
-- queue row stands inside it, parameterised by the queue. The key reader reads an inner
-- join's equalities where the join prints them; it does not take them from inside a
-- boundary it crosses, so the join is not shown to keep one row per queue row and the key is
-- not derived. The twin, pulled up, prints the equality at the join.
create view v_fence_lateral_kept as
  select queue.id, account.title
  from (select t.id, t.bank_id from tx t where t.bank_id is not null offset 0) queue
       cross join lateral (select b.title from bank b where b.id = queue.bank_id offset 0) account
  where account.title > '';
create view v_fence_lateral_kept_twin as
  select queue.id, account.title
  from (select t.id, t.bank_id from tx t where t.bank_id is not null) queue
       cross join lateral (select b.title from bank b where b.id = queue.bank_id) account
  where account.title > '';
-- POSITIVE: the literal `0` however it is spelled: a `bigint` cast, a string.
create view v_fence_cast as
  select q.id from (select t.id from tx t offset 0::bigint) q;
create view v_fence_string as
  select q.id from (select t.id from tx t offset '0') q;
-- NEGATIVE: what is not a fence keeps the refusal of a query a plan may spell either way —
-- an `OFFSET` other than the literal `0`, an expression, `NULL`, any `LIMIT`, and a fence
-- over a de-duplication, a grouping or a set operation.
create view v_fence_offset_one as
  select q.id from (select t.id from tx t offset 1) q;
create view v_fence_offset_expression as
  select q.id from (select t.id from tx t offset 1 - 1) q;
create view v_fence_offset_null as
  select q.id from (select t.id from tx t offset null) q;
create view v_fence_limit as
  select q.id from (select t.id from tx t limit 10 offset 0) q;
create view v_fence_limit_all as
  select q.id from (select t.id from tx t limit all offset 0) q;
create view v_fence_distinct as
  select q.id from (select distinct t.id from tx t offset 0) q;
create view v_fence_group as
  select q.id from (select t.id from tx t group by t.id offset 0) q;
create view v_fence_union as
  select q.id
  from (select t.id from tx t union all select r.id from refund r offset 0) q;
-- NEGATIVE: two subqueries of one name. A kept `Subquery Scan` is spelled by that name and
-- nothing else, so neither is a fence the plan can be read through.
create view v_fence_name_twice as
  select q.id
  from (select t.id from tx t offset 0) q
  where exists (select 1 from (select r.id from refund r offset 0) q where q.id = 1);
-- NEGATIVE: another query's subquery under the fence's name. `v_fence_foreign_name_source`
-- keeps a fence of its own, also called `q`, whose columns are named the other way round:
-- its `id` is `tx.bank_id`, nullable. `v_fence_foreign_name`'s own fence `q` is trivial, so
-- its scan is removed, and the plan's one `Subquery Scan on q` is the source view's, over a
-- select list whose base columns line up with the fence's position for position. The name
-- is spelled twice in the trees the plan expands, so the scan is no fence's: the source
-- view's column is refused, and nothing is claimed of `wid`.
create view v_fence_foreign_name_source as
  select q.id
  from (select t.id as bank_id, t.bank_id as id from tx t offset 0) q
  where q.bank_id > 0;
create view v_fence_foreign_name as
  select q.id, q.bank_id, s.id as wid
  from (select t.id, t.bank_id from tx t offset 0) q
       cross join v_fence_foreign_name_source s;
