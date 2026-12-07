# @graphile-contrib/view-constraints

An opt-in PostGraphile v5 plugin that derives a view's foreign keys, primary
key, and non-null columns from PostgreSQL's query plan and system catalogs.

## Install

```sh
npm install @graphile-contrib/view-constraints
```

## Use

```ts
import { PgViewConstraintsPlugin } from '@graphile-contrib/view-constraints'

export default {
  plugins: [PgViewConstraintsPlugin()]
}
```

The plugin runs before `PgFakeConstraintsPlugin`, which turns the derived tags
into relations in the generated schema.

Pass `declare: false` only to inspect a `report` without changing the schema: a schema in
which something stands on a derived key — a relational `@interface` whose variant is a
view, say — is not built without the tags that declare it. Pass `indexes: true` to derive
which view columns are backed by an index (see "Index-backed columns").

## Which views are read

A view of the service's schemas is derived when it is on the surface the service's role
sees:

- a plain view some column of which the role may `SELECT`;
- a plain view the role may not read, whose row type is the result — alone or as a
  `SETOF` — of a function in the service's schemas that the role may `EXECUTE`: the type
  is published as that function's result, and its key and relations are the surface's
  whether or not the role may select from the view;
- every materialized view.

Each derived view carries which of the three it is as its `reach`: `selectable`,
`returned` or `stored`.

A plain view the role reads is planned on the service's own connection. A plain view
reached only through a function, and a materialized view's defining query, are planned
on the service's privileged connection (`superuserConnectionString`), since `EXPLAIN` asks
for the privilege the role lacks. What that connection's role needs differs: for a
materialized view, `SELECT` on the sources of its defining query; for a returned view,
`SELECT` on the view itself — `EXPLAIN` checks the view's own privilege before it plans
the sources with the view owner's rights, so a role that reads only the sources is
refused, and the view is listed in the report's `failures`. The view's owner has both.
Where the service names no privileged connection, such a view is listed in the report's
`skipped` with the reason. A plain view reached neither way — no readable column, no
executable function of the service's schemas returning its rows — is not read.

This rule is for views. A table is on the surface, as the referencing half of "A relation
to a projection", only when the role may read some column of it; a table returned by a
function is not read for that. Its own key and foreign keys need no derivation:
PostGraphile publishes them from the catalog.

## Row identity

A view's `@primaryKey` is a set of its columns that no two rows share and that is
never `NULL` (`PgFakeConstraintsPlugin` makes every key column non-null). Keys are
worked out bottom-up over the plan:

| Node                                                          | Its unique column sets                                                                                                                                          |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a relation scan                                               | its primary key and unique indexes (`pg_index`; not partial, expression or deferrable ones)                                                                     |
| a block of inner joins                                        | a key of each of the fewest row sources whose rows determine every other source's through the `column = column` / `column = literal` equalities the plan prints |
| a `Left` / `Right` join                                       | the preserved side's keys where it determines the other side                                                                                                    |
| a `Semi` / `Anti` join                                        | the keys of the side it emits                                                                                                                                   |
| `Aggregate` / `Group` with a `Group Key` of columns, `Unique` | the group key or every column, and the input's keys it contains                                                                                                 |
| a `UNION ALL`                                                 | a key of every branch plus a column each branch fills with its own non-`NULL` text literal                                                                      |
| anything else                                                 | none                                                                                                                                                            |

Below a join, what a grouping, a de-duplication, a `LIMIT` or a window makes unique
is only used to show the join does not multiply rows: whether the planner keeps a
`Subquery Scan` over such a subquery depends on the join method. A key is never
read across a cast. Only a key that is one base relation's own can be the target
of a relation to a projection.

The reader keeps at most 64 keys per node and assembles a key from at most 4 relations
(`KEYS_PER_NODE`, `RELATIONS_PER_KEY` in `plan-keys.ts`). Both are caps on how much work
one plan may be asked for, not on what is true: a key beyond them is missed, never
claimed. A view whose rows are told apart only by a wider key, or by more relations
together, is left without a derived `@primaryKey` or `@unique`, and the plan proves
nothing false.

## Uniqueness

Where the plan proves a set of the view's columns no two rows share but that set is
not also never-`NULL`, the view carries a `@unique` tag rather than a `@primaryKey`.
The key is the same reading of the plan — a base relation's unique index or primary
key carried without a multiplying join, a group key, a `DISTINCT` — and a
`@unique` is what declares it where a key column may be `NULL`: `PgFakeConstraintsPlugin`
makes a `@primaryKey` column non-null and leaves a `@unique` column as it is, and
PostgreSQL's own uniqueness admits a `NULL` beside anything (a `UNIQUE` index admits
any number of `NULL`s), so declaring a nullable key is sound where declaring it
non-null would not be. A key an outer join can null is no row identity for either tag
— the padded rows carry the same `NULL`, which tells none of them apart — so the same
guard a `@primaryKey` is taken under yields neither, and the plan's own set is named
in the view's notes. A key holding a column whose plan reading was refused — one read
from a `WITH` query a plan may spell either way — yields neither either: whether that
column is never `NULL` is what the plan cannot say. Of the keys it **derives**, a view
gets the `@primaryKey` or the
`@unique` and never both: a key whose every column is never `NULL` is the `@primaryKey`
of "Row identity", and only where no such key exists does the `@unique` stand. This is
the derived pair alone. A hand-written `@primaryKey` the derivation does not match is
left where it is, and a derived `@unique` may stand beside it — a table carries a
primary key and a unique constraint at once, and the two say different things. Pass
`deriveUnique: false` to `PgViewConstraintsPlugin` to leave `@unique` underived, for
instance to keep the generated schema's row-lookup fields to the primary keys alone.

## A relation to a projection

Where a published view is a row of a base relation — its `@primaryKey` is that
relation's own unique key, carried — a relation to that key is led to the view too,
beside the relation to the table. The referencing half is either a relation derived
for a view, or a real `convalidated` foreign key of a table of the same surface (a
table in one of the service's schemas some column of which the role may read). The
relation is nullable.

Exactly one view of the surface may be a row of the key: with several, nothing is
led and the view or table names the refusal `more-than-one-projection-carries-the-key`
and the candidates. A `returned` view is counted only where no `selectable` or `stored`
view is a row of the same key: it adds the relations the role reaches through the
function, and never refuses a key a view the role reads already carries — beside such a
view it is not a candidate, and the relation is led to the readable one. A view
published as an `@enum`, and one whose hand-written `@primaryKey` names other columns,
is no candidate. A view is not led to its own row
over the very columns it carries. A table's foreign key itself is left to
`PgRelationsPlugin`; only the relation to the projection is declared, and not where
the table already states the same reference by hand.

## The foreign keys behind a relation

A relation of a plain view led from real foreign keys says which: its `@foreignKey`
carries `|@backedBy <schema>.<table>.<constraint>`, one name per branch read
(a `UNION`'s), sorted.

```
@foreignKey (cur_code) references lab.currency (code)|@backedBy lab.tx.tx_cur_code_fkey
```

The keys named there are what guarantees the target row exists for every view row
whose key columns are not `NULL`: the view column carries the base column's value, and
the base column's key holds that row to its target. A reader that wants to know — for
instance whether the relation can be published non-null — re-reads the named
constraints in `pg_constraint` (validated, enforced, not deferrable); the tag says
where to look and claims nothing on its own. PostGraphile itself ignores it.

No `@backedBy` is written where a branch is authorised by anything but a foreign key to
the same target — a carried primary key, whose relation is the base row's own identity,
or a relation to a projection — nor on a materialized view, whose stored row outlives
the row its key referenced. A hand-written `@foreignKey` for a reference this plugin
derives is not declared a second time; it gains the `|@backedBy` the derivation found,
unless it states one of its own, and is otherwise left as written.

## Why a relation is not derived

A relation is led from where a column's value comes from, read once — the plan's reading,
shared with non-nullness, keys and index backing, and where the plan leaves a column unread,
the view's stored tree — and nothing a row filter does changes that value: a join, an
`EXISTS` or a `NOT EXISTS` drops rows and keeps the column the base column's proxy. A
`UNION ALL` is led where every branch authorises the same target, a `GROUP BY` key is the
column it groups by, and a column read from a grouping `WITH` query or subquery the plan may
print either way (see "Non-nullness") is traced by the stored tree through every plain view
on the way to the base table, each view by its own tree. A set operation's column — a
`UNION`, `UNION ALL`, `INTERSECT` or `EXCEPT`, a recursive `WITH` query's two terms, at the
view's top, in a subquery, a `WITH` query or a view on the way — is traced into every branch
at the same position, and led by the same rule as the plan's union: only to a target every
branch authorises. The trace takes only a bare column reference: an expression, an aggregate,
and an outer join's merged `USING` column — a `COALESCE` of both sides, either of which may
hold a value the target does not — end it with nothing, in any branch for the whole column,
and the column's own refusal (`not-a-column-reference`, …) names that. The nulled side of an
outer join passes, because a foreign key allows `NULL`.

A column that reaches a relation and is still led to no key of it says why in
`ViewDerivation.relationRefusals` (`RELATION_REFUSALS`), in the view's notes, and in the
report's census:

| Refusal                       | The column                                                                                                                                                     |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `union-branches-share-no-key` | is a union's column whose branches proxy base columns that carry keys, but no target every branch authorises — `UNION ALL` over two different targets          |
| `through-a-materialized-view` | is read from a materialized view, which carries no key and whose stored row outlives the row its source's key referenced; the trace never crosses one          |
| `through-an-unfollowed-view`  | was left unread by the plan and traced by the stored tree to a view whose own tree traces it no further: its column is an expression, or its tree was not read |

A column whose base column carries no key has nothing to prove and names no refusal.

## Non-nullness

A column is `@notNull` when it proxies a base column that is never `NULL` where it
is read — `attnotnull`, or a qualifier of the plan rejects the `NULL`: a conjunct
`column IS NOT NULL`, or `column = …` through a strict operator (read only while
every `=` in the database is strict) — and no outer join, `NULL` union branch or
`GROUPING SETS` row puts a `NULL` in. A materialized view is read by the same rule: its
stored copy of an entry that was never `NULL` holds no `NULL` either, so the column its
key is taken from carries `@notNull` beside the key rather than the key alone. A
qualifier counts only where it holds of
every row the column arrives in: not an outer or anti join's own condition, not a
disjunction's arm, not a subplan. The predicate of a partial index a scan names is
read as a qualifier of that scan, since the scan drops what the predicate implies
from its `Filter`.

A column the select list spells as an expression has no base column to ask, and
what it has instead is the expression's own shape. The `Output` entry the origins
are read from is parsed and evaluated bottom-up, and a shape whose SQL definition
is the claim proves the column never `NULL`:

| Expression                                                                       | Never `NULL` when                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| a literal (a string, a number, `true`, `false`), cast or not                     | always: the planner folds a cast of a constant, so the constant is its value                                                                                                                                                                                                                                                                                                                                                   |
| `NULL`, `NULL::type`                                                             | never                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `count(…)`, with `DISTINCT` or a `FILTER` alike                                  | always: `count` answers `0` over no rows                                                                                                                                                                                                                                                                                                                                                                                       |
| `COALESCE(a, b, …)`, `GREATEST`, `LEAST`                                         | one argument never `NULL`                                                                                                                                                                                                                                                                                                                                                                                                      |
| `CASE` with an `ELSE`                                                            | every `THEN` arm and the `ELSE` never `NULL`                                                                                                                                                                                                                                                                                                                                                                                   |
| `CASE` without an `ELSE`                                                         | never                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `min`/`max`/`sum`/`avg`, no `FILTER`                                             | the argument never `NULL` and the node groups (`Group Key`): a grouping's every row stands for a non-empty group; over the whole input an empty input answers `NULL`                                                                                                                                                                                                                                                           |
| `x IS [NOT] NULL`, `IS [NOT] TRUE`/`FALSE`/`UNKNOWN`, `IS [NOT] DISTINCT FROM y` | always: SQL defines each as a boolean, whatever the operands come out as                                                                                                                                                                                                                                                                                                                                                       |
| `a + b`, `a \|\| b`, the other whitelisted operators                             | every operand never `NULL` — the built-ins answer a value or an error, never `NULL`; a user-defined operator that takes a whitelisted spelling stands the rule down, as a non-strict `=` stands the qualifier down                                                                                                                                                                                                             |
| `expr::type`                                                                     | `expr` never `NULL` and the cast cannot turn a non-`NULL` value into `NULL`: it is binary-coercible (`pg_cast.castmethod = 'b'` — a type modifier then truncates but does not null), or one of the few widening integer-to-integer and integer-to-`numeric` casts PostgreSQL sends through a function; any other cast — `jsonb` to `integer`, a user `CREATE CAST`, a second cast — may answer `NULL` and stands the rule down |
| anything else — a function by name, a window function, a subscript, a subplan    | never claimed: `unknown`, and the column stays nullable                                                                                                                                                                                                                                                                                                                                                                        |

These shapes are read from the view's stored tree, and only where they stand as the whole
of one of the view's own select-list entries:

- `EXISTS (…)` and `NOT EXISTS (…)` answer true or false and never `NULL`. The plan
  cannot be asked: PostgreSQL may print an `EXISTS` as a hashed `ANY` sublink, which
  reads exactly like an `ANY` sublink that can be `NULL`, and which of the two it prints
  moves with the plan.
- `COALESCE(…)` with an argument that is a constant other than `NULL` — a constant the
  parser left a constant (`'0'`, `0` where the other arguments are integers), not one
  under a cast call, since a cast is free to answer `NULL`. The plan reads this shape
  too, but where an argument stands on a query the plan may print flattened or behind a
  kept subquery the column is refused whatever its shape (below), and the constant arm,
  which is the view's own, is then the one answer that holds.

An entry of the view's top query is computed over every join of the view, so no outer
join pads it, and its shape is its answer whatever plan computes it. A view whose top
query is a set operation lists the operation's columns, not such a shape, and its
branches are left to the plan.

No expression is computed and no function's strictness is trusted: strictness says
`NULL` in, `NULL` out and nothing about non-`NULL` in (`lower()` over an empty range
is `NULL` from a non-`NULL` argument), which is why a function's name gives no
answer at all. A cast is another such shape: the plan names the type it casts to and
nothing about the operand's type, and a cast is free to answer `NULL` for a non-`NULL`
input, so a cast stands the rule down unless both ends are one family PostgreSQL
defines to answer a value for every input of the other — the exact numbers, the text
types. `jsonb` to `integer` and a user `CREATE CAST` are not, and may answer `NULL`,
and neither is a cast to a type a user has named after one of those, whose name is
then no promise at all.
Whether a spelling is shadowed is a question about the **whole database**, not about
one view. The plan prints a name, not an oid, so a user object can take a built-in's
spelling and be printed exactly like it; and a view can reach such an object without
naming it — a user function PostgreSQL inlines carries its own body's objects into the
view's plan, while the view's rewrite rule records the function alone (`pg_depend`
records the objects a view names directly; an inlined function's body leaves no such
row). So the plugin asks the catalog which non-built-in functions, operators and types
the database holds under a spelling the rules lean on, and any object under such a
spelling stands its rule down. A user `count`, `+` or type `integer` anywhere in the
database stands the rule down for every view — an under-count on purpose, so that no
view is left trusting the built-in's name for someone else's object. The resolution is
at the object, not the individual call: the plan prints a name, and a name a user
object has taken stands the rule down wherever it is printed. Where the deparser had
to qualify a call because a same-named function shadows the built-in in the search
path, it prints the built-in as `pg_catalog.count(…)`; that qualified spelling **is**
the built-in — the object is named, not spelled — so its rule holds there whatever
user objects exist, while a call under any other schema is that schema's function and
claims nothing.
An entry that does not parse is `unknown` too — the reader never
guesses. The same answer holds across a union's branches (a column is never `NULL`
only where every branch proves it), across a crossed view boundary, and below an
outer join: a computed column of a nulled side is `NULL` in every padded row,
whatever the expression promises about the rows it computed over.

A set operation's branches are read by position wherever the operation stands: at the
select list, under a node that computes over it — a `GROUP BY`, a `DISTINCT`, an
`ORDER BY` — or at the select list of a view the reader crosses. The node above prints
the Vars of one branch, and each column is that branch's entry at the same position;
a column of the result is therefore never `NULL` only where the entry at that position
of **every** branch is not (a `UNION`, `UNION ALL`, `INTERSECT` and `EXCEPT` alike,
each branch printing its own select list in the operation's column order). What names
a column is its **position**, not its spelling: a set operation standing over another
— an inline subquery's union, or a union view whose append the planner kept under the
outer branch — is read position by position, and two positions of one operation that
print the same entry are two columns. A branch that prints no select list, or one
whose entries do not line up with the operation's columns, is the refusal
`set-operation-not-a-select-list`. `INTERSECT` and `EXCEPT` are read where the plan
prints their branches directly; a PostgreSQL major that wraps the operation in a
subquery whose branches do not line up with its columns leaves them refused whole, an
under-count taken on purpose rather than a claim on a branch the plan does not name.

A `WITH` query referenced twice is materialized, and the plan prints its columns by the
query's own names in the `CTE Scan` that reads them while the subplan computes the
query's select list in order — with no map between the two in the plan. That map, and
where each of the view's own columns was written from, is in the view's stored rewrite
tree (`pg_rewrite.ev_action`), read field by field and not parsed as SQL: the tree names
every `WITH` query's columns in order (`:ctename`, `:ctecolnames`), so a `cte.col` is
read at that column's position in the subplan the plan computes it by. Where a column's
value stands on a query a plan may print two ways — a `WITH` query the view **inlines**, or
a `FROM (SELECT …)` subquery, that is not simple (it groups, aggregates, de-duplicates, limits
or windows), or that reads one of those — the column is refused its non-nullness and its key:
pulling such a query up into the query above means merging that work into it, which PostgreSQL
does only where it chooses to, and the plan then prints the column flattened (where it resolves
to a base column) or behind a subquery of the kept query, which this reader does not pin. The
relation is not refused with it: that comes from the tree (`resorigtbl`), which no plan writes,
so a `@foreignKey` on such a column stands — where the tree lands on a base table that carries
a key, following every plain view on the way by that view's own tree (see "Why a relation is
not derived"). A simple query —
a bare projection — is pulled up
wherever it stands, and its columns are read as usual, and so are a set operation's, whose
pull-up is a rule of its own rather than a matter of cost.

A set operation's column is traced into **every** branch. The stored tree spells a set
operation's select list as columns of its leftmost branch alone, while each column's value is
the entry at the same position of every branch (`:setOperations`); the reader follows each
column to that entry in each branch and on through the branch's own range table, as it does
for the view's own select list. A column one branch reads through a query a plan may print
two ways is refused, and one a branch reads through a row-preserving fence (below) is not
index-backed, whichever branch it is; a branch whose own query groups, de-duplicates, limits
or is a fence stands over every column it returns. A refused column keeps its relation as a
single query's does: the tree traces it to the base column of each branch, and a relation is
led where every branch authorises the same target (see "Why a relation is not derived").

A `FROM (SELECT …)` subquery that would be simple but for an `OFFSET` of the literal `0`, with
no `LIMIT` and no set operation, is a **row-preserving fence**, and its columns are read as
the same subquery's without the `OFFSET 0`: PostgreSQL never pulls a query with an `OFFSET`
up and drops an `OFFSET 0` with no `LIMIT` from the plan, so the subquery keeps a boundary of
its own by rule and returns every row it reads. The plan prints its columns flattened onto the
scan below where the `Subquery Scan` over it is trivial and `setrefs.c` removes it, and behind
that scan, spelled with the subquery's alias, where it is not (a qualifier above the fence, a
column nobody above it reads); the scan is then crossed like a view, by the subquery's column
names from the stored tree, once the alias is spelled once in the plan (below), the plan
carries exactly one scan of it, and the select list under it reads, position for position,
the base columns the tree traces the subquery's columns to. That last match says the plan
and the tree describe the same query; it is no identity, since the plan prints no
subquery's column names and another query's subquery can select the same base columns in
the same order under other names. The fence
adds no proof of its own: what the twin without the `OFFSET 0` derives it derives and nothing
more, and where the kept scan holds what the reader takes from the join — a `LATERAL` fence
whose correlating equality stands inside it, printed as its scan's condition — the key the
twin derives is not derived. An `OFFSET` that is a parameter, an expression or `NULL`, any
`LIMIT` (`LIMIT ALL` included), and an `OFFSET 0` over a grouping, a de-duplication or a set
operation are no fence, and keep the refusal above. No condition on a column read through a
fence reaches an index below it — PostgreSQL pushes no condition into a query with an
`OFFSET` — so such a column is never index-backed (see "Index-backed columns"), where its twin
may be.

A kept fence's `Subquery Scan` and a `WITH` query's `CTE Scan` are pinned to the view's own
query by a name and nothing else, and a name is an identity only where the plan **spells it
once**. A plan is the sum of the stored trees the planner expands into it: the view's own,
the tree of every plain view it reads, the row-level security policies of every other
relation it reads (`pg_policy.polqual` and `polwithcheck` — every policy, whatever its role
and command, so the count is never below what the plan of any role can print) — each
transitively, and once per reference — and, above a plain view, the statement's own entry
`SELECT … FROM <view>`. A scan's name is counted over
every range-table entry of that sum, and a `WITH` query's over every `WITH` query of it;
`EXPLAIN` prints a second entry of a name with a `_<n>` suffix, so a name another entry's
could be printed as is not spelled once either. Where the sum cannot be counted — a tree or
a policy on the way was not read, a relation the reader does not know, a SQL function in a `FROM` that
PostgreSQL may inline, whose body's names then stand in the plan too — no name is spelled
once, and nothing is crossed by name. A scalar SQL function is inlined only where its body
reads no table, so it brings no name. The same name in a view the analysed view reads is
then exactly the case the count refuses: the plan's one scan of the name may be the other
view's, over a select list that lines up with the fence's own.

Which fields say a query is not simple, and which make it a fence, are listed in
`view-tree.ts`, and the list is one the reader has been checked against on
PostgreSQL 15 through 18: a field the dump no longer carries is read as the work being done.
The stored tree
is read only on a PostgreSQL major whose format this reader has been checked against
(15 through 18), and a view whose tree was not read at all — another major, a format the walk
does not recognise, or no tree at hand — derives **nothing**: no `@notNull`, no key and no
`@foreignKey`. Which columns a plan cannot be trusted for is a fact of the tree and cannot be
named without it, so an answer taken from that plan alone would move with the planner's choice;
the plan's own readings stand as diagnostics, and each view's notes say why. The name is not
the plan's to trust: the same `WITH` name can stand in another query the view goes
through — the same name at two query levels, a view outside the surface, or a SQL
function the view inlines — and the plan prints one `CTE <name>` subplan whose owner
nothing names. Nor is the alias the scan carries, which the view and another query can
share. The `WITH` name must be spelled once in the plan, as a fence's alias must (above); a
name a view the analysed one reads defines too is refused whatever else lines up. What then
places the scan is PostgreSQL's own rule, read from the view's tree: a plan
carries a `CTE <name>` subplan and a `CTE Scan` only for a `WITH` query PostgreSQL
**materializes**, and the tree says whether this view's query of that name is one of those
(`:ctematerialized`, `:cterefcount`, `:cterecursive`: `MATERIALIZED`, a recursive query,
and a default one referenced more than once materialize; `NOT MATERIALIZED`, and a default
one referenced once, are inlined). Where the view's own query is inlined it contributes no
subplan, so any scan of that name is another query's and is refused however its origins
line up. Where it materializes it contributes exactly one subplan, so the plan must carry
exactly one — a second is another query's query of the same name, and the plan does not
say which a scan reads — the plan must name no more scans of the name than the view's own
query references it, and that one subplan must match the query's columns' origins,
position for position (the base column a column is a `Var` of, or an expression). Any of
these unproved refuses every column read through the scan. A query the tree reads as
inlined but a volatile body materializes falls on the refusing side, so a wrong reading of
the rule is a missed derivation and never a wrong tag. Where the plan could
not read a column at all — a scan a constant qualifier removed, a `WITH` query whose tree
is out of reach — the tree's own record of the base column the view column was written
from (`:resorigtbl`, `:resorigcol`) is taken as a fallback source for a relation, and for
nothing else: it says nothing of a column's nullness, and a column the plan did read is
judged by the plan. Where that record names a plain view, the view's own stored tree is read
at the same position for where its column came from, and so on down to the base table: one
reading of one field, view by view. Where both name a base column for the same view column and they are
not the same, the column is refused (`plan-and-tree-disagree`) rather than either
trusted; where the view's own tree names a view the column came through, the trace is left
out of the comparison, whether or not it was followed further, since that boundary is
exactly the step the plan crosses on its own. The tree is the current definition — `CREATE OR REPLACE VIEW` rewrites
`pg_rewrite.ev_action`, so it is read afresh on every schema build and never from a stale
copy — and where it disagrees with the plan the column is refused whole: no non-nullness,
no key and no relation, since nothing says which of the two is the outdated one. The tree
also names every range-table alias of the view's relations (`:alias`,
`:relid`), so a source view the query referred to by an explicit alias
(`FROM deposit.v bank_range`) is a boundary the reader crosses too — PostgreSQL spells
such a subquery's node with the alias, not the view's name, and the tree is what turns
the alias back into the view.

The tree is read **closed by default**: the walk fails the whole tree on a character it
cannot place, on an unbalanced bracket, and on a node it reads that is missing a field
it needs (the fields per node type are one list in `view-tree.ts`, and a field renamed
or removed there is the failure this catches). A failed tree yields nothing rather than
a partial answer — the view's `WITH` queries are then not crossed, no origin is taken
from it, and a note names the reason instead of leaving an empty map to look like a view
with no `WITH` at all. Its format is PostgreSQL-internal and carries no cross-version
promise, so the lab is read against every supported major in CI (the `lab` job builds the
fixture from a real database of each), and a field the reader needs that a major no
longer prints fails that run.

Beyond the expression shapes above, the plan reader itself knows a closed set of node
forms and refuses the rest rather than guess. It reads: relation scans; blocks of
`Inner` joins and the `Left`/`Right`/`Full`/`Semi`/`Anti` joins; `Aggregate` and `Group`
(each row a non-empty group); `Unique`; `Append`, `Merge Append`, `SetOp` and `HashSetOp`
(the set operations, branch by branch); `Subquery Scan` (a view boundary the catalog
pins, including one spelled with an explicit alias, and a kept row-preserving fence); `CTE Scan`; `Result`; `WindowAgg`;
and the pass-through nodes (`Gather`, `Gather Merge`, `Sort`, `Incremental Sort`,
`Limit`, `Materialize`, `Memoize`, `LockRows`) that hand their child's select list on. A
`Gather` that computes an entry itself — a subplan a worker may not run — prints an
entry its child does not, and is read where it prints the select list; an entry that is
the child's computed value in parentheses is the child's own. A `Recursive Union`, a join
type it does not know, a function scan, a `VALUES` list, a window frame — anything else —
is a named refusal on the columns that reach it, never a guess. A recursive `WITH` query
is refused this way and no wider: a column read through it is
`unreadable-set-operation`, and the relations beside it keep their columns and their key,
so a lateral query over a recursion that aggregates over no group answers one row per
row of the relation it stands beside. The plan's refusal is of the plan's reading: the
column's relation is still led from the stored tree, through both terms of the recursion
(see "Why a relation is not derived").

## Index-backed columns

`PgIndexBehaviorsPlugin` withholds a table column's filter and order behaviors when no
index of the table has it as a key column. A plain view has no indexes of its own, so
`PgIndexBehaviorsPlugin` gives every view column the benefit of the doubt. Pass
`PgViewConstraintsPlugin({ indexes: true })` to derive the answer for a plain view and
set `attribute.extensions.isIndexed` on each of its columns — `true` where the column is
proven to arrive from an indexed base column through a path a condition can be pushed
down, `false` everywhere else — so the filter and order behaviors are withheld on a
view exactly as on a table. It is off by default: an existing surface sees no change.

A view column is index-backed when all of these hold:

1. It proxies a base column: its value in every row is that column's value or `NULL`,
   under every rule of the derivation above.
2. That base column is a key column, in any position, of a valid (`indisvalid`), ready
   (`indisready`), non-partial (`indpred IS NULL`) index of its relation. Only the key
   columns (`indnkeyatts`) count — an `INCLUDE` column is not a key — and only a plain
   column key counts; an expression key does not. When the origin is a materialized
   view, its own indexes are the ones asked about.
3. No node on the path from the view's output to the scan of that base column stops a
   condition: a `WindowAgg`, a `Limit` (LIMIT/OFFSET inside the view), a `ProjectSet` (a
   set-returning function in a select list), a `Sample Scan` (`TABLESAMPLE`), a `CTE Scan`
   (a `WITH` query PostgreSQL materializes keeps every condition as its own `Filter`, above
   all the rows of the query; one it inlines leaves no `CTE Scan`), a `DISTINCT ON` whose
   output the column passes through, or a row-preserving fence
   (`OFFSET 0`, see "Non-nullness") the column is read through, in the view's own query or
   in a view on the way — read from the stored tree, since the plan drops the `OFFSET 0`
   and, where the scan over it is trivial, the scan too. A `Group`/`Aggregate` passes
   when the column is in its group key. Only the path counts: a blocker in another branch
   of the plan does not affect the column.
4. For a set operation (`UNION`, `UNION ALL`), the column is index-backed only where every
   branch is — each branch by rules 1–3, including a fence the plan drops in a branch other
   than the leftmost.

A column that fails names why in the report: `no-index-on-base-column`,
`only-partial-index`, `condition-stops-above-the-scan`, or the step-1 refusal that left it
without a base column.

A `DISTINCT ON` is read from the view's stored query (`pg_rewrite.ev_action`,
`hasDistinctOn`), not inferred from the plan: the plan prints the `Unique` but not the
key it de-duplicates on, so a `DISTINCT ON` whose key covers its whole output is
indistinguishable from a plain `DISTINCT` there. The stored tree does not move with the
plan. A plain `DISTINCT` de-duplicates all of its output and keeps passing; a
`DISTINCT ON` closes every column that passes through the view — the asking view, or a
view the value crosses on its way to the scan.

A relation whose referencing side is a view's columns — the relations this plugin
declares as `FAKE_` constraints, and hand-written `@foreignKey` tags on views — follows
the table test `PgIndexBehaviorsPlugin` applies to a real foreign key. Its backward
relation (`isReferencee`) carries `relation.extensions.isIndexed = false` unless all of
its referencing view columns proxy columns of **one** base relation and one valid,
non-partial index of that relation has all of those columns among its plain key columns.
Two single-column indexes on the columns of a composite key are not one index of both.
Its `-select`, `-list`, `-connection` and `-single` behaviors are withheld on the same
terms.

A materialized view derives no index answer of its own: `PgIndexBehaviorsPlugin` reads
the stored copy's own indexes for relkind `m`. A plain view whose column comes from the
stored copy still asks that materialized view's indexes, because the origin read stops
at its scan.

A view whose index answer cannot be derived stays closed: its columns carry
`isIndexed = false`, and the report names them `not-derived` with the reason instead of
going silent. A `declare: false` instance derives the answer for its report and writes
nothing to the schema; `reportingPreset` turns the index derivation on for its reporting
instance, which declares as the plugin does, so the schema it builds withholds filter and
order behaviors from a view column no index backs, whatever the consumer's own `indexes`
is, and `ViewConstraintsReportRenderer` prints each view's indexed columns beside the
reason for each column that is not.

## Plan invariance

The answer must not depend on the plan the planner happened to choose.
`proveInvariance(targets, ownerConnectionString, open, write)` derives every view
of every target under each of `PLANNER_REGIMES`, with the statistics as found, after
`ANALYZE` and with production-scale row counts, and reports each rendering that
differs. `open` opens a session with your driver. Each target's catalog is read once,
on a session `open` returns before any regime is applied, and every rendering derives
from that read: the reader takes no statistic and no plan from the catalog and keys or
orders what it keeps, so the renderings differ only by their views' plans, and the
catalog queries are not re-planned under every regime. The lab's own matrix carries
the same two axes — its regimes, read again from production-scale row counts — since
the statistics are the planner's other input and a shape can move with them alone.

What the proof holds is the **tags**: `@notNull`, `@foreignKey`, `@primaryKey` and
`@unique`, whether the plan was read at all, and the per-column index-backed answer with
the relation marks that stand on it. A refusal's **reason** is a diagnostic
and may differ between plans for the same outcome — a column with no source either way
is the same published answer whichever shape of plan named it — so the reasons are
compared in the report and not in the proof.

This proof is the plugin's own gate on its shape of reading, and a consumer should run
it in its own CI: the plans it derives from are the ones that consumer's database
produces, and a surface whose contract moved with them would publish one schema against
an empty database and another against production. A consumer wires its services into
`InvarianceTarget`s and a driver into `open`, and fails the build on a difference.

`reportingPreset(preset, onReport)` and `ViewConstraintsReportRenderer` print what
is derived beside what the views declare by hand. The reporting instance declares what
it derives, as the plugin does by default, because the schema the report is built from
needs the derived keys: a schema in which something stands on a derived key does not
build without the declaration, and a build that throws has nothing to report on. The
instance runs with its own options — `declare` on, `indexes: true`, `deriveUnique` at its
default — and does not take the consumer's, so the schema it builds is the consumer's
only where the consumer's options are the same. A consumer without `indexes` publishes
the filter and order of every view column, and the reporting build withholds them from a
view column no index backs; a consumer with `deriveUnique: false` publishes no row lookup
by a derived `@unique`, and the reporting build does. The hand-written side is each
relation's tags as they stand before the instance declares on that relation, so a
derived tag is never counted as a hand tag. The report also names
the built-in spellings a user object has taken over in the database, whose rules stand
down for every view, so a surface that derives less than expected can be read against
that list rather than mistaken for one with nothing to derive.
