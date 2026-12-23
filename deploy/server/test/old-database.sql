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
insert into app.site_checks (kind, ok, database_ms, checked_at)
select 'heartbeat', true, random() * 9, now() - n * interval '1 minute' from generate_series(1, 43214) n;
