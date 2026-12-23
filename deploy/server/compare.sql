-- What a copy is compared by. The same file runs on the old database (in the very snapshot the copy is read from) and on
-- the copy, and a copy is accepted only when both answers are the same, line by line:
--   - every table: how many rows it has and a fingerprint of every value in them. Columns that the database computes
--     itself (the search index of the messages) are left out: the copy computes them again from the same text
--   - every sequence
--   - the definitions of columns, types, functions, triggers, indexes, constraints and policies, and who may do what.
--     Brackets and spaces do not count: PostgreSQL writes "((a and b) and c)" back as "(a and b and c)". The keys that
--     it makes itself for every month of the messages do not count either: it numbers them in the order of creation
--   - a table of the site outside these three schemas, or a large object: the copy would miss it, so it may not exist
-- Plain SQL that any client can run. It only reads.
set statement_timeout = 0;
set lock_timeout = '10s';
set row_security = off;
set search_path = pg_catalog;
set timezone = 'UTC';
set datestyle = 'ISO, MDY';
set intervalstyle = 'postgres';
set extra_float_digits = 1;
set bytea_output = 'hex';

with site_schemas as (
  select oid, nspname from pg_namespace where nspname in ('app', 'audit', 'app_meta')
),
relations as (
  select c.oid, s.nspname, c.relname, c.relkind, c.relispartition, c.relrowsecurity, c.relowner,
    coalesce(c.relacl, acldefault(case c.relkind when 'S' then 's' else 'r' end::"char", c.relowner)) as acl
  from pg_class c join site_schemas s on s.oid = c.relnamespace
),
functions as (
  select p.oid, coalesce(p.proacl, acldefault('f', p.proowner)) as acl
  from pg_proc p join site_schemas s on s.oid = p.pronamespace
),
rights as (
  select format('schema %I', s.nspname) as what, a.grantee, a.privilege_type
  from site_schemas s join pg_namespace n on n.oid = s.oid, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
  union all
  select format('%I.%I', r.nspname, r.relname), a.grantee, a.privilege_type from relations r, aclexplode(r.acl) a
  union all
  select format('%I.%I.%I', r.nspname, r.relname, t.attname), a.grantee, a.privilege_type
  from relations r join pg_attribute t on t.attrelid = r.oid, aclexplode(t.attacl) a
  union all
  select f.oid::regprocedure::text, a.grantee, a.privilege_type from functions f, aclexplode(f.acl) a
),
definitions(kind, definition) as (
  select 'columns', format('%I.%I.%I %s not null %s identity %s generated %s default %s', r.nspname, r.relname, a.attname,
      format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity, a.attgenerated, pg_get_expr(d.adbin, d.adrelid))
    from relations r join pg_attribute a on a.attrelid = r.oid left join pg_attrdef d on d.adrelid = r.oid and d.adnum = a.attnum
    where r.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped
  union all
  select 'relations', format('%I.%I %s partition %s owner %s row security %s', nspname, relname, relkind, relispartition,
      pg_get_userbyid(relowner), relrowsecurity) from relations
  union all
  select 'partitions', format('%s %s', r.oid::regclass, pg_get_expr(c.relpartbound, c.oid))
    from relations r join pg_class c on c.oid = r.oid where r.relispartition and r.relkind = 'r'
  union all
  select 'types', format('%I.%I %s %s', s.nspname, t.typname, t.typtype,
      (select string_agg(e.enumlabel, ', ' order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid))
    from pg_type t join site_schemas s on s.oid = t.typnamespace where t.typtype in ('e', 'd', 'r')
  union all
  select 'functions', pg_get_functiondef(p.oid) from pg_proc p join functions f on f.oid = p.oid where p.prokind in ('f', 'p')
  union all
  select 'triggers', format('%s enabled %s', pg_get_triggerdef(t.oid), t.tgenabled)
    from pg_trigger t join relations r on r.oid = t.tgrelid where not t.tgisinternal
  union all
  select 'indexes', format('%s valid %s', pg_get_indexdef(i.indexrelid), i.indisvalid)
    from pg_index i join relations r on r.oid = i.indrelid
  union all
  select 'constraints', format('%s %s %s valid %s', k.conrelid::regclass, k.conname, pg_get_constraintdef(k.oid), k.convalidated)
    from pg_constraint k join site_schemas s on s.oid = k.connamespace where k.conparentid = 0
  union all
  select 'policies', format('%s %s %s %s %s', p.polrelid::regclass, p.polname, p.polcmd, pg_get_expr(p.polqual, p.polrelid),
      pg_get_expr(p.polwithcheck, p.polrelid)) from pg_policy p join relations r on r.oid = p.polrelid
  union all
  select 'rights', format('%s: %s %s', what, case grantee when 0 then 'everyone' else pg_get_userbyid(grantee) end,
      privilege_type) from rights
)
select line from (
  select 1 as part, format('table %I.%I ', nspname, relname) || (xpath('/table/row/line/text()', query_to_xml(format(
      'select count(*) || '' '' || coalesce(md5(string_agg(md5(row(%s)::text), '''' order by md5(row(%s)::text) collate "C")), ''-'') as line from %I.%I t',
      columns, columns, nspname, relname), true, false, '')))[1]::text as line
  from relations r,
    lateral (select string_agg(format('t.%I', a.attname), ', ' order by a.attnum) as columns from pg_attribute a
      where a.attrelid = r.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = '') c
  where relkind in ('r', 'p') and not relispartition
  union all
  select 2, format('sequence %I.%I ', nspname, relname) || (xpath('/table/row/line/text()', query_to_xml(format(
      'select last_value || '' '' || is_called as line from %I.%I', nspname, relname), true, false, '')))[1]::text
  from relations where relkind = 'S'
  union all
  select 3, format('%s %s %s', kind, count(*), md5(string_agg(definition, E'\n' order by definition collate "C")))
  from (select kind, regexp_replace(definition, '[()[:space:]]+', ' ', 'g') as definition from definitions) plain group by kind
  union all
  select 4, 'tables of the site in other schemas ' || count(*)
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p') and pg_get_userbyid(c.relowner) = 'postgres' and n.nspname !~ '^pg_'
    and n.nspname not in ('app', 'audit', 'app_meta', 'extensions', 'supabase_migrations', 'information_schema')
  union all
  select 5, 'large objects ' || count(*) from pg_largeobject_metadata
) answer order by part, line collate "C";
