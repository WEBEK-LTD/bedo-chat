-- Bedo Family: what the move of the site between two databases needs in each of them (D-76).
--
-- Run it once in the Supabase SQL Editor, shortly before the site moves to the owner's server; the server's installer
-- runs the same file in the server's own database. It only makes functions, in a schema of their own: no table is made or
-- changed, nothing is closed, and the site does not notice. Running it again brings the functions up to date.
--
-- The site works with one of the two databases, and the other one is closed for it: the site's user bedo_api may do
-- nothing there. The functions belong to the server's user bedo_copy (new-server-read-only-user.sql). It may write into a
-- database with them, and run the updates in it that the other one has, but only while it is closed.
--
-- IN AN EMERGENCY, when the server is gone for good and the site has to go on with this database, run the second line.
-- The first one says up to when this database has what was written on the server:
--   select * from bedo_move.state();
--   select bedo_move.open();
--
-- To take everything of this file away again, with this database open:
--   drop schema bedo_move cascade;
begin;

do $$
declare
  missing text;
begin
  select string_agg(name, ', ') into missing from unnest(array['bedo_runtime', 'bedo_api', 'bedo_copy']) name
    where not exists (select from pg_roles where rolname = name);
  if missing is not null then raise exception 'Stopped: this database has no user %', missing; end if;
end
$$;

create schema if not exists bedo_move;

-- --- open or closed --------------------------------------------------------------------------------------------------

-- open      the site works with this database
-- closing   it is closed, and the site moves away from it. Unless that is confirmed before "until", the site may open it
--           again by itself
-- given     as closing, and the other one may have heard already that it is ready. Until then nothing can open that one,
--           so this one could be opened again without asking it; from now on it has to be asked first
-- closed    the site works with the other one. "as_of": up to when this one has what was written there
-- ready     it is closed, has everything that the other one has, and is about to be opened
-- "turn" is the number of one move, and both databases are told it. A line that was cut can bring a statement long after
-- the one who sent it has given up. Then the move with that number is over, and the statement does nothing.
-- "has" is the number of the last that this one got from the server's database: see numbers().
create or replace function bedo_move.state(out state text, out turn uuid, out until timestamptz, out as_of timestamptz, out has uuid)
language sql volatile set search_path = pg_catalog as $$
  select case when has_schema_privilege('bedo_api', 'app', 'usage')
        or exists (select from pg_auth_members where roleid = 'bedo_runtime'::regrole and member = 'bedo_api'::regrole) then 'open'
      else coalesce(note->>'state', 'closed') end,
    (note->>'turn')::uuid, (note->>'until')::timestamptz, (note->>'as_of')::timestamptz, (note->>'has')::uuid
  from (select obj_description('bedo_move'::regnamespace, 'pg_namespace')::jsonb as note) said
$$;

-- What state() reads, beside the rights of the site's user. What it has stays, unless that is something new.
create or replace function bedo_move.note(note jsonb) returns void
language plpgsql volatile set search_path = pg_catalog as $$
begin
  execute format('comment on schema bedo_move is %L', jsonb_strip_nulls(jsonb_build_object('has', (bedo_move.state()).has) || note));
end
$$;

-- Everything that the server's database gives to the old one has a number. It is written here, in the one that gives, after
-- all that belongs to it and before the other one has any of it. So a database that does not know the number of what the
-- other one has is not what it was: its disk was put back to an earlier time, or lost what it had said is written. Then the
-- other one has what came after that time, and may not be written over. The numbers are the comment on this function. They
-- are not in a table: no copy would have it, and so no copy would be accepted any more (deploy/server/compare.sql).
create or replace function bedo_move.numbers() returns uuid[]
language sql volatile set search_path = pg_catalog as $$
  select coalesce(obj_description(to_regprocedure('bedo_move.numbers()'), 'pg_proc')::uuid[], '{}')
$$;

-- This database was read, for the other one, which has "last" from it until now. Only the two numbers matter that the other
-- one can have from now on: nobody knows whether what comes next will arrive.
create or replace function bedo_move.next_number(last uuid) returns uuid
language plpgsql volatile security definer set search_path = pg_catalog as $$
declare
  following constant uuid := gen_random_uuid();
begin
  if last is not null and last <> all (bedo_move.numbers()) then
    raise exception 'The other database has something that this one never had, so it stays as it is';
  end if;
  execute format('comment on function bedo_move.numbers() is %L', array_remove(array[last, following], null));
  return following;
end
$$;

-- One at a time: whoever opens, closes or writes sees what the one before has done.
create or replace function bedo_move.take_turns() returns void
language plpgsql volatile set search_path = pg_catalog as $$
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'This has to see what others have done meanwhile: read committed';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('bedo_move', 0));
end
$$;

-- Closes this database for the site, for a time, or longer when it is closing already: then the move that it is closing for
-- goes on, and its number is the answer. Every statement of the site fails from then on and does nothing. Sessions that are
-- open have to be ended afterwards, in a transaction of their own.
create or replace function bedo_move.close(seconds integer, turn uuid) returns uuid
language plpgsql volatile security definer set search_path = pg_catalog set client_min_messages = error as $$
declare
  before record;
begin
  if turn is null or seconds is null or seconds not between 30 and 3600 then raise exception 'The number is missing, or the time is not from 30 to 3600 seconds'; end if;
  perform bedo_move.take_turns();
  before := bedo_move.state();
  if before.state not in ('open', 'closing') then raise exception 'This database is closed already: the site works with the other one'; end if;
  if before.state = 'open' then before.turn := close.turn; end if;
  perform bedo_move.note(jsonb_build_object('state', 'closing', 'turn', before.turn, 'until', clock_timestamp() + make_interval(secs => seconds)));
  revoke bedo_runtime from bedo_api;
  if (bedo_move.state()).state = 'open' then raise exception 'This database cannot be closed: bedo_api has its rights from somewhere else'; end if;
  return before.turn;
end
$$;

-- Ends what the site has open here, after it was closed. Says how many sessions did not end.
create or replace function bedo_move.end_sessions() returns integer
language plpgsql volatile security definer set search_path = pg_catalog set client_min_messages = error as $$
declare
  sessions constant integer[] := array(select pid from pg_stat_activity where usename = 'bedo_api');
begin
  if (bedo_move.state()).state = 'open' then raise exception 'This database is open: the site works with it'; end if;
  perform pg_terminate_backend(pid, 5000) from unnest(sessions) pid;
  perform pg_stat_clear_snapshot();
  return (select count(*) from pg_stat_activity where usename = 'bedo_api' and pid = any (sessions));
end
$$;

-- The site is about to move to this database, with this number.
create or replace function bedo_move.expect(turn uuid) returns void
language plpgsql volatile security definer set search_path = pg_catalog as $$
declare
  now_is record;
begin
  perform bedo_move.take_turns();
  now_is := bedo_move.state();
  if now_is.state <> 'closed' then raise exception 'This database is %: an earlier move was not brought to its end', now_is.state; end if;
  perform bedo_move.note(jsonb_build_object('state', 'closed', 'turn', turn, 'as_of', now_is.as_of));
end
$$;

-- What was written here is in the other database, and that one will hear next that it is ready.
create or replace function bedo_move.give(turn uuid) returns void
language plpgsql volatile security definer set search_path = pg_catalog as $$
declare
  now_is record;
begin
  perform bedo_move.take_turns();
  now_is := bedo_move.state();
  if now_is.state <> 'closing' or now_is.turn is distinct from give.turn then raise exception 'This database does not give anything away with this number: it is %', now_is.state; end if;
  perform bedo_move.note(jsonb_build_object('state', 'given', 'turn', turn, 'until', now_is.until));
end
$$;

-- This database has everything now that the other one has, which gave it with this number. If the server is lost before it
-- can open this one, the site may do so by itself after the time.
create or replace function bedo_move.ready(turn uuid, seconds integer) returns void
language plpgsql volatile security definer set search_path = pg_catalog as $$
declare
  now_is record;
begin
  if turn is null or seconds is null or seconds not between 30 and 3600 then raise exception 'The number is missing, or the time is not from 30 to 3600 seconds'; end if;
  perform bedo_move.take_turns();
  now_is := bedo_move.state();
  if now_is.state = 'open' then raise exception 'This database is open: the site works with it'; end if;
  if now_is.state not in ('closed', 'ready') or now_is.turn is distinct from ready.turn then raise exception 'This database does not wait for the move with this number'; end if;
  perform bedo_move.note(jsonb_build_object('state', 'ready', 'turn', turn, 'until', clock_timestamp() + make_interval(secs => seconds)));
  execute format('comment on function bedo_move.numbers() is %L', array[turn]);
end
$$;

-- "The other database is the site's now": this one, which gave it everything with this number, stays closed. false: it was
-- opened again meanwhile, so the other one must not go on.
create or replace function bedo_move.confirm(turn uuid) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog as $$
declare
  now_is record;
begin
  perform bedo_move.take_turns();
  now_is := bedo_move.state();
  if now_is.state not in ('closing', 'given', 'closed') or now_is.turn is distinct from confirm.turn then return false; end if;
  if now_is.state <> 'closed' then
    perform bedo_move.note(jsonb_build_object('state', 'closed', 'turn', turn, 'as_of', clock_timestamp(), 'has', turn));
  end if;
  return true;
end
$$;

-- A move that did not come to its end: the site goes on with the other database, and this one stays closed. It does not
-- wait for that move any more.
create or replace function bedo_move.stay_closed() returns void
language plpgsql volatile security definer set search_path = pg_catalog as $$
declare
  now_is record;
begin
  perform bedo_move.take_turns();
  now_is := bedo_move.state();
  if now_is.state = 'open' then raise exception 'This database is open: the site works with it'; end if;
  perform bedo_move.note(jsonb_build_object('state', 'closed', 'as_of', now_is.as_of));
end
$$;

-- The site works with this database from now on. By hand it is for a server that is gone. While the server works, both
-- would be open, and each would miss what is written in the other one: then the way is "bedo-live back" on the server.
create or replace function bedo_move.open(anyway boolean default false) returns void
language plpgsql volatile security definer set search_path = pg_catalog set client_min_messages = error as $$
declare
  now_is record;
begin
  perform bedo_move.take_turns();
  now_is := bedo_move.state();
  if now_is.state = 'closed' and now_is.as_of > clock_timestamp() - interval '15 minutes' and not anyway then
    raise exception 'The site works on the server, which brought this database up to date at % UTC. To bring the site back: bedo-live back, on the server. Only if the server is gone for good: select bedo_move.open(true);',
      to_char(now_is.as_of at time zone 'UTC', 'YYYY-MM-DD HH24:MI');
  end if;
  grant bedo_runtime to bedo_api;
  comment on schema bedo_move is null;
end
$$;

-- The site works with this database from now on, if everything is still as the move with this number left it. Says whether
-- it is open.
create or replace function bedo_move.go_on(turn uuid) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog as $$
declare
  now_is record;
begin
  perform bedo_move.take_turns();
  now_is := bedo_move.state();
  if now_is.state in ('closing', 'given', 'ready') and now_is.turn = go_on.turn then
    perform bedo_move.open(true);
    return true;
  end if;
  return now_is.state = 'open';
end
$$;

-- For the site itself, when the server does not answer in the middle of a move: opens this database if the time is over
-- in which the server had to go on. Says whether it is open.
create or replace function bedo_move.open_if_abandoned() returns boolean
language plpgsql volatile security definer set search_path = pg_catalog as $$
declare
  now_is record;
begin
  perform bedo_move.take_turns();
  now_is := bedo_move.state();
  if now_is.state in ('closing', 'given', 'ready') and now_is.until < clock_timestamp() then
    perform bedo_move.open();
    return true;
  end if;
  return now_is.state = 'open';
end
$$;

-- --- what is in it ---------------------------------------------------------------------------------------------------

-- Every table of the site, or only one, with a row's values and its key as SQL. Columns that the database computes itself
-- are null in a row: the other database computes them again. A table without a key has the whole row in its place.
create or replace function bedo_move.tables(one regclass default null, out target regclass, out line text, out key text, out columns text, out fields text) returns setof record
language sql stable set search_path = pg_catalog as $$
  select c.oid::regclass, a.line, coalesce(k.key, a.line), a.columns, a.fields
  from pg_class c,
    lateral (
      select string_agg(case attgenerated when '' then format('t.%I', attname) else 'null' end, ', ' order by attnum) as line,
        string_agg(quote_ident(attname), ', ' order by attnum) filter (where attgenerated = '') as columns,
        string_agg(format('(l).%I', attname), ', ' order by attnum) filter (where attgenerated = '') as fields
      from pg_attribute where attrelid = c.oid and attnum > 0 and not attisdropped
    ) a,
    lateral (
      select string_agg(format('t.%I', attname), ', ' order by n) as key
      from pg_index i, unnest(i.indkey) with ordinality as part(number, n), pg_attribute
      where i.indrelid = c.oid and i.indisprimary and attrelid = c.oid and attnum = part.number
    ) k
  where c.relnamespace in ('app'::regnamespace, 'audit'::regnamespace, 'app_meta'::regnamespace) and c.relkind in ('r', 'p') and not c.relispartition
    and (one is null or c.oid = one)
$$;

-- What has to be the same in both before a row of one fits into the other: the columns, the months of the messages, the
-- counters, and the updates that were run.
create or replace function bedo_move.structure() returns setof text
language sql stable set search_path = pg_catalog as $$
  select format('table %s (%s)', t.target, (select string_agg(concat_ws(' ', attname, format_type(atttypid, atttypmod), nullif(attgenerated, '')), ', ' order by attnum)
    from pg_attribute where attrelid = t.target and attnum > 0 and not attisdropped)) from bedo_move.tables() t
  union all
  select format('month %s', c.oid::regclass) from pg_class c
    where c.relispartition and c.relkind = 'r' and c.relnamespace in ('app'::regnamespace, 'audit'::regnamespace, 'app_meta'::regnamespace)
  union all
  select format('counter %s', c.oid::regclass) from pg_class c
    where c.relkind = 'S' and c.relnamespace in ('app'::regnamespace, 'audit'::regnamespace, 'app_meta'::regnamespace)
  union all
  select format('update %s', version) from app_meta.schema_migrations
$$;

-- The rows of a table are looked at in groups, by their key, so that only what is different has to travel.
create or replace function bedo_move.group_of(key text, groups integer) returns integer
language sql immutable parallel safe
return (('x' || left(md5(key), 8))::bit(32)::bigint % groups)::integer;

-- How many rows each group has, and a fingerprint of them; only of the groups that are "which" of "inside", when it is
-- given.
create or replace function bedo_move.sums(target regclass, groups integer, inside integer default 1, which integer[] default null, out number integer, out amount bigint, out sum text) returns setof record
language plpgsql stable set search_path = pg_catalog set timezone = 'UTC' set datestyle = 'ISO, MDY' set intervalstyle = 'postgres' set extra_float_digits = 1 set bytea_output = 'hex' as $$
declare
  t record;
begin
  select * into strict t from bedo_move.tables(target);
  return query execute format('select number, count(*), md5(string_agg(line, '''' order by line collate "C"))
    from (select bedo_move.group_of(row(%s)::text, $1) as number, md5(row(%s)::text) as line from %s t %s) lines group by 1',
    t.key, t.line, t.target, case when which is not null then format('where bedo_move.group_of(row(%s)::text, $2) = any ($3)', t.key) end) using groups, inside, which;
end
$$;

-- The rows of these groups, each as one text.
create or replace function bedo_move.lines(target regclass, groups integer, which integer[]) returns setof text
language plpgsql stable set search_path = pg_catalog set timezone = 'UTC' set datestyle = 'ISO, MDY' set intervalstyle = 'postgres' set extra_float_digits = 1 set bytea_output = 'hex' as $$
declare
  t record;
begin
  select * into strict t from bedo_move.tables(target);
  return query execute format('select row(%s)::text from %s t where bedo_move.group_of(row(%s)::text, $1) = any ($2)', t.line, t.target, t.key) using groups, which;
end
$$;

-- Where the counters that number new rows stand.
create or replace function bedo_move.counters(out counter regclass, out last bigint, out called boolean) returns setof record
language plpgsql stable set search_path = pg_catalog as $$
begin
  for counter in select c.oid::regclass from pg_class c
    where c.relkind = 'S' and c.relnamespace in ('app'::regnamespace, 'audit'::regnamespace, 'app_meta'::regnamespace) order by 1
  loop
    execute format('select last_value, is_called from %s', counter) into last, called;
    return next;
  end loop;
end
$$;

-- --- writing, while it is closed -------------------------------------------------------------------------------------

-- Whoever writes with the functions below carries over rows that were checked when they were written first. The triggers
-- that check them, or keep records of changes, have nothing to do then. Nobody can open this database until that is over.
-- Says the number of what it has until now.
create or replace function bedo_move.begin_writing() returns uuid
language plpgsql volatile security definer set search_path = pg_catalog as $$
begin
  perform bedo_move.take_turns();
  if (bedo_move.state()).state = 'open' then raise exception 'This database is open: only the site writes into it'; end if;
  set local session_replication_role = replica;
  return (bedo_move.state()).has;
end
$$;

-- Takes these groups of rows out of a table, to put in the other database's.
create or replace function bedo_move.clear(target regclass, groups integer, which integer[]) returns bigint
language plpgsql volatile security definer set search_path = pg_catalog set timezone = 'UTC' set datestyle = 'ISO, MDY' set intervalstyle = 'postgres' set extra_float_digits = 1 set bytea_output = 'hex' as $$
declare
  t record;
  amount bigint;
begin
  select * into strict t from bedo_move.tables(target);
  perform bedo_move.begin_writing();
  execute format('delete from %s t where bedo_move.group_of(row(%s)::text, $1) = any ($2)', t.target, t.key) using groups, which;
  get diagnostics amount = row_count;
  return amount;
end
$$;

create or replace function bedo_move.add(target regclass, lines text[]) returns bigint
language plpgsql volatile security definer set search_path = pg_catalog set timezone = 'UTC' set datestyle = 'ISO, MDY' set intervalstyle = 'postgres' as $$
declare
  t record;
  amount bigint;
begin
  select * into strict t from bedo_move.tables(target);
  perform bedo_move.begin_writing();
  execute format('insert into %1$s (%2$s) overriding system value select %3$s from (select line::%1$s as l from unnest($1) line offset 0) read', t.target, t.columns, t.fields) using lines;
  get diagnostics amount = row_count;
  return amount;
end
$$;

create or replace function bedo_move.set_counter(counter regclass, last bigint, called boolean) returns void
language plpgsql volatile security definer set search_path = pg_catalog as $$
begin
  perform bedo_move.begin_writing();
  perform 1 from bedo_move.counters() c where c.counter = set_counter.counter;
  if not found then raise exception '% is not a counter of the site', counter; end if;
  perform setval(counter, last, called);
end
$$;

-- The messages have a table for every month. The site makes them ahead of time, in the database that it works with; these
-- are the ones that this database does not have yet ("app.messages_2027_01").
create or replace function bedo_move.add_months(names text[]) returns void
language plpgsql volatile security definer set search_path = pg_catalog as $$
declare
  name text;
  month date;
begin
  perform bedo_move.begin_writing();
  foreach name in array names loop
    month := to_date(substring(name from '^app[.]messages_(\d{4}_\d{2})$'), 'YYYY_MM');
    if month is null then raise exception '% is not a month of the messages', name; end if;
    execute format('create table app.%I partition of app.messages for values from (%L) to (%L)', to_char(month, '"messages_"YYYY_MM'),
      app.message_partition_bound(month), app.message_partition_bound((month + interval '1 month')::date));
  end loop;
end
$$;

-- An update of the site (supabase/migrations) that was run in the other database already. The server has its text from the
-- site's own source, and looked at whether it is the one that was run there.
create or replace function bedo_move.run_update(version text, name text, checksum text, statements text) returns void
language plpgsql volatile security definer set search_path = "$user", public, extensions set client_min_messages = warning as $$
begin
  perform bedo_move.take_turns();
  if (bedo_move.state()).state = 'open' then raise exception 'This database is open: the site works with it'; end if;
  execute statements;
  insert into app_meta.schema_migrations (version, name, checksum) values (run_update.version, run_update.name, run_update.checksum);
end
$$;

-- This closed database has everything that was written into the other one up to this moment: next_number(), if the server's
-- database gave it.
create or replace function bedo_move.equal_as_of(moment timestamptz, number uuid) returns void
language plpgsql volatile security definer set search_path = pg_catalog as $$
declare
  now_is record;
begin
  perform bedo_move.begin_writing();
  now_is := bedo_move.state();
  if now_is.state = 'closed' then
    perform bedo_move.note(jsonb_strip_nulls(jsonb_build_object('state', 'closed', 'turn', now_is.turn, 'as_of', moment, 'has', number)));
  end if;
end
$$;

-- --- who may do what -------------------------------------------------------------------------------------------------

revoke all on schema bedo_move from public;
revoke all on all functions in schema bedo_move from public;
grant usage on schema bedo_move to bedo_copy, bedo_api;
grant execute on all functions in schema bedo_move to bedo_copy;
grant execute on function bedo_move.open_if_abandoned() to bedo_api;
commit;

select (bedo_move.state()).state as this_database_is, count(*) as functions,
  count(*) filter (where has_function_privilege('bedo_api', p.oid, 'execute')) as of_these_for_the_site
from pg_proc p where p.pronamespace = 'bedo_move'::regnamespace;
