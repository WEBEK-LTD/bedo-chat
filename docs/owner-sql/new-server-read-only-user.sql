-- Bedo Family: the user the new server reads this database with (D-71). It may read everything and write nothing.
--
-- Paste the five lines that the server's installer printed (KEY 1 to KEY 4 and CHECK; "bedo-copy key" shows them again)
-- over the five example lines below, then Run once in the Supabase SQL Editor. Running it again with the lines of
-- another installation replaces the key, and the earlier server can no longer sign in.
--
-- The lines are not secret: they only let the database recognise the server's password, which never leaves the server.
-- No table is changed and no migration belongs to this. To take the access away again:
--   drop role bedo_copy;
do $user$
declare
  lines constant text := $lines$
KEY 1   00000000 00000000 00000000 00000000 00000000
KEY 2   00000000 00000000 00000000 00000000 00000000
KEY 3   00000000 00000000 00000000 00000000 00000000
KEY 4   00000000 00000000 00000000 00000000 00000000
CHECK   00000000
$lines$;
  digits   text;
  key      bytea;
  verifier text;
begin
  select regexp_replace(string_agg(m[2], '' order by m[1]), '\s', '', 'g') into digits
    from regexp_matches(lines, 'KEY ([1-4])\s+((?:[0-9a-f]{8}\s+){5})', 'g') m;
  if length(digits) is distinct from 160
    or left(encode(sha256(convert_to(digits, 'UTF8')), 'hex'), 8) is distinct from (regexp_match(lines, 'CHECK\s+([0-9a-f]{8})'))[1]
  then
    raise exception 'These are not the lines of the server. Copy all five again (on the server: bedo-copy key).';
  end if;
  key := decode(digits, 'hex');
  verifier := format('SCRAM-SHA-256$4096:%s$%s:%s', encode(substring(key from 1 for 16), 'base64'),
    encode(substring(key from 17 for 32), 'base64'), encode(substring(key from 49 for 32), 'base64'));

  if not exists (select from pg_roles where rolname = 'bedo_copy') then
    create role bedo_copy;
  end if;
  -- One copy needs two connections. Row security, should a table get it one day, may not hide rows from a copy.
  execute format('alter role bedo_copy login bypassrls connection limit 4 password %L', verifier);
  grant pg_read_all_data to bedo_copy;
  alter role bedo_copy set default_transaction_read_only = on;
end
$user$;

select rolname as "user", rolcanlogin as can_sign_in, rolsuper as administrator,
  pg_has_role('bedo_copy', 'pg_read_all_data', 'usage') as reads_everything
from pg_roles where rolname = 'bedo_copy';
