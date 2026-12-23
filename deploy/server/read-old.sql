-- One reading of the old database: psql opens a read-only snapshot, pg_dump copies that same snapshot and compare.sql
-- describes it. Whatever the students write meanwhile is in neither of them, so the two always belong together.
\set ON_ERROR_STOP 1
begin transaction isolation level repeatable read, read only;
select pg_export_snapshot() as snapshot \gset
\setenv SNAPSHOT :snapshot
\o :before
\i :counters
\! pg_dump --format=custom --snapshot="$SNAPSHOT" --lock-wait-timeout=10s --strict-names --schema=app --schema=audit --schema=app_meta --file="$WORK/copy.dump" "$OLD" && touch "$WORK/copy.complete"
\o :extensions
select e.extname from pg_extension e join pg_namespace n on n.oid = e.extnamespace where n.nspname = 'extensions' and e.extname <> 'pg_stat_statements' order by 1;
\o :after
\i :counters
\o :answer
\i :compare
\o
commit;
