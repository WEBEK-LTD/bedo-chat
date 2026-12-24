#!/bin/bash
# The Bedo Family site on this server (D-76): a database of its own, the program that answers what the website and the apps
# ask, and the way from the website to it. When this is done, all of it runs beside the live site, which goes on as before.
# The move itself is a command of its own, on the day that the owner chooses: bedo-live move.
#
#   bash install.sh     as root (WHM -> Terminal), on a server that has the copies already (../install.sh) and is connected
#                       with the Admin Dashboard. It can run again at any time: what is there stays, and the site goes on
#                       meanwhile, also when it works on this server. When it is down here, this puts right what is broken.
#
# On the way it asks for two things, once: a Super Admin's yes in the dashboard, with which the site's keys come here, and
# the owner's yes at Cloudflare, through which the website reaches this server. No port is opened.
#
# Everything lives in folders of its own (/opt/bedo-live, /etc/bedo-live, /var/lib/bedo-live). cPanel and the websites are
# not touched. The copies stay as they are, and their program gets its newest version: from the move on it copies this
# server's database. To take all of this away again: bedo-live remove.
set -Eeuo pipefail
trap 'echo "STOPPED in line $LINENO: $BASH_COMMAND" >&2' ERR
umask 022 # some servers give root a stricter one, and then the users that work here could not open their own programs

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy/server/live/common.sh
. "$HERE/common.sh"
SOURCE=$(cd "$HERE/../../.." && pwd) TOOLS=$SOURCE/deploy/server/api WORKSHOP=$PROGRAM/.new
# shellcheck source=deploy/server/api/program.sh
. "$TOOLS/program.sh"
cd /

COPIES=/opt/bedo-db
old_database() { # old_database <sql>: asks the database that the site works with now, as the copies do
  runuser -u bedo-db -- env LD_LIBRARY_PATH="$COPIES/pgsql/lib" LC_ALL=C.UTF-8 "$COPIES/pgsql/bin/psql" -X -qAt -v ON_ERROR_STOP=1 -c "$1" \
    "host=$OLD_HOST port=$OLD_PORT dbname=$OLD_DATABASE user=$OLD_USER passfile=/etc/bedo-db/old-database.pass sslmode=verify-full sslrootcert=/etc/bedo-db/old-database.crt connect_timeout=20"
}

# --- 1. this server ----------------------------------------------------------------------------------------------------

step '1/8 Looking at this server'
[ "$(id -u)" = 0 ] || stop 'run this as root (WHM -> Terminal).'
source_is_here
[ -x "$COPIES/bin/bedo-copy" ] && [ -r /etc/bedo-db/copy.conf ] || stop 'the copies of the database have to be on this server first (Admin Dashboard -> Server copies -> Connect a server).'
settings
LINK_HOST=${BEDO_LINK_HOST:-${LINK_HOST:-api.$SITE_HOST}}
SOURCE_AT=${BEDO_SOURCE_AT:-$SOURCE_AT}
[ -s /etc/bedo-db/site.token ] || stop 'this server has to be connected with the Admin Dashboard first (Server copies -> Connect a server).'
COPY=$(awk -F '\t' '$2 == "complete" { name = $3 } END { print name }' "$FILES/history.tsv" 2> /dev/null || true)
[[ $COPY =~ ^bedo_[0-9]{8}_[0-9]{6}$ ]] || stop 'there is no complete copy here yet. Take one first: bedo-copy now'

# How this server's database stands (common.sh), if there is one: "open" when the site works with it.
STAND=none
[ -z "$DATA" ] || [ ! -s "$DATA/data/PG_VERSION" ] || STAND=$(stand_here 2> /dev/null) || STAND=unknown
if [ "$STAND" != none ] && [ "$STAND" != unknown ]; then
  for version in $(own bedo -c 'select version from app_meta.schema_migrations order by 1 desc'); do
    compgen -G "$SOURCE/supabase/migrations/${version}_*.sql" > /dev/null ||
      stop "this source is older than what works here: it does not know the update $version of the database. Put the word main in the place of the commit in the line, and run it again."
  done
fi
WANTED_MB=${BEDO_WANTED_MB:-5000}
if [ -z "$DATA" ]; then
  for place in /var/lib /home; do # never /opt: bedo-db owns this folder, and root runs the programs in /opt/bedo-live
    if [ -d "$place" ] && [ "$(free_mb "$place")" -ge "$WANTED_MB" ]; then DATA=$place/bedo-live; break; fi
  done
  [ -n "$DATA" ] || stop "not enough free space: $WANTED_MB MB are needed in /var/lib or /home."
fi
for place in /opt /var; do [ "$(free_mb "$place")" -ge 1500 ] || stop "less than 1500 MB are free in $place."; done
echo "  $(nproc) cores, $(awk '/^MemTotal/ { printf "%.0f", $2 / 1048576 }' /proc/meminfo) GB of memory. The database goes to $DATA."

right_time || stop 'the clock has to be right first.'
ANSWERS=''
[[ $(ask_site /api/health/ready || true) != *'"status":"ok"'* ]] || ANSWERS=yes
if [ "$STAND" = none ] || [ "$STAND" = closed ]; then
  [ -z "$(find "$FILES/refused" -mmin -10 2> /dev/null)" ] || stop 'the old database refused this server a moment ago. Try again in ten minutes.'
  if ! said=$(old_database "select state, coalesce(as_of > now() - interval '15 minutes', false) from bedo_move.state()" 2>&1); then
    [[ $said != *FATAL* ]] || runuser -u bedo-db -- touch "$FILES/refused"
    [[ $said != *bedo_move*'does not exist'* ]] || stop 'the old database is not prepared for the move yet: docs/owner-sql/site-move-functions.sql has to be run there first.'
    stop "the old database could not be asked: ${said##*$'\n'}"
  fi
  if [[ $said == 'open|'* ]]; then # the site works with it, and nothing on this server can be the reason when it is down
    [ -n "$ANSWERS" ] || stop "https://$SITE_HOST does not answer this server."
    echo '  The old database is ready for the move'
  elif [ "$STAND" = none ]; then # and this server has never had the site
    [ "$said" != 'closed|f' ] || stop 'the old database is closed, and no server brings it up to date. To open it for the site, run this in the SQL Editor of Supabase: select bedo_move.open();'
    stop 'the site works on another server, or is on its way there. Nothing was changed here.'
  fi
fi
if [ -n "$ANSWERS" ]; then
  echo "  $SITE_HOST answers"
else
  echo "  $SITE_HOST does not answer at this moment. That can come from this server, so everything here is put right now."
fi
way=$(milliseconds_to region1.v2.argotunnel.com 7844) || stop 'Cloudflare cannot be reached from this server. A firewall has to let it out on port 7844 (nothing is opened for the outside).'
echo "  Cloudflare is $way ms away"

install -d -m 0755 "$PROGRAM" "$PROGRAM"/{bin,share,node,releases}
only_one_or_stop
rm -rf "$WORKSHOP"
install -d -m 0755 "$WORKSHOP"
trap 'rm -rf "$WORKSHOP"' EXIT

# --- 2. to 4. the programs ---------------------------------------------------------------------------------------------

step "2/8 Node.js $NODE, from nodejs.org"
bring_node
step '3/8 The program, made here from its source'
bring_program
step "4/8 cloudflared $CLOUDFLARED, from Cloudflare, for the way from the website to this server"
bring_cloudflared

# --- 5. users, folders and settings ------------------------------------------------------------------------------------

step '5/8 System users, folders and settings of its own'
id bedo-live > /dev/null 2>&1 || useradd --system --user-group --home-dir "$PROGRAM" --no-create-home --shell /sbin/nologin --comment 'Bedo Family site' bedo-live
id bedo-link > /dev/null 2>&1 || useradd --system --user-group --home-dir "$PROGRAM" --no-create-home --shell /sbin/nologin --comment 'Bedo Family link' bedo-link
install -d -m 0755 "$CONFIG"
install -d -o bedo-db -g bedo-db -m 0700 "$DATA"
runuser -u bedo-db -- mkdir -p -m 0700 "$DATA/kept"
install -m 0755 "$HERE/bedo-live" "$PROGRAM/bin/"
install -m 0755 "$HERE/wait-until-ready" "$HERE/pg_dump" "$TOOLS/build.sh" "$PROGRAM/share/"
install -m 0644 "$HERE/common.sh" "$HERE/update.sh" "$TOOLS/program.sh" "$PROGRAM/share/"
ln -sfn "$PROGRAM/bin/bedo-live" /usr/local/bin/bedo-live
exec 8< "$FILES/copy.lock"
flock -w 5 8 || { echo '  A copy is being taken. This goes on when it is done.' && flock -w 7200 8; } || stop 'a copy is still being taken. Try again later.'
install -m 0755 "$HERE/../bedo-copy" "$COPIES/bin/"
install -m 0644 "$HERE"/../{compare,counters,read-site,list-files}.sql "$COPIES/share/"
rm -f "$COPIES/share/read-old.sql" # of an earlier version
exec 8<&-
fill() { sed -e "s|@DATA@|$DATA|g" -e "s|@COPIES@|$FILES|g" "$1"; }
fill "$HERE/postgresql.conf" | install -m 0644 /dev/stdin "$CONFIG/postgresql.conf"
install -m 0644 "$HERE/pg_hba.conf" "$HERE/pg_ident.conf" "$CONFIG/"
printf '%s\n' '# Written by install.sh.' "DATA=$DATA" "LINK_HOST=$LINK_HOST" "SOURCE_AT=$SOURCE_AT" | install -m 0644 /dev/stdin "$CONFIG/live.conf"
# How the site's program works here. What it needs from the site itself is in keys.json, and only the program can read that.
printf '%s\n' NODE_ENV=production LOG_LEVEL=warn 'DATABASE_URL=postgresql://bedo_api@%2Frun%2Fbedo-live-db/bedo' DATABASE_POOL_MAX=20 \
  "BEDO_KEYS_FILE=$CONFIG/keys.json" "BEDO_STATE_FILE=$KEEPER/state" "BEDO_UPDATES_FILE=$UPDATES" "BEDO_SITE=https://$SITE_HOST" "BEDO_SITE_ADDRESS=$SITE_ADDRESS" \
  NODE_EXTRA_CA_CERTS=/etc/pki/tls/certs/ca-bundle.crt | install -m 0644 /dev/stdin "$CONFIG/program.env"
# How the two databases are kept equal, and how the site moves between them.
printf '%s\n' "BEDO_SITE=https://$SITE_HOST" "BEDO_SITE_ADDRESS=$SITE_ADDRESS" "BEDO_OLD=postgresql://$OLD_USER@$OLD_HOST:$OLD_PORT/$OLD_DATABASE" \
  BEDO_OLD_PASS=/etc/bedo-db/old-database.pass BEDO_OLD_CA=/etc/bedo-db/old-database.crt "BEDO_REFUSED=$FILES/refused" \
  'BEDO_OWN=postgresql://bedo_copy@%2Frun%2Fbedo-live-db/bedo' "BEDO_KEPT=$DATA/kept" "BEDO_COMPARE_SQL=$CURRENT/sql/compare.sql" \
  "BEDO_MIGRATIONS=$PROGRAM/migrations" "BEDO_STATE_FOLDER=$KEEPER" "BEDO_PG_DUMP=$PROGRAM/share/pg_dump" \
  NODE_EXTRA_CA_CERTS=/etc/pki/tls/certs/ca-bundle.crt | install -m 0644 /dev/stdin "$CONFIG/keeper.env"
for unit in bedo-live{.socket,@.service,-db.service,-link@.service,-keep.service,-keep.timer,-keeper@.service,-update.service,-update.timer}; do
  fill "$HERE/$unit" | install -m 0644 /dev/stdin "/etc/systemd/system/$unit"
done
! command -v restorecon > /dev/null || restorecon -R "$PROGRAM" "$CONFIG" "$DATA" /etc/systemd/system/bedo-live* 2> /dev/null || true
systemctl daemon-reload
[ -e "$CURRENT" ] || point_to "$RELEASE"
echo "  bedo-live and bedo-link, $PROGRAM, $CONFIG, $DATA"

# --- 6. and 7. what others have to allow -------------------------------------------------------------------------------

later() { trap - ERR; printf 'To go on from here, run the installer again. What is here already is not made again.\n' >&2; exit 1; }
step "6/8 The site's keys"
if [ -s "$CONFIG/keys.json" ]; then echo '  already here'; else "$PROGRAM/bin/bedo-live" keys || later; fi
step "7/8 The way from the website to this server ($LINK_HOST, through Cloudflare)"
if [ -s "$CONFIG/link.json" ] && [ -s "$CONFIG/link.yml" ]; then echo '  already here'; else "$PROGRAM/bin/bedo-live" link || later; fi

# --- 8. the database, and everything starts ----------------------------------------------------------------------------

step '8/8 The database, and everything starts'
takes_settings() { # the database reads its settings again. Does it have all of them then? Some it takes only when it starts
  local loaded _
  loaded=$(own postgres -c 'select pg_conf_load_time()')
  systemctl reload bedo-live-db.service
  for _ in $(seq 50); do
    [ "$(own postgres -c 'select pg_conf_load_time()')" = "$loaded" ] || break
    sleep 0.1
  done
  [ "$(own postgres -c 'select count(*) from pg_settings where pending_restart')" = 0 ]
}
RESTART='' # whether it has to start again for what is new
if ! diff -rq "$COPIES/pgsql" "$PROGRAM/pgsql" > /dev/null 2>&1; then # another PostgreSQL, or something of it is broken
  cp -a "$COPIES/pgsql" "$WORKSHOP/pgsql"
  sync -f "$WORKSHOP/pgsql"
  RESTART=yes
fi
! systemctl is-active --quiet bedo-live-db.service || takes_settings || RESTART=yes
if [ "$STAND" = open ] && [ -n "$RESTART" ]; then
  echo '  Its database has to start again for what is new. The site stands still for a few seconds then.'
  if ! says_yes 'Do that now?'; then
    echo '  Left for the next time that this installer runs.'
    rm -rf "$WORKSHOP/pgsql"
    RESTART=''
  fi
fi
while_nothing_moves
if [ -e "$WORKSHOP/pgsql" ]; then
  [ ! -e "$PROGRAM/pgsql" ] || mv "$PROGRAM/pgsql" "$WORKSHOP/pgsql.before"
  mv "$WORKSHOP/pgsql" "$PROGRAM/pgsql"
fi
if [ ! -s "$DATA/data/PG_VERSION" ]; then
  [ ! -e "$DATA/data" ] || [ -z "$(ls -A "$DATA/data")" ] || stop "$DATA/data is not empty, and it is not a database."
  rm -rf "$DATA/data" "$DATA/data.new"
  as_owner "$PROGRAM/pgsql/bin/initdb" -D "$DATA/data.new" -U postgres --encoding=UTF8 --locale=C.UTF-8 --locale-provider=icu \
    --icu-locale=en-US --data-checksums --auth=peer > /dev/null
  as_owner rm -f "$DATA"/data.new/{postgresql,pg_hba,pg_ident}.conf # the ones in $CONFIG are used
  as_owner mv "$DATA/data.new" "$DATA/data"
fi
[ "$(cat "$DATA/data/PG_VERSION")" = 17 ] || stop "$DATA/data belongs to another version of PostgreSQL."
systemctl enable --quiet bedo-live-db.service
if [ -n "$RESTART" ]; then systemctl restart bedo-live-db.service; else systemctl start bedo-live-db.service; fi ||
  { journalctl -u bedo-live-db.service -n 20 --no-pager >&2; stop 'the database did not start; the lines above say why.'; }
# The users of the old database, without passwords: only this server's own system users get in (pg_ident.conf). The site's
# user has none of the site's rights (it is not in bedo_runtime), and so this database is closed until the site moves here.
own postgres > /dev/null << 'SQL'
do $$ begin
  if not exists (select from pg_roles where rolname = 'bedo_runtime') then create role bedo_runtime nologin; end if;
  if not exists (select from pg_roles where rolname = 'bedo_api') then
    create role bedo_api login;
    alter role bedo_api set statement_timeout = '15s';
    alter role bedo_api set idle_in_transaction_session_timeout = '30s';
  end if;
  if not exists (select from pg_roles where rolname = 'bedo_copy') then
    create role bedo_copy login bypassrls;
    grant pg_read_all_data to bedo_copy;
    alter role bedo_copy set default_transaction_read_only = on;
  end if;
end $$;
SQL
echo "  PostgreSQL $(own postgres -c 'show server_version' | cut -d ' ' -f 1) runs, without a network port"
if [ "$(stand_here)" = none ]; then # from the newest copy. What came since then it gets from the old database
  own postgres -c 'drop database if exists bedo_new with (force)' \
    -c "create database bedo_new template template0 encoding 'UTF8' locale 'C.UTF-8' locale_provider icu icu_locale 'en-US'"
  own bedo_new -c 'create schema extensions' -c 'grant usage on schema extensions to bedo_runtime'
  runuser -u bedo-db -- env LD_LIBRARY_PATH="$COPIES/pgsql/lib" "$COPIES/pgsql/bin/psql" -X -qAt -h /run/bedo-db -U postgres -d "$COPY" \
    -c "select e.extname from pg_extension e join pg_namespace n on n.oid = e.extnamespace where n.nspname = 'extensions' order by 1" |
    while read -r extension; do own bedo_new -c "create extension \"$extension\" with schema extensions" < /dev/null; done
  as_owner "$PROGRAM/pgsql/bin/pg_restore" --exit-on-error --single-transaction -h /run/bedo-live-db -U postgres -d bedo_new "$FILES/copies/$COPY.dump"
  own bedo_new -f "$RELEASE/sql/site-move-functions.sql" > /dev/null
  own bedo_new -c analyze
  own postgres -c 'alter database bedo_new rename to bedo'
  echo "  Filled with the copy of ${COPY:5:4}-${COPY:9:2}-${COPY:11:2} ${COPY:14:2}:${COPY:16:2} UTC"
fi
go_on

systemctl enable --quiet bedo-live.socket "${PROGRAMS[@]}" "${LINKS[@]}" bedo-live-keep.timer bedo-live-update.timer
systemctl start bedo-live.socket
rm -f "$UPDATES" # nobody has said yet which version this one is. The next look for a newer one finds that out
put_in_place
keep_two_releases
if systemctl start bedo-live-keep.service; then
  echo '  The two databases are kept equal from now on'
else
  journalctl -u bedo-live-keep.service -n 5 --no-pager -o cat >&2
  works_here || stop 'this server could not get what is new from the old database; the lines above say why. Run the installer again later.'
  echo '  The old database did not get what is new; the lines above say why. The site works here, and this is tried again every minute.'
fi
systemctl start bedo-live-keep.timer bedo-live-update.timer
one_by_one "${LINKS[@]}" || { journalctl -u "${LINKS[0]}" -n 10 --no-pager -o cat >&2; stop 'Cloudflare was not reached; the lines above say why. Run the installer again later.'; }
echo '  The way from the website is there, twice'
rm -rf "$WORKSHOP"

echo
"$PROGRAM/bin/bedo-live" status
if ! "$PROGRAM/bin/bedo-live" check; then
  printf '\nEverything is in its place, but the check found something that is not right yet. The site goes on as before.\nTo look again: bedo-live check\n'
  exit 1
fi
! works_here || { printf '\nThe site works here, and everything is up to date.\n'; exit; }
cat << 'END'

READY. The site can move to this server whenever you like. Nothing has moved yet: it goes on as before, and this server's
database gets what is new by itself.

  bedo-live move      moves the site. It asks before it begins
  bedo-live status    shows how things are
END
