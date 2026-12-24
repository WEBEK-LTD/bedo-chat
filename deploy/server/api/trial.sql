-- D-73: turns a copy of the live database into the trial's own. What leads from it to anybody outside, and what only the
-- live site may know, is taken out. It is run as the owner of the server's databases, in one go, on a database that was
-- just made from a copy and that nothing uses yet. The copy itself stays as it is.
do $$
begin
  if current_database() !~ '^bedo_trial' then
    raise exception 'This is only for the database of the trial. This one is %, and nothing was changed in it.', current_database();
  end if;
end
$$;

begin;
-- On the live site triggers protect some of these rows from being changed.
set local session_replication_role = replica;

-- People's phones: where notifications go, and the key they are sent with.
delete from app.push_subscriptions;
delete from app.push_keys;

-- The keys of WhatsApp and GIPHY.
update app.otp_settings set waabek_api_key_enc = null;
update app.gif_settings set giphy_key_enc = null;
update app.otp_settings_recovery set token_hash = null, expires_at = null, opened_at = null, key_saved_at = null, failed_attempts = 0;

-- Sign-ins with a fixed code.
update app.review_account_settings set enabled = false, code_enc = null;
update app.test_account_settings set enabled = false, code_enc = null;

-- The server that takes the copies belongs to the live site.
update app.copy_server
  set code_hash = null, code_expires_at = null, code_by = null,
      token_hash = null, name = null, connected_by = null, connected_at = null, last_seen_at = null;

-- Links with which the owner lets an admin set a password.
delete from app.admin_password_setup;

-- Authenticator codes: only the live site can read them. The trial gives every admin one of its own (trial/codes.ts).
update app.admin_accounts set totp_secret_enc = null, totp_confirmed_at = null, totp_last_step = null;

-- Everybody is signed out, and what lasts minutes is forgotten.
update app.sessions set revoked_at = now(), revoke_reason = 'logout' where revoked_at is null;
delete from app.retired_refresh_tokens;
update app.admin_sessions set revoked_at = now() where revoked_at is null;
delete from app.otp_challenges;
delete from app.ephemeral;
delete from app.rate_counters;
delete from app.rate_events;
delete from app.presence_devices;
commit;
