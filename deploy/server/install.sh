#!/bin/bash
# Bedo Family on this server: a PostgreSQL database of its own, and complete, checked copies of the site's database in it.
#
#   bash install.sh     as root (WHM -> Terminal). It can run again at any time: it brings the programs up to date and
#                       keeps the copies, the settings and this server's key. The line that the Admin Dashboard shows
#                       (Server copies -> Connect a server) gives it a one-time code too (BEDO_CODE), and then it also
#                       connects this server.
#
# Everything lives in folders of its own (/opt/bedo-db, /etc/bedo-db, /var/lib/bedo-db) and works as a system user of its
# own, and the database has no network port. cPanel, the websites, MySQL and any other PostgreSQL are not touched. The
# only thing it asks about is the CSF firewall, when this server has it. README.md says how to remove everything again.
set -Eeuo pipefail
trap 'echo "STOPPED in line $LINENO: $BASH_COMMAND" >&2' ERR
umask 022 # some servers give root a stricter one, and then bedo-db could not open its own programs

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PROGRAM=/opt/bedo-db
CONFIG=/etc/bedo-db
PACKAGES=https://download.postgresql.org/pub/repos/yum/17/redhat

stop() { trap - ERR; printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }
step() { printf '\n%s\n' "$*"; }
says_yes() { # says_yes <question>: only yes or no is an answer. Nobody at the keyboard: no
  local answer
  [ -t 0 ] || return 1
  while read -r -p "  $1 Type yes or no: " answer; do
    # Only its letters count: what is pasted can bring marks along that nobody sees.
    answer=${answer//[^[:alpha:]]/}
    case ${answer,,} in
      y | yes) return 0 ;;
      n | no) return 1 ;;
    esac
    echo '  That was neither yes nor no. Type one of the two words and press Enter.'
  done
  return 1
}
free_mb() { df -Pm "$1" | awk 'NR == 2 { print $4 }'; }
download() { curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --connect-timeout 20 "$@"; }
as_bedo() { runuser -u bedo-db -- env LD_LIBRARY_PATH="$PROGRAM/pgsql/lib" LC_ALL=C.UTF-8 "$@"; }
here() { as_bedo "$PROGRAM/pgsql/bin/psql" -X -qAt -v ON_ERROR_STOP=1 -h /run/bedo-db -U postgres -d postgres "$@"; }

newest_build() { # newest_build <release> <minor release>: from a folder's listing, the newest PostgreSQL 17 built for this system
  grep -oE 'postgresql17-server-17\.[0-9]+-[0-9]+PGDG\.rhel[0-9]+(\.[0-9]+)?\.x86_64\.rpm' | sort -u |
    sed -E 's/^postgresql17-server-(.*)\.x86_64\.rpm$/\1/' |
    awk -v major="$1" -v minor="$2" '{ split($0, name, "[.]rhel"); split(name[2], made, "."); if (made[1] == major && made[2] + 0 <= minor + 0) print }' |
    sort -V | tail -n 1
}

missing_libraries() { # missing_libraries <folder of PostgreSQL>: what the programs need and this system does not have
  LD_LIBRARY_PATH=$1/lib ldd "$1"/bin/{postgres,initdb,psql,pg_dump,pg_restore} "$1"/lib/{pgcrypto,citext,pg_trgm,uuid-ossp,plpgsql,dict_snowball}.so 2> /dev/null |
    awk '/not found/ && $1 !~ /:$/ { print $1 }' | sort -u
}

milliseconds_to() { # milliseconds_to <host> <port>: how long a connection takes; nothing when there is none
  local before after
  before=$(date +%s%N)
  # shellcheck disable=SC2016 # the inner shell fills these in
  timeout 8 bash -c 'exec 3<> "/dev/tcp/$0/$1"' "$1" "$2" 2> /dev/null || return 1
  after=$(date +%s%N)
  echo $(((after - before) / 1000000))
}

# --- 1. this server ----------------------------------------------------------------------------------------------------

step '1/6 Looking at this server'
[ "$(id -u)" = 0 ] || stop 'run this as root (WHM -> Terminal).'
[ -r /etc/os-release ] || stop 'this system does not say what it is (/etc/os-release).'
# shellcheck source=/dev/null
. /etc/os-release
SYSTEM=${PRETTY_NAME:-unknown}
MAJOR=${PLATFORM_ID:-$(rpm -E 'platform:el%{?rhel}' 2> /dev/null || true)}
MAJOR=${MAJOR#platform:el}
case "$(uname -m) $MAJOR" in
  'x86_64 8' | 'x86_64 9' | 'x86_64 10') ;;
  *) stop "this is $SYSTEM on $(uname -m). The installer knows CloudLinux, AlmaLinux, Rocky Linux and Red Hat 8, 9 and 10 on x86_64." ;;
esac
MINOR=99
case ${VERSION_ID:-} in "$MAJOR".*) MINOR=${VERSION_ID#*.} ;; esac
[ -d /run/systemd/system ] || stop 'this system is not run by systemd.'

# What an earlier run of this installer decided stays.
FILES='' OLD_HOST='' OLD_PORT='' OLD_DATABASE='' OLD_USER='' KEEP_DAYS='' SITE_HOST='' SITE_ADDRESS=''
# shellcheck source=/dev/null
[ ! -f "$CONFIG/copy.conf" ] || . "$CONFIG/copy.conf"
OLD_HOST=${BEDO_OLD_HOST:-${OLD_HOST:-aws-0-ap-southeast-2.pooler.supabase.com}}
OLD_PORT=${BEDO_OLD_PORT:-${OLD_PORT:-5432}}
OLD_DATABASE=${BEDO_OLD_DATABASE:-${OLD_DATABASE:-postgres}}
OLD_USER=${BEDO_OLD_USER:-${OLD_USER:-bedo_copy.cspnnzoyuyxjiyhwzgqj}}
KEEP_DAYS=${BEDO_KEEP_DAYS:-${KEEP_DAYS:-90}}
SITE_HOST=${BEDO_SITE_HOST:-${SITE_HOST:-bedochat.com}}
SITE_ADDRESS=${BEDO_SITE_ADDRESS:-${SITE_ADDRESS:-75.2.60.5}}
WANTED_MB=${BEDO_WANTED_MB:-5000}
if [ -z "$FILES" ]; then
  for place in /var/lib /home; do # never /opt: bedo-db owns this folder, and root runs the programs in /opt/bedo-db
    if [ -d "$place" ] && [ "$(free_mb "$place")" -ge "$WANTED_MB" ]; then FILES=$place/bedo-db; break; fi
  done
  [ -n "$FILES" ] || stop "not enough free space: $WANTED_MB MB are needed in /var/lib or /home."
elif [ -e "$FILES/copy.lock" ]; then
  # Held to the end of this installer, so that no copy begins meanwhile. Asking the site takes it too, for a moment.
  exec 8< "$FILES/copy.lock"
  flock -w 45 8 || stop 'a copy is being taken right now. Run this again in a few minutes.'
fi
[ "$(free_mb /opt)" -ge 300 ] || stop 'less than 300 MB are free in /opt.'
echo "  $SYSTEM, $(nproc) cores, $(awk '/^MemTotal/ { printf "%.0f", $2 / 1048576 }' /proc/meminfo) GB of memory. The database goes to $FILES."

for tool in curl openssl cpio rpm2cpio rpmkeys runuser flock find diff; do
  command -v "$tool" > /dev/null && continue
  case $tool in
    rpm2cpio | rpmkeys) package=rpm ;; runuser | flock) package=util-linux ;; find) package=findutils ;; diff) package=diffutils ;;
    *) package=$tool ;;
  esac
  echo "  Installing $package from the system's own packages"
  dnf -y -q install "$package" > /dev/null
done

# --- 2. PostgreSQL -----------------------------------------------------------------------------------------------------

step '2/6 PostgreSQL 17, from postgresql.org, into a folder of its own'
WORKSHOP=$PROGRAM/.new
rm -rf "$WORKSHOP"
mkdir -p "$WORKSHOP/keys"
trap 'rm -rf "$WORKSHOP"' EXIT
BUILD='' FOLDER=''
for FOLDER in "rhel-$MAJOR-x86_64" "rhel-$MAJOR.$MINOR-x86_64"; do
  BUILD=$({ download "$PACKAGES/$FOLDER/" || true; } | newest_build "$MAJOR" "$MINOR" || true)
  [ -z "$BUILD" ] || break
done
[ -n "$BUILD" ] || stop 'download.postgresql.org shows no PostgreSQL 17 for this system. Is this server allowed to open https pages?'
if [ "$(cat "$PROGRAM/pgsql/build" 2> /dev/null)" = "$BUILD" ]; then
  echo "  ${BUILD%%-*} is already here"
else
  rpmkeys --dbpath "$WORKSHOP/keys" --import "$HERE/postgresql-signing-key.asc"
  for part in postgresql17-libs postgresql17 postgresql17-server postgresql17-contrib; do
    download -o "$WORKSHOP/$part.rpm" "$PACKAGES/$FOLDER/$part-$BUILD.x86_64.rpm"
    # Only packages signed by the PostgreSQL project's own key are opened.
    signed=$(rpmkeys --dbpath "$WORKSHOP/keys" --checksig "$WORKSHOP/$part.rpm" 2>&1 || true)
    [[ $signed == *': digests signatures OK' ]] ||
      stop "$part does not carry the signature of the PostgreSQL project. Nothing of it was used."
    (cd "$WORKSHOP" && rpm2cpio "$part.rpm" | cpio -idm --quiet './usr/pgsql-17/*')
  done
  mv "$WORKSHOP/usr/pgsql-17" "$WORKSHOP/pgsql"
  rm -rf "$WORKSHOP/pgsql/share/doc" "$WORKSHOP/pgsql/share/man"
  chown -R root:root "$WORKSHOP/pgsql"
  mapfile -t missing < <(missing_libraries "$WORKSHOP/pgsql")
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "  Installing ${missing[*]} from the system's own packages"
    dnf -y -q install "${missing[@]/%/()(64bit)}" > /dev/null
  fi
  LD_LIBRARY_PATH=$WORKSHOP/pgsql/lib "$WORKSHOP/pgsql/bin/postgres" --version > "$WORKSHOP/version" ||
    stop 'this PostgreSQL does not run on this system.'
  echo "$BUILD" > "$WORKSHOP/pgsql/build"
  systemctl stop bedo-db.service 2> /dev/null || true
  rm -rf "$PROGRAM/pgsql"
  mv "$WORKSHOP/pgsql" "$PROGRAM/pgsql"
  echo "  $(cut -d ' ' -f 3 "$WORKSHOP/version"), signed by the PostgreSQL project"
fi

# --- 3. user, folders and settings -------------------------------------------------------------------------------------

step '3/6 A system user, folders and settings of its own'
id bedo-db > /dev/null 2>&1 || useradd --system --user-group --home-dir "$FILES" --no-create-home --shell /sbin/nologin --comment 'Bedo Family database' bedo-db
install -d -o root -g bedo-db -m 0750 "$CONFIG"
install -d -o bedo-db -g bedo-db -m 0700 "$FILES"
# As this user itself, so that root never follows a link that somebody put in there.
as_bedo sh -c 'umask 077 && cd "$0" && mkdir -p copies files work && touch copy.log' "$FILES"
install -d -m 0755 "$PROGRAM/bin" "$PROGRAM/share"
install -m 0755 "$HERE/bedo-copy" "$PROGRAM/bin/bedo-copy"
install -m 0644 "$HERE"/{compare,counters,read-site,list-files}.sql "$PROGRAM/share/"
rm -f "$PROGRAM/share/read-old.sql" # of an earlier version
ln -sfn "$PROGRAM/bin/bedo-copy" /usr/local/bin/bedo-copy
install -o root -g bedo-db -m 0640 "$HERE/pg_hba.conf" "$HERE/pg_ident.conf" "$CONFIG/"
install -o root -g bedo-db -m 0640 "${BEDO_OLD_CA:-$HERE/supabase-root-2021.crt}" "$CONFIG/old-database.crt"
sed "s|@FILES@|$FILES|" "$HERE/postgresql.conf" | install -o root -g bedo-db -m 0640 /dev/stdin "$CONFIG/postgresql.conf"
printf '%s\n' '# Written by install.sh. The old database is only read.' "FILES=$FILES" "OLD_HOST=$OLD_HOST" "OLD_PORT=$OLD_PORT" \
  "OLD_DATABASE=$OLD_DATABASE" "OLD_USER=$OLD_USER" "KEEP_DAYS=$KEEP_DAYS" "SITE_HOST=$SITE_HOST" "SITE_ADDRESS=$SITE_ADDRESS" |
  install -o root -g bedo-db -m 0640 /dev/stdin "$CONFIG/copy.conf"
install -m 0644 "$HERE/bedo-db.service" "$HERE/bedo-copy.service" "$HERE/bedo-copy.timer" "$HERE/bedo-ask.service" /etc/systemd/system/
! command -v restorecon > /dev/null || restorecon -R "$PROGRAM" "$CONFIG" "$FILES" /etc/systemd/system/bedo-* 2> /dev/null || true
systemctl daemon-reload
echo "  bedo-db, $PROGRAM, $CONFIG, $FILES"

# --- 4. the database ---------------------------------------------------------------------------------------------------

step '4/6 The new database'
if [ ! -s "$FILES/data/PG_VERSION" ]; then
  [ ! -e "$FILES/data" ] || [ -z "$(ls -A "$FILES/data")" ] || stop "$FILES/data is not empty, and it is not a database."
  rm -rf "$FILES/data" "$FILES/data.new"
  as_bedo "$PROGRAM/pgsql/bin/initdb" -D "$FILES/data.new" -U postgres --encoding=UTF8 --locale=C.UTF-8 --locale-provider=icu \
    --icu-locale=en-US --data-checksums --auth=peer > /dev/null
  as_bedo rm -f "$FILES"/data.new/{postgresql,pg_hba,pg_ident}.conf # the ones in $CONFIG are used
  as_bedo mv "$FILES/data.new" "$FILES/data"
fi
[ "$(cat "$FILES/data/PG_VERSION")" = 17 ] || stop "$FILES/data belongs to another version of PostgreSQL."
systemctl enable --quiet bedo-db.service
systemctl restart bedo-db.service || { journalctl -u bedo-db.service -n 20 --no-pager >&2; stop 'the database did not start; the lines above say why.'; }
# The site's two roles, as in the old database. Nobody can sign in with them yet.
here > /dev/null << 'SQL'
do $$ begin
  if not exists (select from pg_roles where rolname = 'bedo_runtime') then create role bedo_runtime nologin; end if;
  if not exists (select from pg_roles where rolname = 'bedo_api') then
    create role bedo_api nologin in role bedo_runtime;
    alter role bedo_api set statement_timeout = '15s';
    alter role bedo_api set idle_in_transaction_session_timeout = '30s';
  end if;
end $$;
SQL
echo "  PostgreSQL $(here -c 'show server_version' | cut -d ' ' -f 1) runs, without a network port"

# --- 5. the key for reading the old database ---------------------------------------------------------------------------

step "5/6 This server's own key for reading the old database"
if [ ! -s "$CONFIG/old-database.key" ]; then
  umask 077
  password=$(openssl rand -hex 32)
  # What the old database gets to know is only a SCRAM verifier: with it a password can be checked, but not found out.
  verifier=$(BEDO_PASSWORD=$password here << 'SQL'
\getenv password BEDO_PASSWORD
begin;
set local password_encryption = 'scram-sha-256';
create role bedo_only_for_a_moment password :'password';
select rolpassword from pg_authid where rolname = 'bedo_only_for_a_moment';
rollback;
SQL
  )
  [[ $verifier =~ ^SCRAM-SHA-256\$4096:([^$]+)\$([^:]+):(.+)$ ]] || stop 'the key could not be made.'
  digits=$(for part in "${BASH_REMATCH[@]:1:3}"; do base64 -d <<< "$part" | od -An -v -tx1; done | tr -d ' \n')
  [ "${#digits}" = 160 ] || stop 'the key could not be made.'
  printf '%s:%s:*:%s:%s\n' "$OLD_HOST" "$OLD_PORT" "$OLD_USER" "$password" | install -o bedo-db -g bedo-db -m 0600 /dev/stdin "$CONFIG/old-database.pass"
  {
    for ((line = 0; line < 4; line++)); do
      printf 'KEY %s   %s\n' "$((line + 1))" "$(sed -E 's/(.{8})/\1 /g; s/ $//' <<< "${digits:line*40:40}")"
    done
    printf 'CHECK   %s\n' "$(printf '%s' "$digits" | sha256sum | cut -c 1-8)"
  } | install -o root -g bedo-db -m 0640 /dev/stdin "$CONFIG/old-database.key"
  umask 022
  echo '  made on this server; the password stays here'
else
  echo '  already here'
fi

# --- 6. the way to the old database ------------------------------------------------------------------------------------

step '6/6 The way to the old database (this does not sign in and reads nothing)'
csf_ports_out() { sed -nE 's/^TCP_OUT = "(.*)"/\1/p' /etc/csf/csf.conf; }
port_is_open_in_csf() {
  csf_ports_out | tr -s ', ' '\n' | awk -F : -v port="$OLD_PORT" '$1 != "" && port + 0 >= $1 + 0 && port + 0 <= ($2 == "" ? $1 : $2) + 0 { found = 1 } END { exit !found }'
}
if [ -f /etc/csf/csf.conf ] && command -v csf > /dev/null; then
  wishes=()
  milliseconds_to "$OLD_HOST" "$OLD_PORT" > /dev/null || port_is_open_in_csf ||
    wishes+=("let this server open connections to the outside on port $OLD_PORT (nothing is opened for the outside)")
  [ ! -f /etc/csf/csf.pignore ] || grep -qx 'user:bedo-db' /etc/csf/csf.pignore ||
    wishes+=('tell it that the user bedo-db is known, so that it does not write e-mails about this database')
  if [ "${#wishes[@]}" -gt 0 ]; then
    echo '  This server has the CSF firewall. It has to:'
    printf '    - %s\n' "${wishes[@]}"
    echo '  The files are kept as they were, with the ending .before-bedo-db'
    if says_yes 'Do that now?'; then
      if ! port_is_open_in_csf && [[ ${wishes[0]} == *"port $OLD_PORT"* ]]; then
        cp -an /etc/csf/csf.conf /etc/csf/csf.conf.before-bedo-db
        sed -i -E "s/^TCP_OUT = \"\"/TCP_OUT = \"$OLD_PORT\"/; t; s/^(TCP_OUT = \"[^\"]+)\"/\1,$OLD_PORT\"/" /etc/csf/csf.conf
      fi
      if [ -f /etc/csf/csf.pignore ] && ! grep -qx 'user:bedo-db' /etc/csf/csf.pignore; then
        cp -an /etc/csf/csf.pignore /etc/csf/csf.pignore.before-bedo-db
        printf '%s\n' 'user:bedo-db' >> /etc/csf/csf.pignore
      fi
      { csf -ra || csf -r; } > /dev/null 2>&1 8>&- || echo '  CSF did not restart; please restart it in WHM.'
      echo '  Done.'
    else
      echo '  Left as it is. Run this installer again to be asked again.'
    fi
  fi
fi
way='NOT reachable'
if took=$(milliseconds_to "$OLD_HOST" "$OLD_PORT"); then
  way="reachable in $took ms"
  greeting=$(timeout 25 openssl s_client -starttls postgres -connect "$OLD_HOST:$OLD_PORT" -servername "$OLD_HOST" -verify_hostname "$OLD_HOST" \
    -verify_return_error -CAfile "$CONFIG/old-database.crt" < /dev/null 2>&1 || true)
  if [[ $greeting == *'Verify return code: 0 (ok)'* ]]; then
    way+=', certificate fine'
  else
    way+=', but its certificate could NOT be checked'
  fi
elif [ -f /etc/csf/csf.conf ] && ! port_is_open_in_csf; then
  way+=": the CSF firewall does not let this server out on port $OLD_PORT"
else
  way+=": something on the way blocks port $OLD_PORT"
fi
echo "  $way"
direct=no
case $OLD_USER in *.*) ! milliseconds_to "db.${OLD_USER#*.}.supabase.co" 5432 > /dev/null || direct=yes ;; esac
panel=none
[ ! -r /usr/local/cpanel/version ] || panel="cPanel $(cat /usr/local/cpanel/version)"

if [ -s "$CONFIG/site.token" ]; then # connected with the dashboard
  systemctl enable --quiet --now bedo-copy.timer
  systemctl enable --quiet bedo-ask.service
  systemctl restart bedo-ask.service # the new program
fi
exec 8>&- # copies may begin again
if grep -q "$(printf '\tcomplete\t')" "$FILES/history.tsv" 2> /dev/null; then
  printf '\nThe programs on this server are up to date. The copies, the settings and the key are as they were.\n'
  if [ -n "${BEDO_CODE:-}" ]; then
    "$PROGRAM/bin/bedo-copy" connect || exit 1
  elif [ ! -s "$CONFIG/site.token" ]; then
    printf '%s\n' 'Next: open "Server copies" in the Admin Dashboard, press "Connect a server" and run the line that it shows in this window.'
  fi
  exit
fi

cat << END

The installation is complete. Please send everything between these two lines:

------------------------------------------------------------------------
SERVER  $SYSTEM, $panel
SIZE    $(nproc) cores, $(awk '/^MemTotal/ { total = $2 } /^MemAvailable/ { free = $2 } END { printf "%.0f GB memory (%.0f free)", total / 1048576, free / 1048576 }' /proc/meminfo), $(($(free_mb "$FILES") / 1024)) GB disk free
NEW     PostgreSQL ${BUILD%%-*} in $FILES
OLD     $way, direct $direct
$(cat "$CONFIG/old-database.key")
------------------------------------------------------------------------
Nothing in these lines is secret: the password itself never leaves this server.
END
if [ -n "${BEDO_CODE:-}" ]; then
  echo
  "$PROGRAM/bin/bedo-copy" connect || exit 1
fi
