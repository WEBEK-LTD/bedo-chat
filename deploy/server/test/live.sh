# shellcheck shell=bash
# shellcheck disable=SC2034,SC2154 # run.sh, which reads this file, sets and uses the same names
# The parts of the live site (D-76): ../live on clean servers, with the site's real API on both sides. live/world.mjs plays
# the website, Cloudflare, WhatsApp, Apple, Google, Supabase and GitHub under names that only the containers know, and
# live/people.mjs plays people who write all the time. Only what the installers fetch comes from the internet.
#
#   live           from the first line to the last: what has to be there first, the installer with its questions, the
#                  check, the move and the way back while people write, restarts, the installer again (also when the site
#                  is down on this server), and taking it away again
#   live_updates   newer versions by themselves: a good one, one that cannot be made, one that does not start, one that
#                  was cut off in the middle
#   live_cuts      moves that are cut off at any moment: the power, the network, the programs, the two databases,
#                  Cloudflare. BEDO_TEST_CUTS=<how many>
#   live_eight     the short way on release 8, where root also has a strict umask

LIVE=/repo/deploy/server/test/live

# --- helpers -----------------------------------------------------------------------------------------------------------

live_world() { # an old database and a world for this part alone: the site's users belong to a whole PostgreSQL
  local name world=(--user "$(id -u):$(id -g)" -v "$ROOT:/repo:ro" -v "$SITE:/world/$PART" -e "NODE_EXTRA_CA_CERTS=/world/$PART/ca.crt")
  local played=({supabase,waabek,github,cloudflare}.example.test api.push.apple.com {oauth2,fcm}.googleapis.com region1.v2.argotunnel.com)
  OLD=$RUN-old-$PART OLD_DATABASE=old OLD_USER=bedo_copy SITE_HOST=${PART//_/-}.site.example.test WORLD=$RUN-world-$PART
  old_server "$OLD"
  OLD_IS_AT=$(address_of "$OLD")
  cp "$WORK/live.crt" "$SITE/site.crt"
  cp "$WORK/live.key" "$SITE/site.key"
  cp "$WORK/ca.crt" "$SITE/ca.crt"
  mkdir -p "$SITE/source"
  echo "postgresql://bedo_api:api@$OLD_IS_AT/old" > "$SITE/database"
  old << 'SQL'
create role bedo_api login password 'api' in role bedo_runtime;
alter role bedo_api set statement_timeout = '15s';
alter role bedo_api set idle_in_transaction_session_timeout = '30s';
insert into app.group_settings (conversation_id) select id from app.conversations;
insert into app.sessions (user_id, refresh_hash, platform, device_name, expires_at)
select id, md5(phone) || md5(id::text), 'web', 'People', now() + interval '90 days' from (select * from app.users order by phone limit 12) u;
SQL
  old -c "select json_agg(json_build_object('user', user_id, 'session', id, 'chat', (select id from app.conversations order by title limit 1 offset n % 3)))
    from (select *, row_number() over (order by user_id) n from app.sessions where device_name = 'People') s" > "$SITE/people.json"
  docker run --rm "${world[@]}" node:24-slim node "$LIVE/world.mjs" prepare "/world/$PART" | old
  for name in "$SITE_HOST" "api.$SITE_HOST" "${played[@]}"; do world+=("--add-host=$name:127.0.0.1"); done
  docker run -d --name "$WORLD" "${world[@]}" node:24-slim node "$LIVE/world.mjs" "/world/$PART" > /dev/null
  SITE_IS_AT=$(address_of "$WORLD")
  NAMES=("${played[@]/%/:$SITE_IS_AT}")
  until_true 600 says '"status":"ok"' the_site /api/health/ready || bad 'the played world works'
}
the_site() { # the_site <path> [options of curl]: as a visitor of the website
  curl -q -sS --noproxy '*' --cacert "$WORK/ca.crt" --resolve "$SITE_HOST:443:$SITE_IS_AT" --max-time 60 -H "origin: https://$SITE_HOST" -H 'content-type: application/json' \
    -H 'x-bedo-csrf: 1' "${@:2}" "https://$SITE_HOST$1"
}
stands() { # stands <site> <server>: what the website says about its own database and about the server
  is "$(the_site /api/health/server | grep -oE '^\{"site":"[a-z]+","server":"[a-z]+"')" "{\"site\":\"$1\",\"server\":\"$2\""
}
own() { # this server's database of the live site
  docker exec -i "$SERVER" runuser -u bedo-db -- env LD_LIBRARY_PATH=/opt/bedo-live/pgsql/lib /opt/bedo-live/pgsql/bin/psql -X -qAt -v ON_ERROR_STOP=1 -h /run/bedo-live-db -U postgres -d bedo "$@"
}
where() { # the database that the site works with: old or own. Nothing when it is not exactly one
  local -a states
  states=("$(old -c 'select state from bedo_move.state()' 2> /dev/null || true)" "$(own -c 'select state from bedo_move.state()' 2> /dev/null || true)")
  case ${states[*]} in 'open closed') echo old ;; 'closed open') echo own ;; esac
}
admin() { # admin <what> [code]: the Super Admin in the dashboard, with codes of the authenticator that nobody has used yet
  "$(where | grep . || echo old)" -c 'update app.admin_accounts set totp_last_step = null'
  docker exec "$WORLD" node "$LIVE/admin.mjs" "/world/$PART" "$@"
}

play_cloudflared() { # another program in place of cloudflared, which the installer takes for the right one
  local python sum
  python=$(on sh -c 'command -v python3 || echo /usr/libexec/platform-python')
  on install -d -m 0755 /opt/bedo-live /opt/bedo-live/test
  docker cp -q "$HERE/live/connector.mjs" "$SERVER:/opt/bedo-live/test/connector.mjs"
  { echo "#!$python -I"; cat "$HERE/live/cloudflared.py"; } | docker exec -i "$SERVER" sh -c 'cat > /opt/bedo-live/cloudflared; chmod 0755 /opt/bedo-live/cloudflared; chmod 0644 /opt/bedo-live/test/connector.mjs'
  sum=$(on sha256sum /opt/bedo-live/cloudflared)
  on sed -i.right "s/^CLOUDFLARED_SHA256=.*/CLOUDFLARED_SHA256=${sum%% *}/" /root/bedo-live/deploy/server/api/program.sh
}
live_values() { test_values | grep -vx -e -e; echo BEDO_SOURCE_AT=https://github.example.test/owner/project; }
install_live() { # the installer, with nobody at the keyboard
  local values
  mapfile -t values < <(live_values)
  docker exec "$SERVER" env "${values[@]}" bash -c "umask ${MASK:-022}; exec bash /root/bedo-live/deploy/server/live/install.sh"
}
open_installer() { # open_installer <window>: the installer in a terminal of the owner's
  local values
  mapfile -t values < <(live_values)
  window "$1" env "${values[@]}" bash -c "umask ${MASK:-022}; exec bash /root/bedo-live/deploy/server/live/install.sh"
}
ended() { # ended <window> <exit code>
  until_true 6000 on test -e "/root/$1/exit" && is "$(on cat "/root/$1/exit")" "$2" || { shown "$1" | tail -n 30; return 1; }
}
the_code() { # the_code <window>: the one that the installer shows when it asks for the keys
  until_true 6000 says 'Waiting for your answer there' shown "$1"
  shown "$1" | grep -oE '^ +[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$' | tail -n 1 | tr -d ' '
}
ask_and_answer() { # ask_and_answer <window> <answer> <command...>: a command that asks yes or no, once
  local name=$1 answer=$2
  shift 2
  window "$name" "$@"
  until_true 1800 says 'Type yes or no: ' shown "$name" || { shown "$name" | tail -n 30; return 1; }
  types "$name" "$answer\n"
}

ready_server() { # ready_server <release>: with the copies and everything of the live site, ready for the move
  live_world
  server "$1"
  docker cp -q "$HERE/window.py" "$SERVER:/root/window.py"
  bring_source /root/bedo-live
  install_it > "$WORK/$PART.copies" 2>&1 || bad 'the installer of the copies finishes'
  let_in
  on bedo-copy connect "$(admin code)" >> "$WORK/$PART.copies" 2>&1 || bad 'the server is connected with the dashboard'
  on bedo-copy now >> "$WORK/$PART.copies" 2>&1 || bad 'a copy is complete'
  old < "$ROOT/docs/owner-sql/site-move-functions.sql" > /dev/null
  play_cloudflared
  open_installer install
  admin allow "$(the_code install)" > /dev/null
  touch "$SITE/authorized"
  check 'the live site is installed' ended install 0
  check 'and ready for the move' says 'READY. The site can move to this server whenever you like.' shown install
}

begin_writing() { docker exec -d "$WORLD" node "$LIVE/people.mjs" "/world/$PART" "$1"; }
end_writing() { # until the last message was taken
  touch "$SITE/$1.stop"
  until_true 3000 test -e "$SITE/$1.json" || bad "$1: people could not send what they had written"
}
of() { node -p 'const said = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]]; Array.isArray(said) ? said.join(", ") : said' "$SITE/$1.json" "$2"; } # of <name> <what>
same_messages() { # same_messages <name> <old or own>: every message that was taken is there once, and no other one
  diff <("$2" -c "select client_id || ' ' || text from app.messages where text like '$1 %' order by client_id::text collate \"C\"") "$SITE/$1.taken"
}
equal() { # the two databases have the same rows; asked again, because the site goes on
  local _
  for _ in $(seq 1 60); do
    on systemctl start bedo-live-keep.service > /dev/null 2>&1 || true
    [ "$(old < "$HERE/../compare.sql")" != "$(own < "$HERE/../compare.sql")" ] || return 0
    nap 2
  done
  diff <(old < "$HERE/../compare.sql") <(own < "$HERE/../compare.sql")
}
live_left() { # what is on the server of the live site
  script << 'END' || true
ls -d /opt/bedo-live /etc/bedo-live /var/lib/bedo-live /home/bedo-live /run/bedo-live* /run/bedo-link /root/bedo-live /usr/local/bin/bedo-live /etc/systemd/system/bedo-live* /var/cache/bedo-live* /var/cache/private/bedo-live* 2> /dev/null
getent passwd bedo-live bedo-link
systemctl list-units --all --no-legend 'bedo-live*'
END
}

# --- the parts ---------------------------------------------------------------------------------------------------------

part_live() {
  local answer code copy first other photos said secret took turn=11111111-1111-4111-8111-111111111111
  live_world
  server 9
  on mount -o remount,hidepid=2 /proc
  check 'programs do not see those of other users here, as under cPanel' is "$(on runuser -u nobody -- sh -c 'ls -d /proc/1 2> /dev/null' || true)" ''
  docker cp -q "$HERE/window.py" "$SERVER:/root/window.py"
  bring_source /root/bedo-live

  # What has to be there first. Nothing is made as long as something is missing.
  check 'without the copies: says that they come first' says 'the copies of the database have to be on this server first' install_live
  install_it > "$WORK/$PART.copies" 2>&1 || bad 'the installer of the copies finishes'
  let_in
  check 'without the dashboard: says so' says 'has to be connected with the Admin Dashboard first' install_live
  check 'the real site connects the server' says CONNECTED on bedo-copy connect "$(admin code)"
  check 'without a complete copy: says how to get one' says 'Take one first: bedo-copy now' install_live
  check 'a complete copy, with the photos and files that the real site gives' says COMPLETE on bedo-copy now
  check 'without the functions in the old database: says which file they are in' says 'site-move-functions.sql has to be run there first' install_live
  old < "$ROOT/docs/owner-sql/site-move-functions.sql" > /dev/null
  check 'with them in the old database, copies go on as before' says 'value for value' on bedo-copy now
  old -c "select bedo_move.close(600, '$turn')" > /dev/null
  check 'when the site is on its way to another server: says so' says 'the site works on another server, or is on its way there' install_live
  old -c 'begin' -c 'select bedo_move.stay_closed()' -c "select bedo_move.equal_as_of(now() - interval '14 minutes', '$turn')" -c 'commit' > /dev/null
  check 'when it works on another server: says so' says 'the site works on another server, or is on its way there' install_live
  old -c "select bedo_move.equal_as_of(now() - interval '16 minutes', '$turn')" > /dev/null
  check 'when no server has it any more, and the old database is closed: says how to open it' says 'select bedo_move.open();' install_live
  old -c 'select bedo_move.open();' > /dev/null
  check 'then the site works again' until_true 100 says '"status":"ok"' the_site /api/health/ready
  echo 60 > "$SITE/other-time"
  check 'with a wrong clock: says so' says 'seconds off. To put it right: timedatectl set-ntp true' install_live
  rm "$SITE/other-time"
  touch "$SITE/no-tunnels"
  nap 0.5
  check 'when Cloudflare is out of reach: says which port' says 'Cloudflare cannot be reached from this server. A firewall has to let it out on port 7844' install_live
  rm "$SITE/no-tunnels"
  touch "$SITE/away"
  check 'when the website does not answer: says so' says "does not answer this server" install_live
  rm "$SITE/away"
  check 'nothing was made so far' is "$(live_left | grep -v '^/root/bedo-live$')" ''

  # The installer asks for two things. A no is an answer, and it goes on from there the next time.
  play_cloudflared
  open_installer closed
  the_code closed > /dev/null
  on pkill -KILL -f 'window.py /root/closed'
  open_installer first # somebody closed the window at the question, and begins again
  code=$(the_code first)
  check 'it asks for the keys and shows a code; the dashboard shows the same one' says "\"state\":\"waiting\",\"code\":\"$code\"" admin show
  admin refuse > /dev/null
  check 'a no in the dashboard: it stops' ended first 1
  check 'and says why' says 'The answer in the dashboard was no, and nothing was sent.' shown first
  check 'no keys are here' is "$(on ls /etc/bedo-live | grep -c key)" 0
  touch "$SITE/not-authorized"
  open_installer second
  check 'a yes in the dashboard' is "$(admin allow "$(the_code second)")" sealed
  check 'a no at Cloudflare: it stops' ended second 1
  check 'and says how it goes on' says 'To go on from here, run the installer again.' shown second
  check 'what was here already was not made again' is "$(shown second | grep -c 'already here')" 3
  rm "$SITE/not-authorized"
  touch "$SITE/other-entry"
  echo 90 > "$SITE/name-takes"
  open_installer third
  until_true 1200 says 'https://dash.cloudflare.com/argotunnel?' shown third
  check 'it shows the link to Cloudflare, and does not ask for the keys again' says $'keys\n  already here' shown third
  touch "$SITE/authorized"
  until_true 600 says "Cloudflare has another entry for api.$SITE_HOST already. Put this server in its place? Type yes or no: " shown third
  types third 'yes\n'
  check 'the installer finishes' ended third 0
  check 'a new address is not known everywhere at once: it says so, and waits' says 'A new address can take up to half an hour to be known everywhere.' shown third
  check 'it says why the website does not reach it' says 'The website does not reach this server yet (answered with 530 by cloudflare on the way, not by the server)' shown third
  check 'everything outside accepts the keys' is "$(shown third | grep -A 9 'What the site needs from outside' | grep -c '^  OK  ')" 6
  check 'it says that nothing has moved yet' says 'READY. The site can move to this server whenever you like. Nothing has moved yet' shown third
  check 'and the site works with the old database, as before' stands open closed

  # Who can reach what.
  check 'it has no network port' is "$(listening)" ''
  check 'only its program can read the keys' is "$(on stat -c '%a %U' /etc/bedo-live/keys.json /etc/bedo-live/link.json /var/lib/bedo-live | tr '\n' ' ')" '400 bedo-live 400 bedo-link 700 bedo-db '
  secret=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).site.ACCESS_TOKEN_SECRET' "$SITE/keys.json")
  check 'they are nowhere else on the server' is "$(on sh -c 'grep -rlF -e "$1" /etc /opt/bedo-live /var/lib/bedo-live /var/log /run /root /tmp 2> /dev/null; journalctl --no-pager | grep -cF -e "$1"' sh "$secret" | tr '\n' ' ')" '/etc/bedo-live/keys.json 0 '
  check 'what Cloudflare allowed is not kept' is "$(on sh -c 'ls -d /run/bedo-link /home/*/.cloudflared /root/.cloudflared /opt/bedo-live/.cloudflared 2> /dev/null')" ''
  check 'another user of the server reaches neither the database' says 'Permission denied' on runuser -u nobody -- env LD_LIBRARY_PATH=/opt/bedo-db/pgsql/lib /opt/bedo-db/pgsql/bin/psql -h /run/bedo-live-db -U postgres -d bedo -c 'select 1'
  check 'nor the program' is "$(on runuser -u nobody -- curl -q -sS --unix-socket /run/bedo-live/program.sock http://program/api/health/live 2>&1 | grep -c '{')" 0
  check 'whoever comes in without the proof of the website learns nothing' is "$(on runuser -u bedo-link -- curl -q -sS -o /dev/null -w '%{http_code}' --unix-socket /run/bedo-live/program.sock http://program/api/health/live)" 404
  check 'the program is not the owner of its database' says 'Peer authentication failed' on runuser -u bedo-live -- env LD_LIBRARY_PATH=/opt/bedo-live/pgsql/lib /opt/bedo-live/pgsql/bin/psql -h /run/bedo-live-db -U postgres -d bedo -c 'select 1'
  check 'and has no rights in it before the move' says 'permission denied for schema app' on runuser -u bedo-live -- env LD_LIBRARY_PATH=/opt/bedo-live/pgsql/lib /opt/bedo-live/pgsql/bin/psql -h /run/bedo-live-db -U bedo_api -d bedo -c 'select count(*) from app.users'
  check 'the real cloudflared understands the settings of the way' says OK real_cloudflared --config /etc/bedo-live/link.yml tunnel ingress validate
  check 'and leads only this name to the program' is "$(real_cloudflared --config /etc/bedo-live/link.yml tunnel ingress rule "https://api.$SITE_HOST/api" 2>&1 | grep -cE "hostname: api.$SITE_HOST|service: unix:/run/bedo-live/program.sock")" 2

  # Again, and what stops a move before it begins.
  check 'the installer can run again, and asks nothing' says 'READY. The site can move' install_live
  check 'the check' says 'Everything is right.' on bedo-live check
  check 'the status' says 'The site works with the old database. This server is ready beside it.' on bedo-live status
  echo google > "$SITE/refuses"
  check 'a key that is not accepted: there is no move' says 'something above is not right yet, so the site was not moved' on bedo-live move
  rm "$SITE/refuses"
  echo 10 > "$SITE/robots"
  said=$(on bedo-live move 2>&1 || true)
  rm "$SITE/robots"
  check 'Cloudflare holds up one request in ten: there is no move' says 'something above is not right yet, so the site was not moved' echo "$said"
  check 'and it says what to do' says 'Bot Fight Mode has to be off' echo "$said"
  check 'nobody at the keyboard: there is no move' says 'Nothing was moved.' on bedo-live move
  ask_and_answer no no bedo-live move
  check 'a no: there is no move' ended no 1
  check 'the site goes on with the old database' stands open closed

  # The move, while people write.
  begin_writing move
  nap 6
  ask_and_answer move yes bedo-live move
  check 'the site moves to this server' ended move 0
  check 'and it says so' says 'MOVED. The site works on this server now' shown move
  nap 5
  end_writing move
  check "the website answers from the server (it stood still for $(of move longestPauseSeconds) seconds)" stands closed open
  check 'people were told to wait, and nothing else' is "$(of move others)" ''
  check "all $(of move taken) messages are here, each once" same_messages move own
  check 'and in the old database too' until_true 900 same_messages move old
  check 'the old database has everything' equal
  check 'the status says how current it is' says 'The site works on this server.
  The old database has everything up to' on bedo-live status
  check 'nothing is wrong' is "$(on bedo-live status | grep -c 'NOT WELL')" 0
  check 'it cannot move twice' says 'the site works on this server already' on bedo-live move
  check 'the way in works: a code by WhatsApp from this server' is "$(sign_in +201000000001)" 200
  check 'the device is known by its own name' says 'curl/' own -c 'select user_agent from app.sessions order by created_at desc limit 1'
  check 'the dashboard works, and still knows the server' says '"name":"host.example.test"' admin show
  photos=$(old -c 'select count(*) from storage.objects')
  check 'it says that the site works here, and counts the photos and files, which stayed where they were' dashboard_counts "$photos"

  # The nightly copies, now of the database that the site works with: also while the old one does not answer.
  begin_writing away
  copy=$(on bedo-copy now 2>&1 || true)
  check "a copy is the same as the site's database on this server" says "COMPLETE: the new copy is the same as the site's database on this server, value for value." echo "$copy"
  check 'with the photos and files' says "  $photos photos and files, " echo "$copy"
  docker pause "$OLD" > /dev/null
  copy=$(on bedo-copy now 2>&1 || true)
  check 'the old database does not answer: a copy is complete all the same' says "COMPLETE: the new copy is the same as the site's database on this server, value for value." echo "$copy"
  check 'and says what is missing' says 'Photos and files: left out, because the old database did not give their list.' echo "$copy"
  docker unpause "$OLD" > /dev/null
  end_writing away
  check "nobody noticed: $(of away taken) messages, and nobody waited or was refused" is "$(of away waits) $(of away others)" '0 '
  check 'the old database catches up by itself' until_true 1800 same_messages away old
  check 'it is not taken away while the site works here' says 'the site works on this server, or is on its way. It has to go back first' on bedo-live remove
  first=$(copies)
  check 'the copies are not taken away before it either' says 'First: bedo-live remove' remove_it
  check 'and are all there' is "$(copies)" "$first"

  # Restarts, while people write.
  begin_writing restarts
  nap 4
  on systemctl restart bedo-live@1.service && on systemctl restart bedo-live@2.service && on systemctl restart bedo-live-link@1.service && on systemctl restart bedo-live-link@2.service
  nap 4
  on systemctl kill -s KILL bedo-live-link@1.service
  nap 4
  end_writing restarts
  check 'the programs start again one after the other: nobody waits or is refused' is "$(of restarts waits) $(of restarts others)" '0 '
  check 'every message is here once' same_messages restarts own
  begin_writing reboot
  nap 4
  docker restart -t 30 "$SERVER" > /dev/null
  check 'the server is restarted: the site is there again by itself' until_true 1200 says '"status":"ok"' the_site /api/health/ready
  nap 5
  end_writing reboot
  check "every message is here once (it was away for $(of reboot longestPauseSeconds) seconds)" same_messages reboot own
  check 'everything runs again' is "$(on systemctl is-active bedo-live-db bedo-live.socket bedo-live@1 bedo-live@2 bedo-live-link@1 bedo-live-link@2 bedo-live-keep.timer bedo-live-update.timer | sort | uniq -c | tr -s ' ')" ' 8 active'

  # The installer again, now that the site works here, while people write: what is there stays.
  begin_writing again
  nap 4
  said=$(install_live 2>&1 || true)
  check 'the installer can run again, also now' says 'The site works here, and everything is up to date.' echo "$said"
  check 'its database goes on meanwhile' is "$(grep -c 'has to start again' <<< "$said")" 0
  end_writing again
  check "nobody noticed: $(of again taken) messages, and nobody waited or was refused" is "$(of again waits) $(of again others)" '0 '
  # A setting that the database takes only when it starts.
  on sed -i 's/^max_connections = 100$/max_connections = 101/' /root/bedo-live/deploy/server/live/postgresql.conf
  for answer in no yes; do
    open_installer "setting_$answer"
    until_true 3000 says 'The site stands still for a few seconds then.' shown "setting_$answer" || bad "it asks before the site stands still ($answer)"
    types "setting_$answer" "$answer\n"
    check "its database has to start again for something new: it asks, and the answer is $answer" ended "setting_$answer" 0
    check 'and that is what happens' is "$(own -c 'show max_connections')" "$([ "$answer" = yes ] && echo 101 || echo 100)"
  done
  own -c "insert into app_meta.schema_migrations (version, name, checksum) values ('20990101000000', 'later', 'x')"
  check 'a line that is older than what works here: says so, and changes nothing' says 'this source is older than what works here: it does not know the update 20990101000000 of the database.' install_live
  own -c "delete from app_meta.schema_migrations where version = '20990101000000'"
  check 'after a no it asked again the next time' says 'Left for the next time that this installer runs.' shown setting_no

  # The site is down here: nothing runs, and a part of its program is empty.
  begin_writing repaired
  nap 4
  script << 'END'
systemctl stop bedo-live-keep.timer bedo-live-update.timer bedo-live-link@1 bedo-live-link@2
systemctl stop bedo-live@1 bedo-live@2 bedo-live-db
truncate -s 0 /opt/bedo-live/current/dist/server/main.js
END
  check 'the site is down' is "$(the_site /api/health/ready -o /dev/null -w '%{http_code}')" 503
  check 'the status shows the line that puts it right' says 'curl -fsSL https://github.example.test/owner/project/tar.gz/main | tar xz -C /root/bedo-live --strip-components=1 && bash /root/bedo-live/deploy/server/live/install.sh' on bedo-live status
  said=$(install_live 2>&1 || true)
  check 'the installer goes on all the same' says 'does not answer at this moment. That can come from this server, so everything here is put right now.' echo "$said"
  check 'and puts everything right' says 'The site works here, and everything is up to date.' echo "$said"
  nap 4
  end_writing repaired
  check "every message is here once (it was away for $(of repaired longestPauseSeconds) seconds)" same_messages repaired own

  # One of the site's keys gets another value, while people write.
  begin_writing newkey
  other='another-secret-of-the-same-kind-0123456789'
  give_key too_short OTP_HMAC_SECRET too-short
  check 'a key that nobody can work with: says so' says 'OTP_HMAC_SECRET' shown too_short
  give_key wrong SUPABASE_SERVICE_ROLE_KEY not-the-right-one
  check 'a key that is not accepted: nothing is changed' says 'they do not work like this, so nothing was changed.' shown wrong
  check 'a key that has to stay' says 'ACCESS_TOKEN_SECRET has to stay as it is' give_key fixed ACCESS_TOKEN_SECRET "$other"
  check 'the keys are as they were' is "$(on grep -cE 'too-short|not-the-right-one|another-secret' /etc/bedo-live/keys.json)" 0
  give_key right OTP_HMAC_SECRET "$other"
  check 'another value for one of the keys' ended right 0
  check 'it is there, and was not shown' is "$(on grep -c "\"OTP_HMAC_SECRET\":\"$other\"" /etc/bedo-live/keys.json) $(shown right | grep -c "$other")" '1 0'
  check 'only the program can read it' is "$(on stat -c '%U %a' /etc/bedo-live/keys.json) $(on sh -c 'ls /etc/bedo-live | grep -c "keys\.[nb]"')" 'bedo-live 400 0'
  check 'signing in works with it' is "$(sign_in +201000000003)" 200
  check 'the website has no other keys for this server now' says 'the site works on this server, with the keys that are here' on bedo-live keys
  end_writing newkey
  check "nobody noticed: $(of newkey taken) messages, and nobody waited or was refused" is "$(of newkey waits) $(of newkey others)" '0 '

  # The way back, while people write, and somebody closes the window in the middle.
  begin_writing back
  nap 4
  ask_and_answer back yes bedo-live back
  until_true 600 says '2/5 Bringing' shown back
  on pkill -KILL -f 'window.py /root/back'
  check 'the window is closed on the way back: it goes on' until_true 1200 stands open closed
  until_true 600 nothing_moves
  nap 5
  end_writing back
  check "the site works with the old database again (it stood still for $(of back longestPauseSeconds) seconds)" is "$(where)" old
  check 'people were told to wait, and nothing else' is "$(of back others)" ''
  check 'every message is there once' same_messages back old
  check 'also those that were written on the server' same_messages reboot old

  # Taking it away. Once somebody had opened the old database by hand, and what was only here is in a file.
  on touch /var/lib/bedo-live/kept/diverged
  check 'it is not taken away while something may be only here' says "something may be only in this server's database" on bedo-live remove
  on rm -f /run/bedo-live-keeper/report.json # as after a restart: the next look brings this one up to date at once
  on systemctl start bedo-live-keep.service
  check 'the next look writes it into a file' is "$(on ls /var/lib/bedo-live/kept | sed -E 's/[0-9]+-[0-9]+/time/')" kept-time.dump
  first=$(copies)
  ask_and_answer remove yes bedo-live remove
  check 'it can be taken away now' ended remove 0
  check 'nothing of it is left' is "$(live_left)" ''
  check 'only that file, beside the copies' is "$(on sh -c 'cd /var/lib/bedo-db/kept && stat -c "%U %a" . && ls | sed -E "s/[0-9]+-[0-9]+/time/"' | tr '\n' ' ')" 'bedo-db 700 kept-time.dump '
  check 'and it says so' says 'What was only on this server when the site went on with the old database is kept in /var/lib/bedo-db/kept.' shown remove
  check 'the site goes on' says '"status":"ok"' the_site /api/health/ready
  check 'the copies are as they were' is "$(copies)" "$first"
  check 'and go on, of the old database again' says 'COMPLETE: the new copy is the same as the old database, value for value.' on bedo-copy now
}

part_live_updates() {
  local before programs
  ready_server 9
  # What systemd starts has no proxy of its own; the real server needs none.
  on sh -c 'mkdir -p /etc/systemd/system/bedo-live-update.service.d; printf "[Service]\nEnvironment=\"https_proxy=%s\" no_proxy=.example.test\n" "$1" > /etc/systemd/system/bedo-live-update.service.d/proxy.conf; systemctl daemon-reload' sh "${BEDO_TEST_PROXY:-}"
  before=$(on readlink /opt/bedo-live/current)
  publish 1 ':'
  check 'the same source in a new commit: it is known, and nothing changes' until_true 1800 runs_version 1
  check 'the program is still the same' is "$(on readlink /opt/bedo-live/current)" "$before"
  ask_and_answer move yes bedo-live move
  check 'the site moves to this server' ended move 0

  begin_writing good
  publish 2 'sed -i "s/The site works on this server\./The site works on this server, says the new version./" apps/api/src/server/status.ts
    echo "create table app.of_an_update (id integer primary key, note text); insert into app.of_an_update values (1, \$\$نص\$\$);" > supabase/migrations/20990101000000_of_an_update.sql' stays
  check 'a newer version comes by itself' until_true 6000 runs_version 2
  nap 5
  end_writing good
  check 'its program runs' says 'says the new version.' on bedo-live status
  check 'the status says that it is the newest one' says 'Its program is the newest one (0000000, looked' on bedo-live status
  check 'its update of the database was run here' is "$(own -c 'select note from app.of_an_update')" 'نص'
  # After a long look the two databases rest longer, and this computer is busy.
  check 'and reaches the old one' until_true 6000 is_in_old
  check "nobody noticed: $(of good taken) messages, and nobody waited or was refused" is "$(of good waits) $(of good others)" '0 '
  check 'every message is here once' same_messages good own
  check 'the website knows which version runs here' says "\"running\":\"$(commit 2)\",\"main\":\"$(commit 2)\"" the_site /api/health/server
  check 'the two databases are equal' equal

  begin_writing broken
  publish 3 'echo "const broken: number = \"text\";" >> apps/api/src/app.ts'
  check 'one that cannot be made is left out' until_true 6000 failed_version 3
  check 'the status says why' says 'NOT WELL: There is a newer program (0000000), but it does not work here: the program could not be made' on bedo-live status
  publish 4 'sed -i "s/^export async function createApp(.*{\$/&\n  if (process.uptime() > 0) throw new Error(\"this one does not start\");/" apps/api/src/app.ts && grep -q "this one does not start" apps/api/src/app.ts'
  check 'one that does not start is left out' until_true 6000 failed_version 4
  check 'the status says why' says 'but it does not work here: this one does not start' on bedo-live status
  publish 5 'echo "create table app.half (id integer); create tabel app.nothing ();" > supabase/migrations/20990102000000_broken.sql'
  check 'one whose update of the database does not work is left out' until_true 6000 failed_version 5
  check 'the status says why' says 'but it does not work here: an update of the database does not work: error: syntax error at or near' on bedo-live status
  check 'and nothing of that update is there' is "$(own -c "select to_regclass('app.half') is null, count(*) from app_meta.schema_migrations where version = '20990102000000'")" 't|0'
  before=$(tries)
  nap 65
  check 'and is not tried again and again' is "$(tries)" "$before"
  on touch -d '61 minutes ago' /opt/bedo-live/left-out
  check 'but once an hour' until_true 1500 tried_since "$before"
  check 'and is left out again' until_true 3000 failed_version 5
  before=$(on readlink /opt/bedo-live/current)
  publish 6 'sed -i "s/^async function main(): Promise<void> {\$/&\n  if (process.uptime() > 0) throw new Error(\"nothing is kept equal\");/" apps/api/src/server/keeper-main.ts && grep -q "nothing is kept equal" apps/api/src/server/keeper-main.ts'
  check 'one that does not keep the two databases equal is left out' until_true 6000 failed_version 6
  check 'the status says why' says 'but it does not work here: the program that keeps the two databases equal does not run' on bedo-live status
  check 'and the one before it is in its place again' is "$(on readlink /opt/bedo-live/current)" "$before"
  end_writing broken
  check "the one before them goes on: $(of broken taken) messages, and nobody waited or was refused" is "$(of broken waits) $(of broken others)" '0 '
  check 'the two databases are equal' equal

  begin_writing cut
  programs=$(on systemctl show -p MainPID --value bedo-live@1 bedo-live@2)
  publish 7 'sed -i "s/says the new version\./and all is well./" apps/api/src/server/status.ts' stays
  on timeout 600 sh -c 'until [ -e /opt/bedo-live/changing ]; do sleep 0.02; done; systemctl kill -s KILL bedo-live-update.service'
  check 'a good one is cut off while it takes over' is "$(on sh -c 'ls /opt/bedo-live/changing') $(on grep -o '"running":"[0-9]*"' /opt/bedo-live/updates.json)" "/opt/bedo-live/changing \"running\":\"$(commit 2)\""
  check 'a minute later it is gone on with' until_true 3000 runs_version 7
  check 'both programs have started again with it' is "$(comm -12 <(sort <<< "$programs") <(on systemctl show -p MainPID --value bedo-live@1 bedo-live@2 | sort) | grep -c '[0-9]')" 0
  end_writing cut
  check "nobody noticed: $(of cut taken) messages, and nobody waited or was refused" is "$(of cut waits) $(of cut others)" '0 '
  check 'the next good one works' says 'and all is well.' on bedo-live status
  publish 8 'sed -i "s/and all is well\./and all is very well./" apps/api/src/server/status.ts' stays
  check 'by hand, at once' says 'works here now.' on env "https_proxy=${BEDO_TEST_PROXY:-}" no_proxy=.example.test bedo-live update
  check 'and it runs' says 'and all is very well.' on bedo-live status
  check 'nothing is wrong any more' is "$(on bedo-live status | grep -c 'NOT WELL')" 0
  check 'only two versions of the program stay' is "$(on sh -c 'ls /opt/bedo-live/releases | wc -l')" 2
  check 'by hand, when there is nothing new' says 'works here already.' on bedo-live update
  ask_and_answer back yes bedo-live back
  check 'the site goes back, with the update' ended back 0
  check 'and has everything' is "$(where) $(old -c 'select note from app.of_an_update')" 'old نص'
}

part_live_cuts() {
  local kinds=(power program database cloudflare own network) number kind way after name
  ready_server 10
  # A move that is cut off is given up after this many seconds. In the tests nobody wants to wait for three minutes.
  on sh -c 'echo BEDO_MOVE_SECONDS=45 >> /etc/bedo-live/keeper.env'
  for ((number = 1; number <= ${BEDO_TEST_CUTS:-6}; number += 1)); do
    kind=${kinds[(number - 1) % ${#kinds[@]}]} name=cut$number way=move
    [ "$(where)" != own ] || way=back
    begin_writing "$name"
    nap 4
    on systemctl start --no-block "bedo-live-keeper@$way.service"
    after=$((RANDOM % 100))
    nap "$((after / 10)).$((after % 10))"
    cut_off "$kind" "$way"
    nap 3
    check "cut $number ($kind, $way, after $((after / 10)).$((after % 10)) s): the site is there again, with one of the two" until_true 1800 is_well
    nap 5
    end_writing "$name"
    check "    all $(of "$name" taken) messages are there once, in $(where) (nobody could write for $(of "$name" longestPauseSeconds) seconds)" same_messages "$name" "$(where)"
  done
  if [ "$(where)" = old ]; then
    ask_and_answer last yes bedo-live move
    check 'after all of that it moves as always' ended last 0
  fi
  for ((number = 1; number <= ${BEDO_TEST_CUTS:-6}; number += 1)); do same_messages "cut$number" own || bad "something of cut $number is not here any more"; done
  check 'and everything is in both databases' equal
}

part_live_eight() {
  MASK=077
  ready_server 8
  check 'the website finds the server' stands open closed
  begin_writing move
  nap 4
  ask_and_answer move yes bedo-live move
  check 'the site moves to this server' ended move 0
  nap 4
  on systemctl restart bedo-live@1.service && on systemctl restart bedo-live@2.service
  nap 4
  end_writing move
  check 'people were told to wait, and nothing else' is "$(of move others)" ''
  check "all $(of move taken) messages are here, each once" same_messages move own
  check 'the old database has everything' equal
  # Not `docker restart`: a container of release 8 that ends in good order finds its disk read-only when it starts again.
  cut_off power
  check 'after the power was gone the site is there by itself' until_true 1200 says '"status":"ok"' the_site /api/health/ready
  ask_and_answer back yes bedo-live back
  check 'the site goes back' ended back 0
  check 'with everything' same_messages move old
  ask_and_answer remove yes bedo-live remove
  check 'it can be taken away' ended remove 0
  check 'nothing of it is left' is "$(live_left)" ''
}

# --- what only one of them needs ---------------------------------------------------------------------------------------

real_cloudflared() { # the real program, as the installer fetches it. It only reads settings here, and never connects
  script "$@" << END
set -e
if [ ! -e /root/real/cloudflared ]; then
  export https_proxy=${BEDO_TEST_PROXY:-}
  sum=\$(sed -n 's/^CLOUDFLARED_SHA256=//p' /root/bedo-live/deploy/server/api/program.sh.right)
  PROGRAM=/root/real WORKSHOP=/root/real/new
  mkdir -p "\$WORKSHOP"
  stop() { echo "\$*"; exit 1; }
  . /root/bedo-live/deploy/server/api/program.sh
  CLOUDFLARED_SHA256=\$sum
  bring_cloudflared > /dev/null
fi
exec /root/real/cloudflared "\$@"
END
}
give_key() { # give_key <window> <NAME> <value>: somebody types it when the command asks for it
  window "$1" bedo-live key "$2"
  until_true 300 says "$2: " shown "$1" || { shown "$1"; return 1; }
  types "$1" "$3\n"
  until_true 1200 on test -e "/root/$1/exit"
  shown "$1"
}
dashboard_counts() { # dashboard_counts <photos and files>
  local page
  page=$(admin show)
  says '"siteIsHere":true' echo "$page" && says "\"files\":$1," grep -oE '"live":\{[^}]*\}' <<< "$page"
}
sign_in() { # sign_in <phone>: with a code by WhatsApp; the answer's number
  local code
  the_site /api/v1/auth/otp/request -d "{\"phone\":\"$1\"}" > /dev/null
  until_true 100 grep -qF "$1" "$SITE/whatsapp.log"
  code=$(grep -F "$1" "$SITE/whatsapp.log" | tail -n 1 | grep -oE '[0-9]{6}$')
  the_site /api/v1/auth/otp/verify -o /dev/null -w '%{http_code}' -d "{\"phone\":\"$1\",\"code\":\"$code\"}"
}
commit() { printf '%07d%033d' 0 "$1"; } # commit <number>
tries() { on journalctl -u bedo-live-update --no-pager -o cat | grep -c '^Trying it, beside' || true; }
tried_since() { [ "$(tries)" -gt "$1" ]; } # tried_since <how often it was before>
publish() { # publish <number> <commands> [stays]: a new version on the branch main. The commands change the source; the later ones have it only when it stays
  local folder=$WORK/$PART.source
  if [ ! -d "$folder/main" ]; then
    mkdir -p "$folder/main"
    the_source | tar -x -C "$folder/main"
  fi
  mkdir "$folder/$1"
  cp -a "$folder/main" "$folder/$1/project"
  (cd "$folder/$1/project" && bash -euo pipefail -c "$2")
  tar -czf "$SITE/source/$(commit "$1").tar.gz" -C "$folder/$1" project
  if [ -n "${3:-}" ]; then
    rm -rf "$folder/main"
    cp -a "$folder/$1/project" "$folder/main"
  fi
  commit "$1" > "$SITE/source/main.new"
  mv "$SITE/source/main.new" "$SITE/source/main"
}
runs_version() { says "\"running\":\"$(commit "$1")\"" on cat /opt/bedo-live/updates.json; }
failed_version() { says "\"failed\":\"$(commit "$1")\"" on cat /opt/bedo-live/updates.json; }
is_in_old() { is "$(old -c 'select note from app.of_an_update')" 'نص'; }
cut_off() { # cut_off <what> <move or back>
  case $1 in
    power) docker kill "$SERVER" > /dev/null; nap 2; docker start "$SERVER" > /dev/null ;;
    program) on systemctl kill -s KILL "bedo-live-keeper@$2.service" 2> /dev/null || true ;;
    database) docker pause "$OLD" > /dev/null; nap 20; docker unpause "$OLD" > /dev/null ;;
    cloudflare) touch "$SITE/no-tunnels"; nap 20; rm "$SITE/no-tunnels" ;;
    own) on systemctl kill -s KILL bedo-live-db.service ;;
    network) docker network disconnect bridge "$SERVER"; nap 20; docker network connect bridge "$SERVER" ;;
  esac
}
is_well() { # nobody is on the way any more, the site answers, and it works with exactly one of the two databases
  nothing_moves && says '"status":"ok"' the_site /api/health/ready && [ -n "$(where)" ]
}
nothing_moves() { # a move that is at work is "activating" and not "active"
  on sh -c '! systemctl show -p ActiveState bedo-live-keeper@move.service bedo-live-keeper@back.service | grep -qvE "^(ActiveState=(inactive|failed))?$"'
}
