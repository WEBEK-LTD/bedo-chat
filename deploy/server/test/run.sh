#!/bin/bash
# Tests of the installer and of the copies, on clean servers in containers. Needs Docker, internet and `pnpm build`.
#
#   bash deploy/server/test/run.sh                 every part (the copies' parts at the same time, then the others)
#   bash deploy/server/test/run.sh copies cuts     only these parts
#
# Every part has a new AlmaLinux with systemd and an old database of its own, made from the project's migrations and
# reached over TLS with a certificate, as the real one. site.mjs plays the site: the dashboard's side of the copies, and
# the photos and files. The parts of the live site (live.sh) have the real API, and everybody around it played. Behind a
# proxy: BEDO_TEST_PROXY=http://host:port as the containers see it, and BEDO_TEST_CA=<file> when the proxy has a
# certificate authority of its own.
set -euo pipefail
cd "$(dirname "$0")"
HERE=$PWD
ROOT=$(cd ../../.. && pwd)
RUN=${BEDO_TEST_RUN:-bedo-test-$$}
WORK=${BEDO_TEST_WORK:-$(mktemp -d)}
export BEDO_TEST_RUN=$RUN BEDO_TEST_WORK=$WORK

# --- helpers -----------------------------------------------------------------------------------------------------------

ok() { printf 'ok    %-9s %3d s  %s\n' "$PART" "$SECONDS" "$*"; }
bad() { printf 'NOT ok %-8s %3d s  %s\n' "$PART" "$SECONDS" "$*"; touch "$WORK/failed"; }
check() { # check <what must be true> <command...>
  local what=$1
  shift
  if "$@" > "$WORK/$PART.last" 2>&1; then ok "$what"; else bad "$what"; sed 's/^/         | /' "$WORK/$PART.last" | tail -n 15; fi
}
says() { # says <text> <command...>: the command's answer contains the text
  local text=$1 answer
  shift
  answer=$("$@" 2>&1 || true)
  [[ $answer == *"$text"* ]] || { printf 'wanted: %s\ngot: %s\n' "$text" "$answer"; return 1; }
}
is() { [ "$1" = "$2" ] || { printf 'wanted: %s\ngot: %s\n' "$2" "$1"; return 1; }; }
nap() { read -r -t "$1" <> <(:) || true; }

on() { docker exec "$SERVER" "$@"; }
until_true() { # until_true <tenths of a second> <command...>. When it never is, the command says what it finds instead
  local tenths=$1
  shift
  for _ in $(seq 1 "$tenths"); do "$@" > /dev/null 2>&1 && return; nap 0.1; done
  "$@"
}
script() { docker exec -i "$SERVER" bash -s -- "$@"; }
old() { docker exec -i "$OLD" psql -U postgres -X -qAt -v ON_ERROR_STOP=1 -d "$OLD_DATABASE" "$@"; }
new() { on runuser -u bedo-db -- env LD_LIBRARY_PATH=/opt/bedo-db/pgsql/lib /opt/bedo-db/pgsql/bin/psql -X -qAt -h /run/bedo-db -U postgres "$@"; }

address_of() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"; }
old_server() { # old_server <name>: PostgreSQL 17 with a certificate, the project's migrations and about as many rows as the live one
  docker run -d --name "$1" -e POSTGRES_PASSWORD=postgres -p 127.0.0.1::5432 postgres:17 -c max_connections=200 -c log_connections=on > /dev/null
  for _ in $(seq 1 200); do docker exec "$1" pg_isready -q -h 127.0.0.1 -U postgres && break; nap 0.2; done
  docker cp -q "$WORK/old.crt" "$1:/var/lib/postgresql/old.crt"
  docker cp -q "$WORK/old.key" "$1:/var/lib/postgresql/old.key"
  docker exec "$1" bash -c "chown postgres:postgres /var/lib/postgresql/old.*; chmod 600 /var/lib/postgresql/old.key
    psql -U postgres -qAt -c \"alter system set ssl_cert_file = '/var/lib/postgresql/old.crt'\" -c \"alter system set ssl_key_file = '/var/lib/postgresql/old.key'\" -c 'alter system set ssl = on' -c 'select pg_reload_conf()' -c 'create database old'" > /dev/null
  DATABASE_URL="postgresql://postgres:postgres@$(docker port "$1" 5432 | head -n 1)/old" node "$ROOT/packages/db/dist/cli.js" migrate > "$WORK/$1.migrate.log"
  docker exec -i "$1" psql -U postgres -X -q -d old < "$HERE/old-database.sql"
}
server() { # server <release>: a clean server for this part. NAMES: whom it knows, beside the old database and the site
  local image=almalinux/$1-init
  SERVER=$RUN-$PART
  docker run -d --name "$SERVER" --hostname host.example.test --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw \
    --tmpfs /run --tmpfs /tmp:exec --add-host "old.example.test:$OLD_IS_AT" --add-host "$SITE_HOST:${SITE_LEADS_TO:-$SITE_IS_AT}" "${NAMES[@]/#/--add-host=}" \
    "$image" /sbin/init > /dev/null
  for _ in $(seq 1 100); do [[ $(on systemctl is-system-running 2> /dev/null) =~ running|degraded ]] && break; nap 0.2; done
  docker cp -q "$WORK/ca.crt" "$SERVER:/etc/pki/ca-trust/source/anchors/test.crt"
  [ -z "${BEDO_TEST_CA:-}" ] || docker cp -q "$BEDO_TEST_CA" "$SERVER:/etc/pki/ca-trust/source/anchors/proxy.crt"
  on update-ca-trust
  if [ -n "${BEDO_TEST_PROXY:-}" ]; then
    script << END
echo 'proxy=$BEDO_TEST_PROXY' >> /etc/dnf/dnf.conf
sed -i -e 's/^mirrorlist=/#mirrorlist=/' -e 's/^# *baseurl=/baseurl=/' /etc/yum.repos.d/*.repo
END
  fi
  on mkdir -p /root/bedo-server
  tar -C "$HERE/.." -c --exclude=./test . | docker exec -i "$SERVER" tar -C /root/bedo-server -x --no-same-owner
  docker cp -q "$WORK/ca.crt" "$SERVER:/root/test-ca.crt"
}
test_values() { # the test's old database and its site, in place of the real ones
  printf '%s\n' -e "https_proxy=${BEDO_TEST_PROXY:-}" -e no_proxy=.example.test -e BEDO_OLD_HOST=old.example.test -e "BEDO_OLD_DATABASE=$OLD_DATABASE" -e "BEDO_OLD_USER=$OLD_USER" \
    -e BEDO_OLD_CA=/root/test-ca.crt -e "BEDO_SITE_HOST=$SITE_HOST" -e "BEDO_SITE_ADDRESS=$SITE_IS_AT"
}
# shellcheck disable=SC2120 # most parts need no options
install_it() { # install_it [docker options]: what the owner does; with CODE it connects the server too
  local values
  mapfile -t values < <(test_values)
  docker exec "${values[@]}" "$@" -e "BEDO_CODE=${CODE:-}" "$SERVER" bash -c "umask ${MASK:-022}; exec bash /root/bedo-server/install.sh"
}
let_in() { # the owner's file, with the lines of this server: the read-only user in the old database
  local lines name=$OLD_USER
  lines=$(on bedo-copy key)
  awk -v lines="$lines" '/^KEY 1/ { print lines } !/^(KEY|CHECK) /' "$ROOT/docs/owner-sql/new-server-read-only-user.sql" |
    sed -e "s/'bedo_copy'/'$name'/g" -e "s/\([^']\)bedo_copy\b\([^.]\)/\1\"$name\"\2/g" | old > /dev/null
}
copies() { new -d postgres -c "select string_agg(datname, ' ' order by datname) from pg_database where datname ~ '^bedo_[0-9]{8}_'"; }
listening() { # the ports that something on the server listens on, and who can reach them
  on sh -c 'cat /proc/net/tcp /proc/net/tcp6 2> /dev/null || true' | node -e '
    const lines = require("fs").readFileSync(0, "utf8").split("\n").map((line) => line.trim().split(/\s+/)).filter(([, , , state]) => state === "0A");
    const ports = lines.map(([, local]) => local.split(":")).map(([address, port]) => `${parseInt(port, 16)} ${/^(0100007F|0{24}01000000)$/.test(address) ? "this server" : "everybody"}`);
    console.log([...new Set(ports)].sort().join("\n"))'
}
at_rest() { until_true 600 on sh -c 'case $(systemctl show -p ActiveState --value bedo-copy) in inactive | failed) ;; *) exit 1 ;; esac'; }
unfinished() { new -d postgres -c "select count(*) from pg_database where datname ~ '^bedo_new_'"; }
same_as_text() { # same_as_text <names>: the newest of these databases still is what its text file says
  is "$(new -d "${1##* }" -f /opt/bedo-db/share/compare.sql -f /opt/bedo-db/share/counters.sql)" "$(on cat "/var/lib/bedo-db/copies/${1##* }.txt")"
}
remember_copies() { FIRST=$(copies) SUMS=$(on sh -c 'sha256sum /var/lib/bedo-db/copies/*'); }
nothing_changed() { # since remember_copies, and nothing unfinished is left
  is "$(copies)" "$FIRST" && is "$(on sh -c 'sha256sum /var/lib/bedo-db/copies/*')" "$SUMS" && is "$(unfinished)" 0 && is "$(on ls /var/lib/bedo-db/work)" '' && same_as_text "$FIRST"
}

connect_it() { # the owner makes a code in the dashboard and types it on the server
  echo 7K3M-9XQD-VT2P-B6WR > "$SITE/code"
  on bedo-copy connect 7K3M-9XQD-VT2P-B6WR
}
ask_now() { # it asks every minute by itself, and at once when it starts; the tests do that more often than systemd likes
  on systemctl reset-failed bedo-ask 2> /dev/null || true
  on systemctl restart bedo-ask
}
reports() { cat "$SITE/reports.log" 2> /dev/null; }
told() { [ "$(reports | grep -c "$1")" -ge "${2:-1}" ]; } # told <text> [how often]
remove_it() { script <<< "$(sed -n '/^```bash remove/,/^```/{//!p}' "$HERE/../README.md")"; }
nothing_left() {
  is "$(script <<< 'ls -d /opt/bedo-db /etc/bedo-db /var/lib/bedo-db /run/bedo-db /root/bedo-server /usr/local/bin/bedo-copy /etc/systemd/system/*bedo* 2> /dev/null; getent passwd bedo-db; systemctl list-units --all --no-legend "bedo*"' || true)" ''
}
last_report() { # last_report <names>: some of the values of the newest report
  reports | tail -n 1 | node -e 'const report = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(process.argv.slice(1).map((name) => report[name]).join(" "))' "$@"
}
store() { # what is in the store of photos and files: how many, how many are not what their name says, how many bytes
  script << 'END'
cd /var/lib/bedo-db/files
find . -type f | while read -r file; do [ "$(md5sum < "$file")" = "${file##*/}  -" ] && [ "${file%/*}" = "./$(basename "$file" | cut -c 1-2)" ] || echo wrong; done | wc -l | tr '\n' ' '
find . -type f -printf '%s\n' | awk '{ sum += $1 } END { print NR, sum + 0 }'
END
}

# --- the trial (D-73): ../api ------------------------------------------------------------------------------------------

TRIAL_AT=https://words-of-the-test.trycloudflare.com

the_source() { (cd "$ROOT" && git ls-files -z -c -o --exclude-standard | tar --null -T - -c); }
# shellcheck disable=SC2120 # the trial's place needs no name
bring_source() { # bring_source [folder]: the whole source, as the line of the README fetches it
  the_source | docker exec -i "$SERVER" sh -c 'rm -rf "$1" && mkdir "$1" && tar -C "$1" -x --no-same-owner' sh "${1:-/root/bedo-api}"
}
# shellcheck disable=SC2120 # some parts need no options
install_api() { # install_api [docker options]
  local values
  mapfile -t values < <(test_values)
  docker exec "${values[@]}" "$@" "$SERVER" bash -c "umask ${MASK:-022}; exec bash /root/bedo-api/deploy/server/api/install.sh"
}
with_photos_in_chats() { # photos that chats and profiles show, and an admin; in the old database, before the copy
  old << 'SQL'
insert into storage.objects (bucket_id, name, metadata)
select 'chat-media', name, storage.record(name) from (select format('photo/%s-0000-4000-8000-%s.jpg', lpad(n::text, 8, '0'), lpad(n::text, 12, '0')) as name from generate_series(1, 20) n) f;
insert into app.files (owner_id, kind, mime_type, size_bytes, object_path, status, ready_at)
select (select id from app.users order by phone limit 1), 'photo', 'image/jpeg', (metadata->>'size')::int, name, 'ready', now() from storage.objects where name like 'photo/%';
update app.users set photo_key = '2/4-photo.jpg' where phone = '+61400000001';
insert into app.admin_accounts (phone, name, role, password_hash)
values ('+61400000002', 'Admin', 'super_admin', extensions.crypt(encode(extensions.digest('the password of the admin', 'sha256'), 'base64'), extensions.gen_salt('bf', 12)));
insert into app.sessions (user_id, refresh_hash, platform, expires_at) select id, md5(id::text) || md5(phone), 'ios', now() + interval '90 days' from app.users;
insert into app.push_subscriptions (user_id, session_id, endpoint, p256dh, auth) select user_id, id, 'https://push.example.test/' || id, 'key', 'auth' from app.sessions;
SQL
}
play_the_tunnel() { # another program in place of cloudflared, which leads only this server to the trial
  on mkdir -p /opt/bedo-api/test
  docker cp -q "$HERE/tunnel.mjs" "$SERVER:/opt/bedo-api/test/tunnel.mjs"
  docker cp -q "$WORK/tunnel.crt" "$SERVER:/opt/bedo-api/test/tunnel.crt"
  docker cp -q "$WORK/tunnel.key" "$SERVER:/opt/bedo-api/test/tunnel.key"
  docker cp -q "$HERE/window.py" "$SERVER:/root/window.py"
  script << 'END'
chmod 755 /opt/bedo-api/test; chmod 644 /opt/bedo-api/test/*
printf '%s\n' '#!/bin/bash' 'exec /opt/bedo-api/newest/node /opt/bedo-api/test/tunnel.mjs "$@"' > /opt/bedo-api/cloudflared
sysctl -qw net.ipv4.ip_unprivileged_port_start=0
END
}
window() { # window <name> <command...>: the owner runs a command in a terminal of its own
  local name=$1
  shift
  docker exec -d -e TERM=xterm -e BEDO_TRIAL_PATIENCE=1 -e "BEDO_TRIAL_TIME=${LONGEST:-4h}" "$SERVER" \
    sh -c 'exec "$(command -v python3 || echo /usr/libexec/platform-python)" -I /root/window.py "$@"' window "/root/$name" "$@"
}
shown() { on sh -c "cat /root/$1/shown 2> /dev/null | tr -d '\r'"; }
# shellcheck disable=SC2059 # the keys are written as printf knows them
types() { printf "$2" | docker exec -i "$SERVER" sh -c "cat > /root/$1/typing && mv /root/$1/typing /root/$1/type"; } # types <window> <keys>
the_link() { shown "$1" | grep -oE "$TRIAL_AT/trial/open/[0-9a-f]{32}"; }
visit() { # visit <path> [options of curl]: with the link, as a phone does
  local path=$1
  shift
  on curl -q -sS -b /root/cookies -c /root/cookies -H 'content-type: application/json' -H 'x-bedo-csrf: 1' -H "origin: $TRIAL_AT" "$@" "$TRIAL_AT$path"
}
ask_for_code() { visit /api/v1/auth/otp/request -d "{\"phone\":\"$1\"}"; }
no_trial_left() {
  is "$(script <<< 'ls -d /var/lib/bedo-trial /run/bedo-trial /run/systemd/system/bedo-trial* /var/cache/bedo-api-build /var/cache/private/bedo-api-build /opt/bedo-api/.new 2> /dev/null; systemctl list-units --all --no-legend "bedo-trial*" "bedo-api*"; pgrep -u bedo-trial; grep trial /etc/bedo-db/pg_hba.conf' || true)" '' &&
    is "$(new -d postgres -c "select count(*) from pg_database where datname like 'bedo_trial%'" -c "select count(*) from pg_roles where rolname like 'bedo_trial' or rolname = 'bedo-trial'" | tr '\n' ' ')" '0 0 '
}
over() { # over <window>: the trial in it has ended, and nothing of it is left
  until_true 600 on test -e "/root/$1/exit" && no_trial_left
}
no_api_left() {
  no_trial_left && is "$(script <<< 'ls -d /opt/bedo-api /usr/local/bin/bedo-api /root/bedo-api 2> /dev/null; getent passwd bedo-trial' || true)" ''
}
remove_api() { script <<< "$(sed -n '/^```bash remove-api/,/^```/{//!p}' "$HERE/../README.md")"; }

# --- the parts ---------------------------------------------------------------------------------------------------------

part_copies() { # install, copy while people write, install again, restart, clean up, remove
  local first key names writer dump token files
  server 9
  check 'the installer finishes' install_it
  check 'the new database runs' on systemctl is-active bedo-db
  check 'it has no network port' is "$(listening)" ''
  check 'another user of the server cannot reach it' says 'Permission denied' \
    on runuser -u nobody -- env LD_LIBRARY_PATH=/opt/bedo-db/pgsql/lib /opt/bedo-db/pgsql/bin/psql -h /run/bedo-db -U postgres -c 'select 1'
  check 'nobody but root and bedo-db can read the key and the copies' is "$(on stat -c '%a %U' /etc/bedo-db/old-database.pass /etc/bedo-db /var/lib/bedo-db | tr '\n' ' ')" '600 bedo-db 750 root 700 bedo-db '
  check 'no copy is planned before the first one worked' says disabled on systemctl is-enabled bedo-copy.timer
  let_in
  check 'the first copy is complete' says 'COMPLETE' on bedo-copy now
  check 'from now on one is taken every night' on systemctl is-active bedo-copy.timer
  check 'without the dashboard photos and files are left out, and it says so' on grep -q 'left out, because this server is not connected' /var/lib/bedo-db/copy.log
  check 'and nothing asks the site' says 'inactive' on systemctl is-active bedo-ask
  first=$(copies)
  check 'the copy has the messages' is "$(new -d "$first" -c 'select count(*) from app.messages')" "$(old -c 'select count(*) from app.messages')"
  check 'the search finds an Arabic word in it' is "$(new -d "$first" -c "select count(*) from app.messages where search_vector @@ to_tsquery('simple', 'رسالة')")" "$(old -c 'select count(*) from app.messages')"
  check 'the user of the copies may not write in the old database' says 'refused every time' script << END
. /etc/bedo-db/copy.conf
for order in 'delete from app.messages' 'set transaction read write; delete from app.messages' 'set default_transaction_read_only = off; begin read write; delete from app.messages' 'begin read write; drop table app.messages'; do
  LD_LIBRARY_PATH=/opt/bedo-db/pgsql/lib /opt/bedo-db/pgsql/bin/psql "host=\$OLD_HOST dbname=\$OLD_DATABASE user=\$OLD_USER passfile=/etc/bedo-db/old-database.pass sslmode=verify-full sslrootcert=/etc/bedo-db/old-database.crt" -X -qAtc "\$order" 2>&1 | grep -qE 'read-only transaction|permission denied|must be owner' || { echo "it could: \$order"; exit; }
done
echo 'refused every time'
END

  # The dashboard: connecting, "Copy now", and the photos and files.
  check 'a wrong code: not connected' says 'the site does not accept this code' on bedo-copy connect AAAA-BBBB-CCCC-DDDD
  check 'no code: says where it is' says 'with the code from the Admin Dashboard' on bedo-copy connect
  check 'and still nothing asks the site' says 'inactive' on systemctl is-active bedo-ask
  check 'the right code: connected' says 'CONNECTED' connect_it
  check 'under the name of the server' is "$(cat "$SITE/name")" host.example.test
  check 'nobody but root and bedo-db can read the token' is "$(on stat -c '%a %U %G' /etc/bedo-db/site.token)" '640 root bedo-db'
  check 'the dashboard hears of the copy that was here already' until_true 100 told complete
  check 'with its numbers, and that it has no photos and files' is "$(last_report state attempt users chats files)" "complete ${first#bedo_} $(old -c 'select count(*) from app.users') 34 "
  check 'the status says that the site answered' until_true 50 says 'answered at' on bedo-copy status
  touch "$SITE/wanted"
  ask_now
  check 'the button in the dashboard: a copy is taken' until_true 900 told complete 2
  check 'the dashboard could follow it' is "$(reports | tail -n 5 | grep -o '"step":"[a-z]*"\|"complete"' | tr '\n' ' ')" '"step":"reading" "step":"writing" "step":"comparing" "step":"files" "complete" '
  files=$(old -c "select count(distinct metadata->>'eTag') || ' ' || (select sum(size) from (select distinct metadata->>'eTag', (metadata->>'size')::int as size from storage.objects) o) from storage.objects")
  check 'every photo and file is in it' is "$(last_report files fileBytes missingFiles messages)" "$(old -c "select count(*) || ' ' || sum((metadata->>'size')::int) from storage.objects") 0 $(old -c 'select count(*) from app.messages')"
  check 'each one with the right content, and kept once' is "$(store)" "0 $files"
  check 'with a list of their names and records' is "$(on sh -c 'cut -f 4 "$(ls /var/lib/bedo-db/copies/*.files | tail -n 1)" | md5sum')" "$(old -c 'select to_jsonb(o) from storage.objects o order by bucket_id collate "C", name collate "C"' | md5sum)"
  check 'the journal of the server is not filled' is "$(on journalctl -u bedo-ask --no-pager -o cat | grep -cvE 'Started|Stopped|Stopping|Starting|Deactivated|Consumed|asks the site')" 0

  # People write, edit and delete while three more copies are taken, and the site counts its checks.
  (while [ ! -e "$WORK/$PART.quiet" ]; do
    old -c "with c as (select id from app.conversations order by random() limit 1), n as (update app.conversations set last_seq = last_seq + 1 where id = (select id from c) returning id, last_seq)
      insert into app.messages (id, conversation_id, seq, sender_id, client_id, text) select overlay(lpad(to_hex((extract(epoch from clock_timestamp()) * 1000)::bigint), 12, '0') || md5(random()::text) placing '7' from 13 for 1)::char(32)::uuid, id, last_seq, (select id from app.users order by phone limit 1), gen_random_uuid(), 'أثناء النقل ' || last_seq from n" \
      -c "update app.users set bio = 'تعديل ' || random() where id = (select id from app.users order by random() limit 1)" -c "delete from app.site_checks where id = (select min(id) from app.site_checks)" \
      -c "insert into app.site_checks (kind, ok, database_ms) values ('heartbeat', true, 1)" > /dev/null 2>> "$WORK/$PART.writer" || echo refused >> "$WORK/$PART.writer"
  done) &
  writer=$!
  for number in 2 3 4; do check "copy $number, taken while people write, is complete" says 'COMPLETE' on bedo-copy now; done
  touch "$WORK/$PART.quiet"
  wait "$writer"
  check 'the writing was never disturbed' is "$(cat "$WORK/$PART.writer")" ''
  check 'people wrote while it was copied' test "$(old -c "select count(*) from app.messages where text like 'أثناء%'")" -gt 10
  check 'and the counters moved' test "$(old -c 'select last_value from app.site_checks_id_seq')" -gt 43224
  names=$(copies)
  check 'the two newest copies stay as databases' is "$(wc -w <<< "$names")" 2
  check 'every copy stays as a file' is "$(on sh -c 'ls /var/lib/bedo-db/copies/*.dump | wc -l')" 5
  check 'photos and files that are here are not fetched again' is "$(sort "$SITE/files.log" | uniq -d | wc -l)" 0
  check 'a kept database is what its text file says' same_as_text "$names"
  check 'no counter in it is behind its rows' is "$(new -d "${names#* }" -c 'select last_value >= (select max(id) from app.site_checks) from app.site_checks_id_seq')" t

  key=$(on bedo-copy key)
  token=$(on cat /etc/bedo-db/site.token)
  check 'the installer can run again' says 'The programs on this server are up to date' install_it
  check 'it kept the key' is "$(on bedo-copy key)" "$key"
  check 'it kept the connection with the dashboard' is "$(on cat /etc/bedo-db/site.token) $(on systemctl is-active bedo-ask)" "$token active"
  check 'it kept the copies' is "$(copies)" "$names"
  docker restart -t 20 "$SERVER" > /dev/null
  for _ in $(seq 1 100); do on systemctl is-active bedo-db > /dev/null 2>&1 && break; nap 0.2; done
  check 'after a restart of the server the database runs' on systemctl is-active bedo-db
  check 'the nightly copy is planned' on systemctl is-active bedo-copy.timer
  check 'and the site is asked' on systemctl is-active bedo-ask
  script << 'END'
mkdir -p /etc/systemd/system/bedo-copy.timer.d
printf '[Timer]\nOnCalendar=\nOnActiveSec=1s\nRandomizedDelaySec=0\nAccuracySec=1ms\n' > /etc/systemd/system/bedo-copy.timer.d/now.conf
systemctl daemon-reload
systemctl restart bedo-copy.timer
END
  for _ in $(seq 1 150); do [ "$(on grep -c complete /var/lib/bedo-db/history.tsv)" = 6 ] && break; nap 0.2; done
  at_rest # it writes that down before it is done
  check 'when its time comes, the copy is taken by itself' is "$(on tail -n 1 /var/lib/bedo-db/history.tsv | cut -f 2)" complete
  script <<< 'rm -r /etc/systemd/system/bedo-copy.timer.d; systemctl daemon-reload; systemctl restart bedo-copy.timer'

  script << 'END'
cd /var/lib/bedo-db/copies
newest=$(ls *.dump | tail -n 1)
for name in bedo_20260101_170000.dump bedo_20260101_170000.txt; do cp -p "$newest" "$name"; touch -d '100 days ago' "$name"; done
touch -d '100 days ago' somebody-elses-file
printf '%s\t%s\t{}\t{}\n' 3 00000000000000000000000000000001 > bedo_20260101_170000.files
touch -d '100 days ago' bedo_20260101_170000.files
printf '%s\t%s\t{}\t{}\n' 3 00000000000000000000000000000002 > bedo_20261201_170000.files
mkdir -p ../files/00
for number in 1 2 3; do echo ab > ../files/00/0000000000000000000000000000000$number; done
chown -R bedo-db: ../files/00
END
  check 'the next copy is complete' says 'COMPLETE' on bedo-copy now
  check 'a photo that only a copy of the last 90 days had stays, others go' is "$(on ls /var/lib/bedo-db/files/00 | grep '^0000')" 00000000000000000000000000000002
  check 'files older than 90 days are gone, and only ours' is "$(on sh -c 'cd /var/lib/bedo-db/copies; ls *20260101* somebody-elses-file 2>/dev/null')" somebody-elses-file
  dump=$(on sh -c 'ls /var/lib/bedo-db/copies/*.dump | tail -n 1')
  check 'a kept file can be restored and is the same' script "$dump" << 'END'
export LD_LIBRARY_PATH=/opt/bedo-db/pgsql/lib PATH=/opt/bedo-db/pgsql/bin:$PATH PGHOST=/run/bedo-db PGUSER=postgres
set -e
createdb -T template0 -E UTF8 --locale=C.UTF-8 --locale-provider=icu --icu-locale=en-US by_hand
psql -qAtd by_hand -c 'create schema extensions' -c 'create extension citext schema extensions' -c 'create extension pg_trgm schema extensions' -c 'create extension pgcrypto schema extensions'
pg_restore --exit-on-error -d by_hand "$1"
[ "$(psql -X -qAt -d by_hand -f /opt/bedo-db/share/compare.sql -f /opt/bedo-db/share/counters.sql)" = "$(cat "${1%.dump}.txt")" ]
dropdb by_hand
END
  check 'status shows the copies' says '275 photos and files' on bedo-copy status

  # The site is away for a while: that never stops a copy, and the dashboard hears of it afterwards.
  touch "$SITE/away"
  check 'the site is away: the copy is complete all the same' says 'COMPLETE' on bedo-copy now
  check 'and says why it has no new photos' on grep -qx '    New ones come with the next copy: copies.site.example.test answered with 502' /var/lib/bedo-db/copy.log
  first=$(on tail -n 1 /var/lib/bedo-db/history.tsv | cut -f 3)
  check 'and has all the photos that were here' is "$(on tail -n 1 /var/lib/bedo-db/history.tsv | cut -f 12,14)" $'275\t0'
  ask_now
  check 'the status says why the site is not asked' until_true 100 says 'answered with 502' on bedo-copy status
  check 'the dashboard has not heard of it' is "$(reports | grep -c "${first#bedo_}")" 0
  check 'nothing can be connected meanwhile, and it says why' says 'NOT connected. copies.site.example.test answered with 502' on bedo-copy connect 7K3M-9XQD-VT2P-B6WR
  rm "$SITE/away"
  ask_now
  check 'when it is back, the dashboard hears of it' until_true 100 told "\"complete\",\"attempt\":\"${first#bedo_}\""
  check 'every copy was told once, as it ended' is "$(reports | grep -c '"complete"') $(reports | grep '"complete"' | sort | uniq -d | wc -l)" "$(on grep -c complete /var/lib/bedo-db/history.tsv) 0"
  rm "$SITE/token"
  ask_now
  check 'disconnected in the dashboard: the status says so' until_true 100 says 'does not know this server; connect it again' on bedo-copy status
  echo 7K3M-9XQD-VT2P-B6WR > "$SITE/code"
  CODE=7K3M-9XQD-VT2P-B6WR
  check 'the line of the dashboard brings the programs up to date and connects again' says $'as they were.\nCONNECTED.' install_it
  check 'the lines of the README remove everything' remove_it
  check 'nothing of it is left' nothing_left
  check 'the site never had to refuse what the server sent' is "$(cat "$SITE/problems.log" 2> /dev/null)" ''
}

part_cuts() { # copies that are cut off, refused or killed are never accepted, and the earlier one stays as it was
  local name lines
  server 9
  install_it > "$WORK/$PART.install" 2>&1 || bad 'the installer finishes'
  check 'without the user in the old database: refused' says 'does not let this server in' on bedo-copy now
  check 'the old database is not asked again at once' says 'refused this server a moment ago' on bedo-copy now
  check 'it was asked only once' is "$(docker logs "$RUN-old" 2>&1 | grep -c "password authentication failed for user \"bedo_copy.$PART\"")" 1
  let_in
  on rm -f /var/lib/bedo-db/refused

  # What the first version of bedo-copy wrote down: copies that failed had no name.
  # And a copy during which the clock of the server was set back by an hour.
  script <<< "cd /var/lib/bedo-db; { printf '2026-12-23T17:21:30Z\tfailed\t-\t0\t0\t0\t0\t0\t0\t91\tthe new \"database\" is\\\\not the same\n'
    printf '2026-12-23T17:31:30Z\tcomplete\tbedo_20261223_183000\t77\t5\t1\t1\t1\t100\t-3510\t-\n'; cat history.tsv; } > history.new; cat history.new > history.tsv; rm history.new"
  check 'connected with the dashboard' says 'CONNECTED' connect_it
  check 'the dashboard hears of the three copies that were not accepted before' until_true 100 told failed 3
  check 'and of the one that ended before it began, by the clock' is "$(reports | sed -n 2p | grep -o '"state":"complete"\|"seconds":[0-9-]*' | tr '\n' ' ')" '"state":"complete" "seconds":0 '
  check 'also of one without a name' is "$(reports | head -n 1)" '{"state":"failed","attempt":"20261223_171959","finishedAt":"2026-12-23T17:21:30Z","seconds":91,"reason":"the new \"database\" is\\not the same"}'

  # Photos and files that do not arrive as they should be are not kept, and the copy says how many are not here.
  old << 'SQL'
insert into storage.objects (bucket_id, name, metadata) select 'chat-media', name, storage.record(name)
from unnest(array['wrong/50000-a.jpg', 'cut/50001-b.jpg', 'refused/50002-c.jpg', 'gone/50003-d.jpg', 'busy/50004-e.jpg', 'odd/50005-صورة & "f".jpg']) name;
insert into storage.objects (bucket_id, name, metadata) values ('chat-media', 'odd/50006-in parts.jpg', storage.record('odd/50006-in parts.jpg') || '{"eTag": "\"0123456789abcdef0123456789abcdef-3\""}'),
  ('chat-media', 'odd/50007-unknown.jpg', '{}'), ('chat-media', 'odd/50008-nothing.jpg', null);
SQL
  check 'the first copy is complete, without the photos that did not arrive' says 'NOT here: 6 more photos and files' on bedo-copy now
  check 'none of them was kept with the wrong content' is "$(store)" "1 $(old -c "select count(distinct metadata->>'eTag') from storage.objects where name !~ '^(wrong|cut|refused|gone)/|-(unknown|nothing)'") $(old -c "select sum(size) from (select distinct metadata->>'eTag', (metadata->>'size')::int as size from storage.objects where name !~ '^(wrong|cut|refused|gone)/|-(unknown|nothing)') o")"
  check 'the dashboard hears how many' is "$(last_report state files missingFiles)" 'complete 278 6'
  check 'the copy says which ones were checked only by the size' on grep -qx '  Of these, 1 only by the size: files that were uploaded in parts have no MD5.' /var/lib/bedo-db/copy.log
  touch "$SITE/mended"
  check 'the next copy gets them' says 'NOT here: 3 more photos and files' on bedo-copy now
  check 'and the dashboard hears it' is "$(last_report state files missingFiles)" 'complete 281 3'

  # The server is shut down while photos and files are fetched. The database was compared before that, and stays.
  rm "$SITE/mended"
  old -c "insert into storage.objects (bucket_id, name, metadata) values ('chat-media', 'slow/60000-g.jpg', storage.record('slow/60000-g.jpg'))"
  on systemctl start --no-block bedo-copy
  check 'a photo takes long to arrive' until_true 900 grep -q '^slow/' "$SITE/files.log"
  on systemctl stop bedo-copy
  check 'stopped meanwhile: the copy of the database is complete' is "$(on tail -n 1 /var/lib/bedo-db/history.tsv | cut -f 2,12,14)" $'complete\t281\t4'
  check 'it is written down once' is "$(on cut -f 3 /var/lib/bedo-db/history.tsv | grep bedo_ | sort | uniq -d)" ''
  name=$(on tail -n 1 /var/lib/bedo-db/history.tsv | cut -f 3)
  check 'and here, as a database and as a file' is "$(copies | grep -o '[^ ]*$') $(on sh -c 'ls /var/lib/bedo-db/copies/*.dump | tail -n 1')" "$name /var/lib/bedo-db/copies/$name.dump"
  check 'the dashboard hears that it is complete, and what is missing' is "$(last_report state files missingFiles)" 'complete 281 4'
  check 'nothing unfinished is left' is "$(unfinished) $(on ls /var/lib/bedo-db/work | wc -l)" '0 0'
  touch "$SITE/mended"
  check 'the next copy gets the photo' says '282 photos and files' on bedo-copy now
  remember_copies

  # The server is shut down in the moment in which PostgreSQL makes the new database: a lock makes that moment long enough.
  (new -d postgres -c 'begin; lock table pg_database in share mode; select pg_sleep(60)' > /dev/null 2>&1) &
  nap 0.5
  on systemctl start --no-block bedo-copy
  check 'the new database is being made' until_true 200 says 1 new -d postgres -c "select count(*) from pg_stat_activity where query like 'create database%' and wait_event_type = 'Lock'"
  on systemctl stop --no-block bedo-copy
  nap 2
  new -d postgres -c "select pg_terminate_backend(pid) from pg_stat_activity where query like 'begin; lock%'" > /dev/null
  wait
  at_rest
  nap 1
  check 'stopped in that moment: nothing of it is left' nothing_changed

  # Told to stop again and again. systemd does that with everything that a copy still starts while it ends.
  lines=$(on sh -c 'wc -l < /var/lib/bedo-db/history.tsv')
  on systemctl start --no-block bedo-copy
  until_true 300 says 1 unfinished
  script <<< 'for _ in $(seq 1 60); do systemctl kill -s TERM bedo-copy 2> /dev/null; done'
  at_rest
  check 'told to stop again and again: nothing of it is left' nothing_changed
  check 'and it is written down' is "$(on sh -c 'wc -l < /var/lib/bedo-db/history.tsv') $(on tail -n 1 /var/lib/bedo-db/history.tsv | cut -f 2)" "$((lines + 1)) failed"

  # The names of this second and the next ones are in use: by copies that were stopped at once, or that are here as a file.
  lines=$(script << 'END'
cd /var/lib/bedo-db
for second in 0 1 2 3; do
  name=bedo_$(date -u -d "$second seconds" +%Y%m%d_%H%M%S)
  if [ $((second % 2)) = 1 ]; then echo 'an earlier copy' > "copies/$name.dump"; continue; fi
  printf '%s\tfailed\t%s\t0\t0\t0\t0\t0\t0\t0\tit was stopped before it began\t-\t-\t-\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$name" >> history.tsv
done
wc -l < history.tsv
END
)
  check 'the next copy is complete' says 'COMPLETE' on bedo-copy now
  check 'and has a name of its own, and a line' is "$(on sh -c 'wc -l < /var/lib/bedo-db/history.tsv')" "$((lines + 1))"
  check 'the earlier ones are as they were' is "$(on sh -c 'cd /var/lib/bedo-db/copies; for file in $(grep -lx "an earlier copy" *.dump); do rm "$file"; echo "$file"; done | wc -l')" 2
  remember_copies

  # The connection breaks in the middle of reading: a table that is locked for a moment makes the middle long enough.
  (old -c 'begin; lock table audit.security_events in access exclusive mode; select pg_sleep(4); commit' > /dev/null) &
  (for _ in $(seq 1 60); do
    [ "$(old -c "select count(pg_terminate_backend(pid)) from pg_stat_activity where application_name = 'bedo-copy' and wait_event_type = 'Lock' and datname = 'old_$PART'")" = 0 ] || break
    nap 0.1
  done) &
  nap 0.5
  check 'cut off while reading: not accepted' says 'NOT accepted: reading the old database was cut off' on bedo-copy now
  wait
  check 'the earlier copy is as it was' nothing_changed

  check 'the dashboard hears why' says 'failed reading the old database was cut off' last_report state reason

  # The installer is started while a copy is being taken.
  (old -c 'begin; lock table audit.security_events in access exclusive mode; select pg_sleep(4); commit' > /dev/null) &
  nap 0.5
  on systemctl start --no-block bedo-copy
  nap 1
  check 'the installer waits for a copy to end' says 'are up to date' install_it
  check 'which is complete, although a table was locked for a moment' is "$(on tail -n 1 /var/lib/bedo-db/history.tsv | cut -f 2)" complete
  wait

  # A copy that the dashboard asked for, while another one is asked for on the server itself.
  (old -c 'begin; lock table audit.security_events in access exclusive mode; select pg_sleep(4); commit' > /dev/null) &
  nap 0.5
  touch "$SITE/wanted"
  ask_now
  until_true 50 on sh -c 'ls /var/lib/bedo-db/work | grep -q .'
  check 'two at the same time: the second one waits for the first' says 'This one begins when it is done' on bedo-copy now
  wait
  check 'and both are complete' is "$(on tail -n 2 /var/lib/bedo-db/history.tsv | cut -f 2 | tr '\n' ' ')" 'complete complete '

  # The server loses its power while writing.
  (for _ in $(seq 1 300); do [ "$(unfinished)" = 0 ] || { on systemctl kill -s KILL bedo-copy; break; }; done) &
  check 'killed while writing: no success' script <<< '! bedo-copy now'
  wait
  check 'an unfinished database was left behind' is "$(unfinished)" 1
  check 'the next copy is complete' says 'COMPLETE' on bedo-copy now
  check 'and cleaned up what was left' is "$(unfinished) $(on ls /var/lib/bedo-db/work | wc -l)" '0 0'
  check 'the one that was killed is not told as complete' is "$(reports | grep -c '"complete"')" "$(on grep -c complete /var/lib/bedo-db/history.tsv)"
  check 'the dashboard heard of every one that was not accepted' is "$(reports | grep -c '"failed"')" "$(on grep -c "$(printf '\tfailed\t')" /var/lib/bedo-db/history.tsv)"
  check 'the site never had to refuse what the server sent' is "$(cat "$SITE/problems.log" 2> /dev/null)" ''
}

part_changes() { # a copy that is not the same is never accepted, however small the difference is
  local answer what where change
  server 9
  install_it > "$WORK/$PART.install" 2>&1 || bad 'the installer finishes'
  let_in
  check 'connected with the dashboard' says 'CONNECTED' connect_it
  check 'the first copy is complete' says 'COMPLETE' on bedo-copy now
  remember_copies

  # One value, one row, one counter, one function or one right is different in the new database.
  on mv /opt/bedo-db/pgsql/bin/pg_restore /opt/bedo-db/pgsql/bin/pg_restore.real
  while IFS='|' read -r what where change; do
    script "$change" << 'END'
cat > /opt/bedo-db/pgsql/bin/pg_restore << SH
#!/bin/bash
pg_restore.real "\$@" && for word in "\$@"; do case \$word in bedo_new_*) psql -X -qAt -v ON_ERROR_STOP=1 -h /run/bedo-db -U postgres -d "\$word" -c "set session_replication_role = replica" -c "$1" >&2 ;; esac; done
SH
chmod +x /opt/bedo-db/pgsql/bin/pg_restore
END
    answer=$(on bedo-copy now 2>&1 || true)
    check "$what: not accepted" is "$([[ $answer == *'NOT accepted'* && $answer == *"$where"* ]] && echo found || echo "$answer")" found
  done << 'END'
one letter of one message|> table app.messages|update app.messages set text = text || '.' where id = (select min(id::text)::uuid from app.messages)
one message missing|> table app.messages|delete from app.messages where id = (select max(id::text)::uuid from app.messages)
the names of two people swapped|> table app.users|update app.users u set name = other.name from (values ('+61400000001', '+61400000002'), ('+61400000002', '+61400000001')) pair(one, two) join app.users other on other.phone = pair.two where u.phone = pair.one
a counter that is behind|the counter app.site_checks_id_seq is at 43213 and has to be between 43214 and 43214|select setval('app.site_checks_id_seq', 43213)
a counter that is ahead|the counter app.audit_log_id_seq is at 9 and has to be between 0 and 0|select setval('app.audit_log_id_seq', 9)
a function|> functions|create or replace function app.message_partition_bound(month_start date) returns uuid language sql immutable as 'select null::uuid'
a right|> rights|grant delete on app.messages to bedo_runtime
a missing index|> indexes|drop index app.users_username_key
END
  on mv /opt/bedo-db/pgsql/bin/pg_restore.real /opt/bedo-db/pgsql/bin/pg_restore
  check 'the earlier copies are as they were' nothing_changed

  # The old database gets something that a copy of the three schemas would miss.
  old -c 'create schema later; create table later.things (id int)'
  check 'a table of the site in a new schema is noticed' says 'tables of the site in other schemas 1' on bedo-copy now
  old -c 'drop table later.things' -c 'drop schema later'

  on sh -c 'cp /etc/hosts /root/hosts; sed "s/.*old.example.test/203.0.113.1 old.example.test/" /root/hosts > /etc/hosts; ip route add unreachable 203.0.113.1 2>/dev/null || true'
  check 'the old database is away: says so' says 'could not be reached' on bedo-copy now
  on sh -c 'cat /root/hosts > /etc/hosts'
  on sh -c 'cp -p /etc/bedo-db/old-database.crt /root/right.crt; cat /root/bedo-server/supabase-root-2021.crt > /etc/bedo-db/old-database.crt'
  check 'somebody else answers in its place: says so' says 'certificate verify failed' on bedo-copy now
  on sh -c 'cat /root/right.crt > /etc/bedo-db/old-database.crt'
  check 'the earlier copies are as they were' nothing_changed
  check 'the next copy is complete' says 'COMPLETE' on bedo-copy now
  check 'the dashboard heard of all 11 that were not accepted' is "$(reports | grep -c '"failed"')" 11
}

part_care() { # a server with a firewall and a PostgreSQL of its own; and what the installer refuses
  local before after values
  # The site's name leads to this server itself, as when cPanel has a website of that name.
  SITE_LEADS_TO=127.0.0.1
  server 9
  untouched() { is "$(script <<< 'ls -d /opt/bedo-db/pgsql /etc/bedo-db /var/lib/bedo-db /etc/systemd/system/bedo* 2> /dev/null; getent passwd bedo-db' || true)" ''; }
  on install -m 0755 /root/bedo-server/install.sh /tmp/install.sh
  check 'not as root: refuses' says 'run this as root' on runuser -u nobody -- bash /tmp/install.sh
  on sh -c 'cp -L /etc/os-release /root/os-release; sed "s/^PLATFORM_ID=.*/PLATFORM_ID=\"platform:other\"/" /root/os-release > /etc/os-release'
  check 'another system: refuses' says 'The installer knows CloudLinux' install_it
  on sh -c 'cat /root/os-release > /etc/os-release'
  check 'too little space: refuses' says 'not enough free space' install_it -e BEDO_WANTED_MB=999999999
  check 'no internet: refuses' says 'shows no PostgreSQL 17' install_it -e https_proxy=http://127.0.0.1:1
  docker cp -q "$WORK/other-key.asc" "$SERVER:/root/bedo-server/postgresql-signing-key.asc"
  check 'packages with another signature: refuses' says 'does not carry the signature' install_it
  check 'nothing was changed by any of them' untouched
  docker cp -q "$HERE/../postgresql-signing-key.asc" "$SERVER:/root/bedo-server/postgresql-signing-key.asc"

  # The system's own PostgreSQL, with a database in it, and a CSF firewall that does not let the server out on port 5432.
  script << 'END' > /dev/null 2>&1
dnf -y -q install postgresql-server
postgresql-setup --initdb
systemctl enable --now postgresql
runuser -u postgres -- psql -qc 'create table customers as select generate_series(1, 1000) as id'
mkdir -p /etc/csf
printf '%s\n' 'TESTING = "0"' '# TCP_OUT = "comment"' 'TCP_IN = "22,80,443"' 'TCP_OUT = "20,21,22,25,53,80,443,2086:2096"' 'UDP_OUT = "53"' > /etc/csf/csf.conf
printf '%s\n' 'exe:/usr/sbin/mysqld' > /etc/csf/csf.pignore
cp /etc/hosts /root/hosts
cat > /usr/sbin/csf << 'SH'
#!/bin/bash
# plays CSF: the old database can be reached only when the port is in the list
echo "$*" >> /root/csf.log
if grep -qE '^TCP_OUT = "([^"]*,)?5432[",]' /etc/csf/csf.conf; then cat /root/hosts > /etc/hosts; else sed 's/.*old.example.test/203.0.113.1 old.example.test/' /root/hosts > /etc/hosts; fi
SH
chmod +x /usr/sbin/csf
csf -r
ip route add unreachable 203.0.113.1 2> /dev/null || true
END
  before=$(script <<< 'cat /etc/csf/csf.conf /etc/csf/csf.pignore | sha256sum; systemctl show postgresql -p MainPID; psql --version; ls /etc/ld.so.conf.d /etc/alternatives | sha256sum; rpm -qa | sort | grep -i postgres')
  mapfile -t values < <(test_values)
  answering() { python3 -I "$HERE/type.py" "$1" docker exec -it "${values[@]}" "$SERVER" bash /root/bedo-server/install.sh; }
  check 'nobody at the keyboard: the firewall is left alone' says 'Left as it is' install_it
  check 'and it says why the old database is out of reach' says 'the CSF firewall does not let this server out on port 5432' install_it
  check 'the answer no: the firewall is left alone' says 'Left as it is' answering no
  after=$(script <<< 'cat /etc/csf/csf.conf /etc/csf/csf.pignore | sha256sum; systemctl show postgresql -p MainPID; psql --version; ls /etc/ld.so.conf.d /etc/alternatives | sha256sum; rpm -qa | sort | grep -i postgres')
  check 'the firewall and the other PostgreSQL are as they were' is "$after" "$before"
  check 'the answer yes: the old database can be reached' says 'certificate fine' answering $'\342\201\250yes\342\201\251' # pasted, with marks that nobody sees
  check 'only the port for going out was added' is "$(on diff /etc/csf/csf.conf.before-bedo-db /etc/csf/csf.conf || true)" $'4c4\n< TCP_OUT = "20,21,22,25,53,80,443,2086:2096"\n---\n> TCP_OUT = "20,21,22,25,53,80,443,2086:2096,5432"'
  check 'and the name for the watcher' is "$(on diff /etc/csf/csf.pignore.before-bedo-db /etc/csf/csf.pignore || true)" $'1a2\n> user:bedo-db'
  check 'it does not ask again' is "$([[ $(answering yes) == *'Type yes'* ]] && echo asks || echo quiet)" quiet
  let_in
  check 'a copy is complete next to the other PostgreSQL' says 'COMPLETE' on bedo-copy now
  check 'whose database is as it was' is "$(on runuser -u postgres -- psql -qAtc 'select count(*) from customers')" 1000

  # A website of this server that answers under the site's name gets neither the code nor the token.
  script << END
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=care.site.example.test' -addext 'subjectAltName=DNS:care.site.example.test' -keyout /root/web.key -out /root/web.crt 2> /dev/null
systemd-run --quiet --unit=other-website sh -c 'openssl s_server -accept 443 -cert /root/web.crt -key /root/web.key > /root/website.log 2>&1'
END
  until_true 50 on sh -c 'ss -Hltn | grep -q :443'
  check 'the site is found behind a website with its name on this server' says 'CONNECTED' connect_it
  check 'a copy with photos and files is complete' says '275 photos and files' on bedo-copy now
  check 'the dashboard hears of both copies' until_true 100 told complete 2
  ask_now
  check 'the status shows no error, though the first address is always the wrong one' until_true 100 says 'Dashboard: connected; care.site.example.test answered at' on bedo-copy status
  check 'the other website was not told anything' is "$(on grep -ciE 'x-bedo-copies|7K3M|POST' /root/website.log)" 0

  # The programs of before the dashboard had no bedo-ask.
  script <<< 'systemctl disable --quiet --now bedo-ask; rm /etc/systemd/system/bedo-ask.service; systemctl daemon-reload'
  check 'the lines of the README remove older programs too' remove_it
  check 'nothing of them is left' nothing_left
}

part_eight() { # the same on release 8, where root also has a strict umask
  server 8
  MASK=077
  check 'the installer finishes' install_it
  check 'the old database can be reached' says 'certificate fine' install_it
  let_in
  check 'connected with the dashboard' says 'CONNECTED' connect_it
  check 'the first copy is complete' says 'COMPLETE' on bedo-copy now
  check 'with every photo and file' is "$(last_report state files missingFiles) $(store | cut -d ' ' -f 1,2)" 'complete 275 0 0 235'
  check 'the site never had to refuse what the server sent' is "$(cat "$SITE/problems.log" 2> /dev/null)" ''

  # Somebody who got to be the user bedo-db does not get any further with what root reads and does in its folder.
  script << 'END'
mkdir -m 755 /srv/private
runuser -u bedo-db -- bash << 'SH'
cd /var/lib/bedo-db
printf '2026-12-24T01:00:00Z\tcomplete\tbedo_20261224_005800\t1\t1\t1\t1\t1\tOLD_PORT[$(touch /srv/private/was-here)0]\t5\t-\t-\t-\t-\n' >> history.tsv
rmdir work
ln -s /srv/private work
SH
END
  check 'a size that is no number is not worked out by root' says 'bedo_20261224_005800' on bedo-copy status
  check 'the installer works with a link among the folders' says 'as they were' install_it
  check 'and gives nothing outside to the user bedo-db' is "$(on stat -c '%U %a' /srv/private) $(on ls /srv/private)" 'root 755 '
}

part_ten() { # the same on release 10, with the line that the dashboard shows, which installs and connects at once, and its button
  server 10
  echo 7K3M-9XQD-VT2P-B6WR > "$SITE/code"
  CODE=7K3M-9XQD-VT2P-B6WR
  check 'the installer finishes and connects the server' says 'CONNECTED' install_it
  check 'from now on one is taken every night' is "$(on systemctl is-enabled bedo-copy.timer) $(on systemctl is-active bedo-copy.timer)" 'enabled active'
  check 'the same line a second time: the code was used already' says 'NOT connected: the site does not accept this code' install_it
  CODE=
  on systemctl disable --quiet --now bedo-copy.timer # as on a server that an earlier version of these programs connected
  check 'the old database can be reached' says 'certificate fine' install_it
  check 'and the server is still connected' until_true 100 says 'answered at' on bedo-copy status
  check 'with a copy every night' is "$(on systemctl is-enabled bedo-copy.timer) $(on systemctl is-active bedo-copy.timer)" 'enabled active'
  let_in
  touch "$SITE/wanted"
  ask_now
  check 'the first copy, asked for in the dashboard, is complete' until_true 900 told complete
  check 'with every photo and file' is "$(last_report state files missingFiles) $(store | cut -d ' ' -f 1,2)" 'complete 275 0 0 235'
  check 'the site never had to refuse what the server sent' is "$(cat "$SITE/problems.log" 2> /dev/null)" ''

  # The database on the server is stopped for a while.
  on systemctl stop bedo-db
  check 'without its database the server still asks the site' on systemctl is-active bedo-ask
  touch "$SITE/wanted"
  on runuser -u bedo-db -- bedo-copy ask > /dev/null 2>&1 || true
  check 'a copy that is asked for meanwhile: the dashboard hears why there is none' until_true 100 told 'the new database on this server does not run'
  on systemctl start bedo-db
  touch "$SITE/wanted"
  on runuser -u bedo-db -- bedo-copy ask > /dev/null 2>&1 || true
  check 'and once it runs again the next one is complete' until_true 900 says complete on sh -c 'tail -n 1 /var/lib/bedo-db/history.tsv | cut -f 2'

  # The disk is full, so the server cannot write down what it has told the site.
  on systemctl stop bedo-ask
  on rm /var/lib/bedo-db/told
  on ln -s /dev/full /var/lib/bedo-db/told.new
  : > "$SITE/calls.log"
  ask_now
  check 'on a full disk the site is still asked' until_true 100 grep -q next "$SITE/calls.log"
  check 'after hearing one of the three copies again, and not all of them' is "$(tr '\n' ' ' < "$SITE/calls.log")" 'report next '
  on rm /var/lib/bedo-db/told.new
  on systemctl stop bedo-ask
  check 'when the server does not ask any more, the status says so' says 'does not ask the site at the moment' on bedo-copy status
  on systemd-run --quiet flock /var/lib/bedo-db/copy.lock sleep 60
  nap 0.5
  check 'a copy takes longer: the installer does not go on' says 'a copy is being taken right now' install_it
}

part_trial() { # the whole site on this server, on a copy: installed, checked, opened with a link, ended in every way (D-73)
  local copy answer before release link pid
  server 9
  bring_source
  api_untouched() { is "$(script <<< 'ls -d /opt/bedo-api /var/lib/bedo-trial /usr/local/bin/bedo-api 2> /dev/null; getent passwd bedo-trial' || true)" ''; }
  check 'without the copies on this server: refuses' says 'the copies of the database have to be on this server first' install_api
  install_it > "$WORK/$PART.install" 2>&1 || bad 'the installer of the copies finishes'
  with_photos_in_chats
  let_in
  check 'connected with the dashboard' says 'CONNECTED' connect_it
  check 'without a complete copy: refuses' says 'there is no complete copy here yet' install_api
  check 'a copy is complete' says 'COMPLETE' on bedo-copy now
  check 'too little space: refuses' says 'less than 999999999 MB are free' install_api -e BEDO_WANTED_MB=999999999
  check 'and nothing was changed by any of them' api_untouched
  remember_copies
  copy=${FIRST##* }
  before=$(script <<< 'sha256sum /etc/bedo-db/*; systemctl show bedo-db bedo-ask -p MainPID')

  # The line of the README.
  answer=$(install_api 2>&1 || true)
  printf '%s\n' "$answer" > "$WORK/$PART.first"
  check 'the installer finishes, and shows what the check found' says 'Please send everything between these two lines' echo "$answer"
  check 'nothing was wrong' is "$(grep -E 'PROBLEM|STOPPED|did not come' <<< "$answer")" ''
  check 'two people talked' says 'TALK    two new people signed in and talked' echo "$answer"
  check 'every account of the copy opened' says "PEOPLE  all $(old -c 'select count(*) from app.users') accounts open and can write, with $(old -c "select to_char(count(*), 'FM999,999') from app.conversation_members") chats" echo "$answer"
  check 'every photo is there' says 'FILES   all 21 photos and files' echo "$answer"
  check 'and 200 phones at once' says 'MANY    200 phones opened the app at the same moment' echo "$answer"
  check 'it says which program and which copy that was' says "$(on sh -c 'basename "$(readlink /opt/bedo-api/newest)"'), $copy: 417 users" echo "$answer"
  check 'nobody at the keyboard: no link is made' says 'No link was made' echo "$answer"
  check 'the trial is over, and nothing of it is left' no_trial_left
  check 'the copies and their settings are as they were' is "$(script <<< 'sha256sum /etc/bedo-db/*; systemctl show bedo-db bedo-ask -p MainPID')" "$before"
  check 'the copy too' nothing_changed
  check 'root owns the program, and nobody else can change it' is "$(on sh -c 'find -L /opt/bedo-api -maxdepth 6 \( ! -user root -o -perm /022 \) ! -type l | head -n 3')" ''

  # With a link, from a phone.
  play_the_tunnel
  window first bedo-api trial
  check 'it asks before it makes a link' until_true 1800 says 'Type yes or no: ' shown first
  check 'until then nothing listens for one' is "$(listening)" ''
  types first '\n'
  check 'Enter alone is no answer: it asks again' until_true 100 says 'That was neither yes nor no.' shown first
  types first '\342\201\250yes\342\201\251\n' # pasted, with marks around it that nobody sees
  check 'the answer yes: the link' until_true 600 the_link first
  link=$(the_link first)
  check 'without the key there is nothing' is "$(on curl -q -sS -w ' %{http_code}' "$TRIAL_AT/")" $'There is nothing here.\n 404'
  check 'nor for the API' is "$(on curl -q -sS -o /dev/null -w '%{http_code}' "$TRIAL_AT/api/health/ready")" 404
  check 'the link opens it' is "$(visit "${link#"$TRIAL_AT"}" -o /dev/null -w '%{http_code} %{redirect_url}')" "303 $TRIAL_AT/"
  check 'with the pages of the site' is "$(visit /)" '<html>The page of the site</html>'
  check 'which hears nothing about the visitor' is "$(grep -cE 'cookie|198\.51\.100\.7|trycloudflare' "$SITE/pages.log")" 0
  check 'and with an API of its own' says '"status":"ok"' visit /api/health/ready
  check 'a new number asks for a code' says '"accepted"' ask_for_code +201000000001
  check 'which is shown in the window' until_true 100 says 'WhatsApp to +201000000001: Your Bedo Family verification code is: ' shown first
  check 'an admin asks for one' says '"accepted"' ask_for_code +61400000002
  check 'it is shown too' until_true 100 says 'WhatsApp to +61400000002: ' shown first
  check 'a student asks for one' says '"accepted"' ask_for_code +61400000003
  check 'it is not shown' until_true 100 says 'was asked for. It is not shown: only admins and new numbers' shown first
  check 'the admin signs in to the dashboard: the window has the code of the authenticator' says 'Authenticator code for the Admin Dashboard: ' eval \
    'visit /api/v1/admin/auth/password/login -d "{\"phone\":\"+61400000002\",\"password\":\"the password of the admin\"}"; nap 1; shown first'

  # What is around it.
  pid=$(on systemctl show -p MainPID --value bedo-trial)
  check 'the program has no network at all' is "$(on nsenter -t "$pid" -n cat /proc/net/dev | grep -c :)" 1
  check 'nor a way to the copies and their keys' is "$(on nsenter -t "$pid" -m -S "$(on id -u bedo-trial)" -G "$(on id -g bedo-db)" sh -c 'cat /etc/bedo-db/* /var/lib/bedo-db/* 2> /dev/null | wc -c')" 0
  check 'the front has no way to the database' is "$(on nsenter -t "$(on systemctl show -p MainPID --value bedo-trial-front)" -m sh -c 'find /run/bedo-db /var/lib/bedo-trial /etc/bedo-db /var/lib/bedo-db -mindepth 1 | wc -l')" 0
  check 'others on this server cannot read its keys' is "$(on runuser -u nobody -- sh -c 'cat /run/bedo-trial/* 2> /dev/null | grep -vc "^no-autoupdate"' || true)" 0
  check 'nor talk to the program' says 'Permission denied' on runuser -u nobody -- python3 -I -c 'import socket; socket.socket(socket.AF_UNIX).connect("/run/bedo-trial/program.sock")'
  check 'only this server reaches the port of the front' is "$(listening)" $'443 everybody\n47600 this server' # 443 is the test's own
  check 'nothing in it leads to the phones and keys of the live site' is "$(new -d bedo_trial -c "select (select count(*) from app.push_subscriptions), (select count(*) from app.push_keys), (select count(*) from app.sessions where revoked_at is null and platform = 'ios'), (select count(*) from app.otp_settings where waabek_api_key_enc is not null)")" '0|0|0|0'
  check 'which are in the copy as before' test "$(new -d "$copy" -c 'select count(*) from app.push_subscriptions')" = 417
  check 'a second window: refuses' says 'a trial is running in another window' on bedo-api trial
  check 'and the first one goes on' says '"status":"ok"' visit /api/health/ready
  check 'a copy can be taken meanwhile' says 'COMPLETE' on bedo-copy now
  check 'and the trial goes on' says '"status":"ok"' visit /api/health/ready
  remember_copies
  types first '\003'
  check 'Ctrl-C: the trial is over, and nothing of it is left' over first
  check 'it says so' says 'The trial is over, and nothing of it is left on this server.' shown first
  check 'the link leads nowhere' is "$(on curl -q -sS "$TRIAL_AT/" 2>&1 | grep -c 'Failed to connect\|refused')" 1
  check 'the copies are as they were' nothing_changed

  # Every other end.
  window closed bedo-api trial
  until_true 1800 says 'Type yes or no: ' shown closed
  types closed 'yes\n'
  until_true 600 the_link closed
  on pkill -KILL -f window.py
  check 'the window is closed: nothing of the trial is left' until_true 600 no_trial_left

  window deaf sh -c 'trap "" HUP; exec bedo-api trial'
  until_true 1800 says 'Type yes or no: ' shown deaf
  types deaf 'yes\n'
  until_true 600 the_link deaf
  on pkill -KILL -f window.py
  check 'closed, and nothing says so to the trial: it sees that itself' until_true 600 no_trial_left

  window killed bedo-api trial
  until_true 1800 says 'Type yes or no: ' shown killed
  types killed 'yes\n'
  until_true 600 the_link killed
  on pkill -KILL -f 'bedo-api trial'
  link=$(the_link killed)
  visit "${link#"$TRIAL_AT"}" > /dev/null
  check 'killed: the trial is still there' says '"status":"ok"' visit /api/health/ready
  check 'until it is told to stop' says 'Nothing of a trial is left' on bedo-api trial stop
  check 'nothing of it is left' no_trial_left

  window asked bedo-api trial
  until_true 1800 says 'Type yes or no: ' shown asked
  check 'stopped from another window while it asks' says 'Nothing of a trial is left' on bedo-api trial stop
  check 'it ends there, and nothing of it is left' over asked

  LONGEST=45s
  window forgotten bedo-api trial
  until_true 1800 says 'Type yes or no: ' shown forgotten
  types forgotten 'yes\n'
  check 'forgotten: after its time it ends by itself, and nothing of it is left' over forgotten

  LONGEST=4h
  on touch /opt/bedo-api/test/fail
  window refused bedo-api trial
  until_true 1800 says 'Type yes or no: ' shown refused
  types refused 'yes\n'
  check 'no link can be made: nothing is left' over refused
  check 'and it says why' says 'failed to request quick Tunnel' shown refused
}

part_trial_eight() { # the same on release 8, where root also has a strict umask; without the dashboard, so without photos
  server 8
  MASK=077
  bring_source
  install_it > "$WORK/$PART.install" 2>&1 || bad 'the installer of the copies finishes'
  let_in
  check 'a copy is complete' says 'COMPLETE' on bedo-copy now
  remember_copies
  script << 'END'
cd /root/bedo-api/deploy/server/api
cp program.sh /root/program.sh
sed -i -E 's/^(NODE_SHA256=).{4}/\10000/' program.sh
END
  check 'something else in place of Node.js: refuses' says 'is not what it has to be. Nothing of it was used' install_api
  check 'and opened nothing of it' is "$(on ls -A /opt/bedo-api/node)" ''
  on cp /root/program.sh /root/bedo-api/deploy/server/api/program.sh
  check 'the installer finishes, and the check finds nothing wrong' is "$(install_api 2>&1 | tee "$WORK/$PART.first" | grep -E 'PROBLEM|STOPPED|did not come|^Nothing in these lines')" 'Nothing in these lines is secret.'
  check 'nothing of the trial is left' no_trial_left
  play_the_tunnel
  window first bedo-api trial
  until_true 1800 says 'Type yes or no: ' shown first
  types first 'yes\n'
  check 'the link' until_true 600 the_link first
  link=$(the_link first)
  visit "${link#"$TRIAL_AT"}" > /dev/null
  check 'opens the pages of the site' is "$(visit /)" '<html>The page of the site</html>'
  ask_for_code +201000000001 > /dev/null
  check 'and a code is shown in the window' until_true 100 says 'WhatsApp to +201000000001: ' shown first
  types first '\003'
  check 'Ctrl-C: the trial is over, and nothing of it is left' over first
  check 'the copies are as they were' nothing_changed
  check 'the lines of the README remove it' remove_api
  check 'nothing of it is left' no_api_left
  check 'the copies are still there' says 'COMPLETE' on bedo-copy now
}

part_trial_ten() { # the same on release 10; a program that cannot be made; again and again; a restart in the middle
  local answer release
  server 10
  bring_source
  install_it > "$WORK/$PART.install" 2>&1 || bad 'the installer of the copies finishes'
  let_in
  connect_it > /dev/null
  check 'a copy is complete' says 'COMPLETE' on bedo-copy now
  on sh -c 'cp /root/bedo-api/apps/api/src/app.ts /root/app.ts; echo "const broken: number = \"text\";" >> /root/bedo-api/apps/api/src/app.ts'
  check 'a program that cannot be made: says why' says "error TS2322: Type 'string' is not assignable to type 'number'" install_api
  check 'and that it stopped' is "$(on ls -A /opt/bedo-api/releases)" ''
  on cp /root/app.ts /root/bedo-api/apps/api/src/app.ts
  answer=$(install_api 2>&1 | tee "$WORK/$PART.first" || true)
  check 'the installer finishes, and the check finds nothing wrong' is "$(grep -E 'PROBLEM|STOPPED|did not come|^Nothing in these lines' <<< "$answer")" 'Nothing in these lines is secret.'
  release=$(on readlink /opt/bedo-api/newest)
  script "$release" << 'END'
for number in 1 2 3; do cp -a "$1" "/opt/bedo-api/releases/00000000000$number"; touch -d "$number days ago" "/opt/bedo-api/releases/00000000000$number"; done
mkdir -p /opt/bedo-api/node/20.0.0/bin
END

  # The installer again, while a copy is being taken: a table that is locked for a moment makes it long enough.
  (old -c 'begin; lock table audit.security_events in access exclusive mode; select pg_sleep(12); commit' > /dev/null) &
  nap 0.5
  on systemctl start --no-block bedo-copy
  nap 1
  answer=$(install_api 2>&1 || true)
  wait
  check 'again: everything is here already' is "$(grep -c 'already here' <<< "$answer")" 3
  check 'the trial waits for the copy that is being taken' says 'A copy is being taken right now. The trial begins when it is done.' echo "$answer"
  check 'and begins with it' says "$(copies | sed 's/.* //'): 417 users" echo "$answer"
  check 'this program and the one before it stay, and the Node.js that they need' is "$(on sh -c 'ls -A /opt/bedo-api/releases /opt/bedo-api/node | sort | grep . | tr "\n" " "')" "$(printf '%s\n' /opt/bedo-api/node: /opt/bedo-api/releases: 000000000001 "${release##*/}" "$(sed -n 's/^NODE=//p' "$HERE/../api/program.sh")" | sort | tr '\n' ' ')"

  # The server is restarted in the middle of a trial.
  play_the_tunnel
  window first bedo-api trial
  until_true 1800 says 'Type yes or no: ' shown first
  types first 'yes\n'
  check 'a trial with a link' until_true 600 the_link first
  docker restart -t 20 "$SERVER" > /dev/null
  for _ in $(seq 1 100); do on systemctl is-active bedo-db > /dev/null 2>&1 && break; nap 0.2; done
  check 'after a restart of the server nothing of the trial runs' is "$(on systemctl list-units --all --no-legend 'bedo-trial*')" ''
  check 'what it left behind goes' says 'Nothing of a trial is left' on bedo-api trial stop
  check 'all of it' no_trial_left
  check 'and there can be another one' says 'Nothing in these lines is secret' on bedo-api trial
  check 'the lines of the README remove it' remove_api
  check 'nothing of it is left' no_api_left
  check 'then the lines of the README for the copies' remove_it
  check 'nothing at all is left' nothing_left
}

# --- all of it ---------------------------------------------------------------------------------------------------------

# shellcheck source=deploy/server/test/live.sh
. "$HERE/live.sh"

if [ "${1:-}" = part ]; then
  PART=$2
  SITE=$WORK/site/$PART
  mkdir -p "$SITE"
  # shellcheck disable=SC2034 # live.sh uses all of them too
  if [[ $PART != live* ]]; then
    OLD=$RUN-old OLD_IS_AT=$(address_of "$RUN-old") OLD_DATABASE=old_$PART OLD_USER=bedo_copy.$PART
    SITE_HOST=$PART.site.example.test SITE_IS_AT=$(address_of "$RUN-site")
    NAMES=("files.example.test:$SITE_IS_AT" words-of-the-test.trycloudflare.com:127.0.0.1)
    docker exec "$OLD" psql -U postgres -qAtc "create database $OLD_DATABASE template old"
  fi
  "part_$PART"
  exit
fi

# Those of the trial and of the live site make the program, which keeps the computer busy, so they come after the others.
rounds=('copies cuts changes care eight ten' 'trial trial_eight trial_ten' 'live live_updates' 'live_cuts live_eight')
[ $# = 0 ] || rounds=("$*")
clean_up() {
  [ -n "${BEDO_TEST_KEEP:-}" ] || docker ps -aq --filter "name=^$RUN-" | xargs -r docker rm -f > /dev/null 2>&1 || true
}
trap clean_up EXIT

certificate() { # certificate <file> <names>
  openssl req -newkey rsa:2048 -nodes -subj "/CN=test" -keyout "$1.key" -out "$1.csr"
  openssl x509 -req -in "$1.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile <(printf 'subjectAltName=%s' "$(printf 'DNS:%s\n' "${@:2}" | paste -sd ,)") -out "$1.crt"
}
(
  cd "$WORK"
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Test Root' -keyout ca.key -out ca.crt
  mkdir site
  certificate old old.example.test
  certificate site/site '*.site.example.test' files.example.test
  certificate tunnel words-of-the-test.trycloudflare.com
  certificate live '*.example.test' '*.site.example.test' api.{live,live-updates,live-cuts,live-eight}.site.example.test api.push.apple.com oauth2.googleapis.com fcm.googleapis.com
  mkdir -m 700 gpg
  gpg --homedir gpg --batch --passphrase '' --quick-gen-key 'Somebody Else <else@example.test>' rsa2048 sign never
  gpg --homedir gpg --armor --export > other-key.asc
) > "$WORK/tls.log" 2>&1
if grep -qvE '^(live.*)?$' < <(tr ' ' '\n' <<< "${rounds[*]}"); then # those of the live site have their own
  old_server "$RUN-old"
  docker run -d --name "$RUN-site" --user "$(id -u):$(id -g)" -v "$ROOT:/repo:ro" -v "$WORK/site:/site" node:24-slim node /repo/deploy/server/test/site.mjs /site > /dev/null
fi

for round in "${rounds[@]}"; do
  running=()
  for name in $round; do
    bash "$HERE/run.sh" part "$name" 2>&1 &
    running+=($!)
  done
  for one in "${running[@]}"; do wait "$one" || touch "$WORK/failed"; done
done
if [ -e "$WORK/failed" ]; then echo "Something is NOT ok. The files are in $WORK"; exit 1; fi
echo 'Everything is ok.'
