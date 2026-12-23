-- Bedo Family - copies on the owner's own server, from the Admin Dashboard (D-72).
--
-- The owner's server takes complete, checked copies of this database (D-71, deploy/server). This adds what the page
-- "Server copies" of the Admin Dashboard needs: a Super Admin presses "Copy now"; the server asks the site every minute
-- whether a copy is wanted, takes it and tells the site how it goes. It is always the server that calls the site, so
-- nothing on that server is opened to the internet. Copies only read here: they change and delete nothing.
--
-- The server proves who it is with a token. It gets it once, for a one-time code that a Super Admin makes in the
-- dashboard. Both are stored only as SHA-256 hashes.
--
-- Additive: two new tables, and one function that counts the stored photos and files. Nothing that exists is changed.
-- Until this update is run the page says that it is not available, and everything else works exactly as before.

-------------------------------------------------------------------------------------------------------
-- The server that takes the copies.
-------------------------------------------------------------------------------------------------------
create table app.copy_server (
  id               boolean primary key default true check (id),
  -- The one-time code for connecting a server, while one is open.
  code_hash        text check (code_hash ~ '^[0-9a-f]{64}$'),
  code_expires_at  timestamptz,
  code_by          uuid references app.admin_accounts (id),
  -- The connected server: its token, the name it gave itself, and when it last called.
  token_hash       text check (token_hash ~ '^[0-9a-f]{64}$'),
  name             text check (length(name) between 1 and 200),
  connected_by     uuid references app.admin_accounts (id),
  connected_at     timestamptz,
  last_seen_at     timestamptz,
  constraint copy_server_code check (num_nulls(code_hash, code_expires_at, code_by) in (0, 3)),
  constraint copy_server_token check (num_nulls(token_hash, name, connected_by, connected_at, last_seen_at) in (0, 5))
);
comment on table app.copy_server is
  'Copies on the owner''s server (D-72): the connected server and the one-time code for connecting one, both as hashes. One row.';
insert into app.copy_server (id) values (true);
create trigger copy_server_no_delete before delete on app.copy_server
  for each row execute function app.forbid_mutation();
create trigger copy_server_no_truncate before truncate on app.copy_server
  for each statement execute function app.forbid_mutation();

-------------------------------------------------------------------------------------------------------
-- The copies: asked for in the dashboard, or taken by the server on its own every night.
-------------------------------------------------------------------------------------------------------
create table app.server_copies (
  id              bigint generated always as identity primary key,
  -- waiting: asked for, and the server has not begun yet. complete: the copy is the same as this database, value for
  -- value. failed: nothing of it was kept, and the earlier copies are as they were.
  state           text not null check (state in ('waiting', 'running', 'complete', 'failed')),
  -- The admin who pressed the button; null for the copies the server takes by itself.
  requested_by    uuid references app.admin_accounts (id),
  requested_at    timestamptz not null default now(),
  -- The server's own name for it, from the time it began there. The same one may be reported more than once.
  attempt         text unique check (attempt ~ '^[0-9]{8}_[0-9]{6}$'),
  started_at      timestamptz,
  finished_at     timestamptz,
  step            text check (step in ('reading', 'writing', 'comparing', 'files')),
  -- What is in the copy, counted there.
  table_count     integer check (table_count >= 0),
  row_count       bigint check (row_count >= 0),
  user_count      bigint check (user_count >= 0),
  chat_count      bigint check (chat_count >= 0),
  message_count   bigint check (message_count >= 0),
  -- Photos and files kept with it, and those that could not be fetched (they are tried again with the next copy).
  file_count      bigint check (file_count >= 0),
  file_bytes      bigint check (file_bytes >= 0),
  missing_files   bigint check (missing_files >= 0),
  seconds         integer check (seconds >= 0),
  reason          text check (length(reason) between 1 and 500),
  -- When the site last heard how it ended. A server tells its last copies again once it is connected, so what was told
  -- since then is on the connected server, and the rest is of a server that was connected before.
  told_at         timestamptz,
  constraint server_copies_begun check (state in ('waiting', 'failed') or (attempt is not null and started_at is not null)),
  constraint server_copies_ended check ((finished_at is not null) = (state in ('complete', 'failed'))),
  constraint server_copies_reason check ((reason is not null) = (state = 'failed'))
);
comment on table app.server_copies is
  'Copies on the owner''s server (D-72): one row per copy, from asking for it to how it ended. The copies themselves are on that server.';
-- One at a time: a copy that is waiting or running keeps a second one from being asked for.
create unique index server_copies_one_open on app.server_copies ((true)) where state in ('waiting', 'running');
create index server_copies_requested_idx on app.server_copies (requested_at desc);

-------------------------------------------------------------------------------------------------------
-- How many photos and files are stored now, for comparing with a copy. They are listed in Supabase's own table, which
-- the API's role cannot read; the function gives it these two numbers and nothing else.
-------------------------------------------------------------------------------------------------------
create function app.stored_files(out files bigint, out bytes bigint)
returns record
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  files := 0;
  bytes := 0;
  if pg_catalog.to_regclass('storage.objects') is not null then
    execute 'select count(*), coalesce(sum((o.metadata ->> ''size'')::bigint), 0) from storage.objects o' into files, bytes;
  end if;
end;
$$;
comment on function app.stored_files() is 'D-72: the number and the size of all stored photos and files.';

-------------------------------------------------------------------------------------------------------
-- Privileges: only the API's runtime role, only what it needs; nothing for Supabase's client roles.
-------------------------------------------------------------------------------------------------------
revoke all on app.copy_server, app.server_copies from public;
revoke all on function app.stored_files() from public;
do $$
declare
  client_role text;
begin
  foreach client_role in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = client_role) then
      execute format('revoke all on app.copy_server, app.server_copies from %I', client_role);
      execute format('revoke all on function app.stored_files() from %I', client_role);
    end if;
  end loop;
end
$$;
grant select on app.copy_server to bedo_runtime;
grant update (code_hash, code_expires_at, code_by, token_hash, name, connected_by, connected_at, last_seen_at) on app.copy_server to bedo_runtime;
grant select, insert on app.server_copies to bedo_runtime;
grant update (state, attempt, started_at, finished_at, step, table_count, row_count, user_count, chat_count, message_count,
  file_count, file_bytes, missing_files, seconds, reason, told_at) on app.server_copies to bedo_runtime;
grant execute on function app.stored_files() to bedo_runtime;
