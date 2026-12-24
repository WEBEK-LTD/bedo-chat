-- What the old database of the tests holds: about as many rows as the live one, with Arabic, emoji, quotes and backslashes.
\set ON_ERROR_STOP 1
select format('create table app.messages_2026_%s partition of app.messages for values from (%L) to (%L)', to_char(m, 'MM'), app.message_partition_bound(m::date), app.message_partition_bound((m + interval '1 month')::date))
from (values (timestamp '2026-10-01'), (timestamp '2026-11-01'), (timestamp '2026-12-01')) t(m)
where to_regclass('app.messages_2026_' || to_char(m, 'MM')) is null \gexec
create function pg_temp.id_at(at timestamptz) returns uuid language sql as $$
  select overlay(lpad(to_hex((extract(epoch from at) * 1000)::bigint), 12, '0') || md5(random()::text) placing '7' from 13 for 1)::char(32)::uuid $$;
insert into app.users (phone, name, username, bio)
select '+6140' || lpad(n::text, 7, '0'), case n % 3 when 0 then 'طالب ' || n when 1 then 'Student ' || n else 'Zoë Müller ' || n end,
  case when n % 2 = 0 then 'Student_' || n end, case when n % 5 = 0 then '📚 مذاكرة' end
from generate_series(1, 417) n;
insert into app.conversations (type, created_by, title, last_seq)
select 'group', (select id from app.users order by phone limit 1), 'Group ' || n, 0 from generate_series(1, 34) n;
insert into app.conversation_members (conversation_id, user_id, role)
select c.id, u.id, 'member' from app.conversations c, (select id from app.users order by phone limit 60) u;
insert into app.messages (id, conversation_id, seq, sender_id, client_id, text, created_at)
select pg_temp.id_at(at), c.id, n, (select id from app.users where phone = '+6140' || lpad((1 + (n * 7) % 60)::text, 7, '0')), gen_random_uuid(),
  'رسالة رقم ' || n || E' 🎓\nline two with "quotes", \\ and ''apostrophes''', at
from app.conversations c, generate_series(1, 140) n, lateral (select timestamptz '2026-10-05 08:00+00' + n * interval '12 hours' as at) t;
update app.conversations set last_seq = 140, last_message_at = now();
insert into app.update_log (user_id, seq, kind, data)
select u.id, n, 'message.new', jsonb_build_object('n', n, 'text', 'تحديث') from app.users u, generate_series(1, 188) n;
insert into app.user_sync_state (user_id, last_seq) select user_id, max(seq) from app.update_log group by user_id;
insert into app.site_checks (kind, ok, database_ms, checked_at)
select 'heartbeat', true, random() * 9, now() - n * interval '1 minute' from generate_series(1, 43214) n;
-- Supabase's own records of the photos and files. site.mjs hands the files out; both know what they are made of. The
-- first forty exist twice.
create role supabase_storage_admin;
create schema storage;
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid, created_at timestamptz default now(),
  updated_at timestamptz default now(), last_accessed_at timestamptz default now(), metadata jsonb, path_tokens text[] generated always as (string_to_array(name, '/')) stored,
  version text, owner_id text, user_metadata jsonb, unique (bucket_id, name));
alter table storage.objects enable row level security;
create function storage.record(name text) returns jsonb language sql as $$
  select jsonb_build_object('eTag', '"' || md5(content) || '"', 'size', octet_length(content), 'mimetype', 'image/jpeg', 'cacheControl', 'max-age=3600')
  from (select repeat(last || e'\n', substring(last from '^\d+')::int) as content from (select substring(name from '[^/]+$') as last) l) c $$;
insert into storage.objects (bucket_id, name, metadata)
select bucket, name, storage.record(name) from (
  select 'chat-media' as bucket, format('%s/%s-photo.jpg', md5(n::text), n * n) as name from generate_series(1, 230) n
  union all select 'profile-photos', format('%s/%s-photo.jpg', n, n * n) from generate_series(1, 40) n
  union all select 'stickers', format('pack/%s-sticker.webp', n) from generate_series(1, 5) n) files;
alter schema storage owner to supabase_storage_admin;
alter table storage.objects owner to supabase_storage_admin;
