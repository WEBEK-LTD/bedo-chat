-- Bedo Family - reporting comments on channel posts (D-65).
--
-- A subscriber reports another person's comment under a channel post, with the same reasons and details as a
-- reported message. The report names the comment (app.reports.comment_id), keeps its channel in conversation_id and
-- the comment's text at the time of the report in message_text (the column every report already uses for the reported
-- text). In the Admin Dashboard an admin can remove the reported comment for everyone: the comment is soft-deleted as
-- by that admin (app.channel_comments.removed_by_admin, like app.messages.removed_by_admin) and its text is kept in
-- audit.channel_comment_revisions with the admin as the actor (D-17).
--
-- Additive: two new nullable columns (no default, so no stored row is rewritten), one partial index, one check on
-- app.reports, and one new commit-time trigger. The only replaced object is the check channel_comments_deleted_by of
-- app.channel_comments (a table that is new and empty on the live site): a deleted comment now names exactly one of
-- the user who deleted it (deleted_by) or the admin who removed it (removed_by_admin). Every other guard stays as it
-- is. Until this update is run the API keeps working exactly as before and reporting a comment says "not available".

-------------------------------------------------------------------------------------------------------
-- Reports about a comment.
-------------------------------------------------------------------------------------------------------
alter table app.reports add column comment_id uuid references app.channel_comments (id);
comment on column app.reports.comment_id is
  'D-65: the reported comment on a channel post (conversation_id is its channel, message_text its text when reported).';
-- A comment report names its channel and no message.
alter table app.reports add constraint reports_comment_has_channel check (comment_id is null or (conversation_id is not null and message_id is null));
-- Reports about one comment (only reports about comments are in it, so it starts empty).
create index reports_comment_idx on app.reports (comment_id) where comment_id is not null;

-------------------------------------------------------------------------------------------------------
-- A comment an admin removed: deleted for everyone, by that admin (not by a user).
-------------------------------------------------------------------------------------------------------
alter table app.channel_comments add column removed_by_admin uuid references app.admin_accounts (id);
comment on column app.channel_comments.removed_by_admin is
  'D-65: set when an admin removed the comment from the Admin Dashboard (a reported comment); deleted_by is then null.';
alter table app.channel_comments drop constraint channel_comments_deleted_by;
alter table app.channel_comments add constraint channel_comments_deleted_by check (
  (deleted_at is null) = (deleted_by is null and removed_by_admin is null) and (deleted_by is null or removed_by_admin is null)
);

-- At commit: an admin removal must have its revision in the same transaction, recorded as by that admin. (The existing
-- trigger channel_comments_require_revision still checks the revision's action and text for every deletion.)
create function app.require_channel_comment_admin_revision()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not exists (
    select 1 from audit.channel_comment_revisions r
    where r.comment_id = new.id
      and r.action = 'deleted'
      and r.actor_type = 'admin'
      and r.actor_id = new.removed_by_admin
      and r.tx_id = pg_catalog.pg_current_xact_id()
  ) then
    raise exception 'comment % was removed without the admin''s audit record', new.id using errcode = 'integrity_constraint_violation';
  end if;
  return null;
end;
$$;
create constraint trigger channel_comments_require_admin_revision
  after update on app.channel_comments
  deferrable initially deferred
  for each row
  when (new.removed_by_admin is not null)
  execute function app.require_channel_comment_admin_revision();

-------------------------------------------------------------------------------------------------------
-- Privileges: only the API's runtime role, only what it needs; nothing for Supabase's client roles.
-------------------------------------------------------------------------------------------------------
revoke all on app.reports, app.channel_comments from public;
revoke all on function app.require_channel_comment_admin_revision() from public;
do $$
declare
  client_role text;
begin
  foreach client_role in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = client_role) then
      execute format('revoke all on app.reports, app.channel_comments from %I', client_role);
      execute format('revoke all on function app.require_channel_comment_admin_revision() from %I', client_role);
    end if;
  end loop;
end
$$;

-- app.reports keeps its grants (select and insert cover the new column; reports never change). On comments the API
-- may set removed_by_admin, besides the columns it could already update.
grant update (removed_by_admin) on app.channel_comments to bedo_runtime;
