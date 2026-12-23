#!/bin/bash
# Tests of the installer and of the copies, on clean servers in containers. Needs Docker, internet and `pnpm build`.
#
#   bash deploy/server/test/run.sh                 every part, all at the same time (about two minutes)
#   bash deploy/server/test/run.sh copies cuts     only these parts
#
# Every part has a new AlmaLinux with systemd and an old database of its own, made from the project's migrations and
# reached over TLS with a certificate, as the real one. Behind a proxy: BEDO_TEST_PROXY=http://host:port as the
# containers see it, and BEDO_TEST_CA=<file> when the proxy has a certificate authority of its own.
set -euo pipefail
cd "$(dirname "$0")"
HERE=$PWD
ROOT=$(cd ../../.. && pwd)
RUN=${BEDO_TEST_RUN:-bedo-test-$$}
WORK=${BEDO_TEST_WORK:-$(mktemp -d)}
export BEDO_TEST_RUN=$RUN BEDO_TEST_WORK=$WORK

# --- helpers -----------------------------------------------------------------------------------------------------------

ok() { printf 'ok    %-9s %s\n' "$PART" "$*"; }
bad() { printf 'NOT ok %-8s %s\n' "$PART" "$*"; touch "$WORK/failed"; }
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
script() { docker exec -i "$SERVER" bash -s -- "$@"; }
old() { docker exec -i "$RUN-old" psql -U postgres -X -qAt -v ON_ERROR_STOP=1 -d "old_$PART" "$@"; }
new() { on runuser -u bedo-db -- env LD_LIBRARY_PATH=/opt/bedo-db/pgsql/lib /opt/bedo-db/pgsql/bin/psql -X -qAt -h /run/bedo-db -U postgres "$@"; }

server() { # server <release>: a clean server for this part
  local image=almalinux/$1-init
  SERVER=$RUN-$PART
  docker run -d --name "$SERVER" --hostname host.example.test --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw \
    --tmpfs /run --tmpfs /tmp:exec --add-host "old.example.test:$(cat "$WORK/old.address")" "$image" /sbin/init > /dev/null
  for _ in $(seq 1 100); do [[ $(on systemctl is-system-running 2> /dev/null) =~ running|degraded ]] && break; nap 0.2; done
  if [ -n "${BEDO_TEST_CA:-}" ]; then
    docker cp -q "$BEDO_TEST_CA" "$SERVER:/etc/pki/ca-trust/source/anchors/proxy.crt"
    on update-ca-trust
  fi
  if [ -n "${BEDO_TEST_PROXY:-}" ]; then
    script << END
echo 'proxy=$BEDO_TEST_PROXY' >> /etc/dnf/dnf.conf
sed -i -e 's/^mirrorlist=/#mirrorlist=/' -e 's/^# *baseurl=/baseurl=/' /etc/yum.repos.d/*.repo
END
  fi
  on mkdir -p /root/bedo-server
  tar -C "$HERE/.." -c --exclude=./test . | docker exec -i "$SERVER" tar -C /root/bedo-server -x --no-same-owner
  docker cp -q "$WORK/ca.crt" "$SERVER:/root/test-ca.crt"
  docker exec "$RUN-old" psql -U postgres -qAtc "create database old_$PART template old"
}
# shellcheck disable=SC2120 # most parts need no options
install_it() { # install_it [docker options]: what the owner does, only with the test's old database
  docker exec -e "https_proxy=${BEDO_TEST_PROXY:-}" -e BEDO_OLD_HOST=old.example.test -e "BEDO_OLD_DATABASE=old_$PART" \
    -e "BEDO_OLD_USER=bedo_copy.$PART" -e BEDO_OLD_CA=/root/test-ca.crt "$@" "$SERVER" bash -c "umask ${MASK:-022}; exec bash /root/bedo-server/install.sh"
}
let_in() { # the owner's file, with the lines of this server: the read-only user in the old database
  local lines name="bedo_copy.$PART"
  lines=$(on bedo-copy key)
  awk -v lines="$lines" '/^KEY 1/ { print lines } !/^(KEY|CHECK) /' "$ROOT/docs/owner-sql/new-server-read-only-user.sql" |
    sed -e "s/'bedo_copy'/'$name'/g" -e "s/\([^']\)bedo_copy\b\([^.]\)/\1\"$name\"\2/g" | old > /dev/null
}
copies() { new -d postgres -c "select string_agg(datname, ' ' order by datname) from pg_database where datname ~ '^bedo_[0-9]{8}_'"; }
unfinished() { new -d postgres -c "select count(*) from pg_database where datname ~ '^bedo_new_'"; }
same_as_text() { # same_as_text <names>: the newest of these databases still is what its text file says
  is "$(new -d "${1##* }" -f /opt/bedo-db/share/compare.sql -f /opt/bedo-db/share/counters.sql)" "$(on cat "/var/lib/bedo-db/copies/${1##* }.txt")"
}

# --- the parts ---------------------------------------------------------------------------------------------------------

part_copies() { # install, copy while people write, install again, restart, clean up, remove
  local first key names writer dump
  server 9
  check 'the installer finishes' install_it
  check 'the new database runs' on systemctl is-active bedo-db
  check 'it has no network port' says 'none' script <<< 'ss -Hltnp | grep postgres || echo none'
  check 'another user of the server cannot reach it' says 'Permission denied' \
    on runuser -u nobody -- env LD_LIBRARY_PATH=/opt/bedo-db/pgsql/lib /opt/bedo-db/pgsql/bin/psql -h /run/bedo-db -U postgres -c 'select 1'
  check 'nobody but root and bedo-db can read the key and the copies' is "$(on stat -c '%a %U' /etc/bedo-db/old-database.pass /etc/bedo-db /var/lib/bedo-db | tr '\n' ' ')" '600 bedo-db 750 root 700 bedo-db '
  check 'no copy is planned before the first one worked' says disabled on systemctl is-enabled bedo-copy.timer
  let_in
  check 'the first copy is complete' says 'COMPLETE' on bedo-copy now
  check 'from now on one is taken every night' on systemctl is-active bedo-copy.timer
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
  check 'every copy stays as a file' is "$(on sh -c 'ls /var/lib/bedo-db/copies/*.dump | wc -l')" 4
  check 'a kept database is what its text file says' same_as_text "$names"
  check 'no counter in it is behind its rows' is "$(new -d "${names#* }" -c 'select last_value >= (select max(id) from app.site_checks) from app.site_checks_id_seq')" t

  key=$(on bedo-copy key)
  check 'the installer can run again' install_it
  check 'it kept the key' is "$(on bedo-copy key)" "$key"
  check 'it kept the copies' is "$(copies)" "$names"
  docker restart -t 20 "$SERVER" > /dev/null
  for _ in $(seq 1 100); do on systemctl is-active bedo-db > /dev/null 2>&1 && break; nap 0.2; done
  check 'after a restart of the server the database runs' on systemctl is-active bedo-db
  check 'and the nightly copy is planned' on systemctl is-active bedo-copy.timer
  script << 'END'
mkdir -p /etc/systemd/system/bedo-copy.timer.d
printf '[Timer]\nOnCalendar=\nOnActiveSec=1s\nRandomizedDelaySec=0\nAccuracySec=1ms\n' > /etc/systemd/system/bedo-copy.timer.d/now.conf
systemctl daemon-reload
systemctl restart bedo-copy.timer
END
  for _ in $(seq 1 150); do [ "$(on grep -c complete /var/lib/bedo-db/history.tsv)" = 5 ] && break; nap 0.2; done
  check 'when its time comes, the copy is taken by itself' is "$(on tail -n 1 /var/lib/bedo-db/history.tsv | cut -f 2)" complete
  script <<< 'rm -r /etc/systemd/system/bedo-copy.timer.d; systemctl daemon-reload; systemctl restart bedo-copy.timer'

  script << 'END'
cd /var/lib/bedo-db/copies
newest=$(ls *.dump | tail -n 1)
for name in bedo_20260101_170000.dump bedo_20260101_170000.txt; do cp -p "$newest" "$name"; touch -d '100 days ago' "$name"; done
touch -d '100 days ago' somebody-elses-file
END
  check 'the next copy is complete' says 'COMPLETE' on bedo-copy now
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
  check 'status shows the copies' says 'complete' on bedo-copy status
  check 'the lines of the README remove everything' script <<< "$(sed -n '/^```bash remove/,/^```/{//!p}' "$HERE/../README.md")"
  check 'nothing of it is left' is "$(script <<< 'ls -d /opt/bedo-db /etc/bedo-db /var/lib/bedo-db /run/bedo-db /usr/local/bin/bedo-copy /etc/systemd/system/*bedo* 2> /dev/null; getent passwd bedo-db; systemctl list-units --all --no-legend "bedo*"' || true)" ''
}

part_cuts() { # copies that are cut off, refused or different are never accepted, and the earlier one stays as it was
  local first sum
  server 9
  install_it > "$WORK/$PART.install" 2>&1 || bad 'the installer finishes'
  check 'without the user in the old database: refused' says 'does not let this server in' on bedo-copy now
  check 'the old database is not asked again at once' says 'refused this server a moment ago' on bedo-copy now
  check 'it was asked only once' is "$(docker logs "$RUN-old" 2>&1 | grep -c "password authentication failed for user \"bedo_copy.$PART\"")" 1
  let_in
  on rm -f /var/lib/bedo-db/refused
  check 'the first copy is complete' says 'COMPLETE' on bedo-copy now
  first=$(copies)
  sum=$(on sh -c 'sha256sum /var/lib/bedo-db/copies/*')
  nothing_changed() { is "$(copies)" "$first" && is "$(on sh -c 'sha256sum /var/lib/bedo-db/copies/*')" "$sum" && is "$(unfinished)" 0 && is "$(on ls /var/lib/bedo-db/work)" '' && same_as_text "$first"; }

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

  # The installer is started while a copy is being taken.
  (old -c 'begin; lock table audit.security_events in access exclusive mode; select pg_sleep(4); commit' > /dev/null) &
  nap 0.5
  on systemctl start --no-block bedo-copy
  nap 1
  check 'the installer waits for a copy to end' says 'a copy is being taken right now' install_it
  wait
  for _ in $(seq 1 100); do [ "$(on systemctl show -p ActiveState --value bedo-copy)" = inactive ] && break; nap 0.2; done
  check 'which is complete, although a table was locked for a moment' is "$(on tail -n 1 /var/lib/bedo-db/history.tsv | cut -f 2)" complete

  # The server loses its power while writing.
  (for _ in $(seq 1 300); do [ "$(unfinished)" = 0 ] || { on systemctl kill -s KILL bedo-copy; break; }; done) &
  check 'killed while writing: no success' script <<< '! bedo-copy now'
  wait
  check 'an unfinished database was left behind' is "$(unfinished)" 1
  check 'the next copy is complete' says 'COMPLETE' on bedo-copy now
  check 'and cleaned up what was left' is "$(unfinished) $(on ls /var/lib/bedo-db/work | wc -l)" '0 0'
  first=$(copies)
  sum=$(on sh -c 'sha256sum /var/lib/bedo-db/copies/*')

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
}

part_care() { # a server with a firewall and a PostgreSQL of its own; and what the installer refuses
  local before after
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
  answering() { python3 -I "$HERE/type.py" "$1" docker exec -it -e "https_proxy=${BEDO_TEST_PROXY:-}" -e BEDO_OLD_HOST=old.example.test -e "BEDO_OLD_DATABASE=old_$PART" -e "BEDO_OLD_USER=bedo_copy.$PART" -e BEDO_OLD_CA=/root/test-ca.crt "$SERVER" bash /root/bedo-server/install.sh; }
  check 'nobody at the keyboard: the firewall is left alone' says 'Left as it is' install_it
  check 'and it says why the old database is out of reach' says 'the CSF firewall does not let this server out on port 5432' install_it
  check 'the answer no: the firewall is left alone' says 'Left as it is' answering no
  after=$(script <<< 'cat /etc/csf/csf.conf /etc/csf/csf.pignore | sha256sum; systemctl show postgresql -p MainPID; psql --version; ls /etc/ld.so.conf.d /etc/alternatives | sha256sum; rpm -qa | sort | grep -i postgres')
  check 'the firewall and the other PostgreSQL are as they were' is "$after" "$before"
  check 'the answer yes: the old database can be reached' says 'certificate fine' answering yes
  check 'only the port for going out was added' is "$(on diff /etc/csf/csf.conf.before-bedo-db /etc/csf/csf.conf || true)" $'4c4\n< TCP_OUT = "20,21,22,25,53,80,443,2086:2096"\n---\n> TCP_OUT = "20,21,22,25,53,80,443,2086:2096,5432"'
  check 'and the name for the watcher' is "$(on diff /etc/csf/csf.pignore.before-bedo-db /etc/csf/csf.pignore || true)" $'1a2\n> user:bedo-db'
  check 'it does not ask again' is "$([[ $(answering yes) == *'Type yes'* ]] && echo asks || echo quiet)" quiet
  let_in
  check 'a copy is complete next to the other PostgreSQL' says 'COMPLETE' on bedo-copy now
  check 'whose database is as it was' is "$(on runuser -u postgres -- psql -qAtc 'select count(*) from customers')" 1000
}

part_eight() { # the same on release 8, where root also has a strict umask
  server 8
  MASK=077
  check 'the installer finishes' install_it
  check 'the old database can be reached' says 'certificate fine' install_it
  let_in
  check 'the first copy is complete' says 'COMPLETE' on bedo-copy now
}

part_ten() { # the same on release 10
  server 10
  check 'the installer finishes' install_it
  check 'the old database can be reached' says 'certificate fine' install_it
  let_in
  check 'the first copy is complete' says 'COMPLETE' on bedo-copy now
}

# --- all of it ---------------------------------------------------------------------------------------------------------

if [ "${1:-}" = part ]; then
  PART=$2
  "part_$PART"
  exit
fi

parts=("$@")
[ $# -gt 0 ] || parts=(copies cuts care eight ten)
clean_up() {
  [ -n "${BEDO_TEST_KEEP:-}" ] || docker ps -aq --filter "name=^$RUN-" | xargs -r docker rm -f > /dev/null 2>&1 || true
}
trap clean_up EXIT

# The old database: PostgreSQL 17 with a certificate, the project's migrations and about as many rows as the live one.
(
  cd "$WORK"
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Test Root' -keyout ca.key -out ca.crt
  openssl req -newkey rsa:2048 -nodes -subj '/CN=old.example.test' -keyout old.key -out old.csr
  openssl x509 -req -in old.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile <(echo 'subjectAltName=DNS:old.example.test') -out old.crt
  mkdir -m 700 gpg
  gpg --homedir gpg --batch --passphrase '' --quick-gen-key 'Somebody Else <else@example.test>' rsa2048 sign never
  gpg --homedir gpg --armor --export > other-key.asc
) > "$WORK/tls.log" 2>&1
docker run -d --name "$RUN-old" -e POSTGRES_PASSWORD=postgres -p 127.0.0.1::5432 postgres:17 -c max_connections=200 -c log_connections=on > /dev/null
for _ in $(seq 1 200); do docker exec "$RUN-old" pg_isready -q -h 127.0.0.1 -U postgres && break; nap 0.2; done
docker cp -q "$WORK/old.crt" "$RUN-old:/var/lib/postgresql/old.crt"
docker cp -q "$WORK/old.key" "$RUN-old:/var/lib/postgresql/old.key"
docker exec "$RUN-old" bash -c "chown postgres:postgres /var/lib/postgresql/old.*; chmod 600 /var/lib/postgresql/old.key
  psql -U postgres -qAt -c \"alter system set ssl_cert_file = '/var/lib/postgresql/old.crt'\" -c \"alter system set ssl_key_file = '/var/lib/postgresql/old.key'\" -c 'alter system set ssl = on' -c 'select pg_reload_conf()' -c 'create database old'" > /dev/null
docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$RUN-old" > "$WORK/old.address"
DATABASE_URL="postgresql://postgres:postgres@$(docker port "$RUN-old" 5432 | head -n 1)/old" node "$ROOT/packages/db/dist/cli.js" migrate > "$WORK/migrate.log"
docker exec -i "$RUN-old" psql -U postgres -X -q -d old < "$HERE/old-database.sql"

running=()
for name in "${parts[@]}"; do
  bash "$HERE/run.sh" part "$name" 2>&1 &
  running+=($!)
done
for one in "${running[@]}"; do wait "$one" || touch "$WORK/failed"; done
if [ -e "$WORK/failed" ]; then echo "Something is NOT ok. The files are in $WORK"; exit 1; fi
echo 'Everything is ok.'
