-- The counters that number new rows (sequences). They are read on their own, because they are the one thing a snapshot
-- does not hold still: PostgreSQL always shows where a counter stands now, and the live site keeps counting. So the old
-- database's are read before and after the copy, and a copy's counter has to stand between the two. Then it is never
-- behind the rows that were copied, and no number is given out twice. It only reads.
select format('sequence %I.%I ', n.nspname, c.relname) || (xpath('/table/row/line/text()', query_to_xml(format(
    'select last_value || '' '' || is_called as line from %I.%I', n.nspname, c.relname), true, false, '')))[1]::text as line
from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
where n.nspname in ('app', 'audit', 'app_meta') and c.relkind = 'S' order by 1;
