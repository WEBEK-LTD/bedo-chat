-- One reading of the database that the site works with: psql opens a read-only snapshot, pg_dump copies that same snapshot
-- and compare.sql describes it. Whatever the students write meanwhile is in neither of them, so the two always belong
-- together.
\set ON_ERROR_STOP 1
begin transaction isolation level repeatable read, read only;
select pg_export_snapshot() as snapshot \gset
\setenv SNAPSHOT :snapshot
-- Once the site can move between two databases (D-76), each of them says whether it is the one that the site works with.
-- Of the other one no copy is taken: it may not have the newest.
select to_regnamespace('bedo_move') is not null as can_move \gset
\if :can_move
select state <> 'open' as closed from bedo_move.state() \gset
\if :closed
\! touch "$WORK/closed"
\q
\endif
\endif
\o :before
\i :counters
\! pg_dump --format=custom --snapshot="$SNAPSHOT" --lock-wait-timeout=10s --strict-names --schema=app --schema=audit --schema=app_meta --file="$WORK/copy.dump" "$SOURCE" && touch "$WORK/copy.complete"
\o :extensions
select e.extname from pg_extension e join pg_namespace n on n.oid = e.extnamespace where n.nspname = 'extensions' and e.extname <> 'pg_stat_statements' order by 1;
\o :after
\i :counters
\o :answer
\i :compare
\o
\! touch "$WORK/read.complete"
-- Everything of the database is read. An error in the list of the photos and files does not undo that.
\set ON_ERROR_STOP 0
\i :list
commit;
