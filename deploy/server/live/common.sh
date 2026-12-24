# shellcheck shell=bash
# shellcheck disable=SC2034 # who reads this file uses what is set here
# What the installer of the live site (install.sh) and its command (bedo-live) have in common. They read this file; it does
# nothing by itself.

PROGRAM=/opt/bedo-live
CONFIG=/etc/bedo-live
KEEPER=/run/bedo-live-keeper # what this server says about itself, and what the last look at both databases found
CURRENT=$PROGRAM/current
UPDATES=$PROGRAM/updates.json
CHANGING=$PROGRAM/changing # there while one version takes the place of another; in it, the one that worked before
PROGRAMS=(bedo-live@1.service bedo-live@2.service)
LINKS=(bedo-live-link@1.service bedo-live-link@2.service)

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

settings() { # what the installers wrote down: of the copies, and of the live site
  # shellcheck source=/dev/null
  . /etc/bedo-db/copy.conf # FILES (the copies), OLD_HOST, OLD_PORT, OLD_DATABASE, OLD_USER, SITE_HOST, SITE_ADDRESS
  DATA='' LINK_HOST='' SOURCE_AT=https://github.com/WEBEK-LTD/bedo-chat
  # shellcheck source=/dev/null
  [ ! -r "$CONFIG/live.conf" ] || . "$CONFIG/live.conf"
}

only_one() { # only_one <seconds>: the installer, the updates and whatever else changes something here wait so long for each other
  [ -z "${BEDO_LIVE_LOCK:-}" ] || return 0 # the installer has it, and calls this command
  exec 9> "$PROGRAM/install.lock"
  if ! flock -n 9; then
    [ "$1" != 0 ] || return 1
    # Looking for a newer version takes a second, and happens every minute.
    if ! flock -w 5 9; then
      echo '  The installer or an update is at work on this server. This begins when it is done.'
      flock -w "$1" 9 || return 1
    fi
  fi
  export BEDO_LIVE_LOCK=mine
}
only_one_or_stop() { only_one 1800 || stop 'the installer or an update is still at work here. Try again later.'; }

while_nothing_moves() { # waits until the keeper has done what it is doing, and keeps it from beginning anything new
  [ -d "$KEEPER" ] || return 0
  exec 7< "$KEEPER"
  flock -w "${1:-900}" 7 || stop 'the two databases are still being looked at. Try again in a few minutes.'
}
go_on() { exec 7<&-; }

as_owner() { runuser -u bedo-db -- env LD_LIBRARY_PATH="$PROGRAM/pgsql/lib" LC_ALL=C.UTF-8 PGOPTIONS='-c client_min_messages=warning' "$@"; }
own() { # own <database> <options of psql>: this server's database of the live site, as its owner
  as_owner "$PROGRAM/pgsql/bin/psql" -X -qAt -v ON_ERROR_STOP=1 -h /run/bedo-live-db -U postgres -d "$@"
}
stand_here() { # how this server's database stands: "open" when the site works with it, "none" when it is not made yet
  local there
  there=$(own postgres -c "select count(*) from pg_database where datname = 'bedo'") || return 1
  if [ "$there" = 0 ]; then echo none; else own bedo -c 'select state from bedo_move.state()'; fi
}
works_here() { [ "$(stand_here 2> /dev/null)" = open ]; }

ask_site() { # ask_site <path>: what the website answers there, by its name, or else straight at its address
  local address answer
  # The second one is for a server that takes the website's name for one of its own websites.
  for address in '' "$SITE_ADDRESS"; do
    answer=$(curl -q -sS --proto '=https' --tlsv1.2 ${address:+--resolve "$SITE_HOST:443:$address"} --connect-timeout 5 --max-time 45 "https://$SITE_HOST$1" 2> /dev/null) || continue
    [[ $answer != '{'* ]] || { printf '%s\n' "$answer"; return 0; }
  done
  return 1
}

right_time() { # the codes of the authenticator app, and what the realtime service believes, depend on the clock
  local site here
  site=$(curl -q -sS --proto '=https' --tlsv1.2 --resolve "$SITE_HOST:443:$SITE_ADDRESS" --connect-timeout 5 --max-time 20 -o /dev/null -D - "https://$SITE_HOST/api/health/live" 2> /dev/null |
    tr -d '\r' | sed -nE 's/^[Dd]ate: //p' | tail -n 1) || true
  here=$(date +%s)
  site=$(date -d "${site:-none}" +%s 2> /dev/null) || { echo '  --  the clock could not be compared: the website did not say what time it is'; return 0; }
  if [ $((here - site)) -gt 10 ] || [ $((site - here)) -gt 10 ]; then
    echo "  NO  the clock of this server is $((here - site)) seconds off. To put it right: timedatectl set-ntp true"
    return 1
  fi
  echo '  OK  the clock is right'
}

milliseconds_to() { # milliseconds_to <host> <port>: how long a connection takes; nothing when there is none
  local before after
  before=$(date +%s%N)
  # shellcheck disable=SC2016 # the inner shell fills these in
  timeout 8 bash -c 'exec 3<> "/dev/tcp/$0/$1"' "$1" "$2" 2> /dev/null || return 1
  after=$(date +%s%N)
  echo $(((after - before) / 1000000))
}

as_program() { # as_program <unit> <release> <program> [words]: one of the site's programs, as its user and behind its walls
  systemctl stop "$1.service" > /dev/null 2>&1 || true # one that was left behind by a window that is closed
  systemd-run --quiet --wait --pipe --collect "--unit=$1" -p User=bedo-live -p Group=bedo-live -p "EnvironmentFile=$CONFIG/program.env" \
    -p "InaccessiblePaths=/etc/bedo-db -$FILES -$DATA -/run/bedo-db" -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes -p PrivateDevices=yes \
    -p RestrictNamespaces=yes -p CapabilityBoundingSet= -p NoNewPrivileges=yes -p MemoryMax=1G -p RuntimeMaxSec=1200 \
    "$2/node" "$2/dist/server/$3" "${@:4}"
}

one_by_one() { # one_by_one <units>: starts them again, the next one only when the one before it works
  local unit
  for unit in "$@"; do systemctl restart "$unit" || return 1; done
}

point_to() { # point_to <release>: what starts from now on is this version. One that runs goes on as it is
  ln -sfn "$1" "$CURRENT.new"
  mv -T "$CURRENT.new" "$CURRENT"
}

keeper_runs() { # does the program that keeps the two databases equal come to its end? It writes a report then, whatever it found
  local before try
  before=$(stat -c '%i %y' "$KEEPER/report.json" 2> /dev/null || true)
  for try in 1 2 3; do
    [ ! -d "$KEEPER" ] || flock -w 900 "$KEEPER" true || true # while another look goes on, this one has nothing to do
    systemctl start bedo-live-keep.service 2> /dev/null || true
    [ "$(stat -c '%i %y' "$KEEPER/report.json" 2> /dev/null || true)" = "$before" ] || return 0
    sleep "$try"
  done
  return 1
}

put_in_place() { # the program in $RELEASE takes the place of the one that works here, and nobody notices it
  local before line said stand
  while_nothing_moves
  stand=$(stand_here) || stop "this server's database does not answer: systemctl status bedo-live-db"
  ln -sfn "$RELEASE/migrations" "$PROGRAM/migrations" # where the keeper finds the text of an update that one of the two has
  if [ "$stand" = open ]; then
    # The site works with this database, so its updates are run here. The old one gets them from here (keeper-main.js).
    # As on the website they only add something, so the program that works now goes on with them.
    # One that does not work leaves nothing behind, and the program that needs it is left out.
    said=$(runuser -u bedo-db -- env 'DATABASE_URL=postgresql://postgres@%2Frun%2Fbedo-live-db/bedo' "MIGRATIONS_DIR=$RELEASE/migrations" \
      "$RELEASE/node" "$RELEASE/node_modules/@bedo/db/dist/cli.js" migrate 2>&1) || {
      printf '%s\n' "$said" >&2
      stop "an update of the database does not work: $(grep -iE 'error' <<< "$said" | tail -n 1)"
    }
    while IFS= read -r line; do echo "  $line"; done <<< "$said"
  fi
  [ "$stand" = none ] || own bedo -f "$RELEASE/sql/site-move-functions.sql" > /dev/null
  before=$(cat "$CHANGING" 2> /dev/null || true) # one that was cut off here did not come to its end
  [ -n "$before" ] || before=$(readlink "$CURRENT" || true)
  echo "$before" > "$CHANGING"
  point_to "$RELEASE"
  one_by_one "${PROGRAMS[@]}" || does_not_run "$before" "${PROGRAMS[0]}" 'the program does not start'
  go_on
  echo "  The site's program runs, twice"
  keeper_runs || does_not_run "$before" bedo-live-keep.service 'the program that keeps the two databases equal does not run'
  rm -f "$CHANGING"
}
does_not_run() { # does_not_run <the version before> <unit> <what is wrong>: the version before goes on, if there is one
  local more=''
  journalctl -u "$2" -n 20 --no-pager -o cat >&2 || true
  if [ "$1" != "$RELEASE" ] && [ -e "$1/complete" ]; then
    point_to "$1"
    one_by_one "${PROGRAMS[@]}" || true
    more=' The one before it goes on.'
  fi
  rm -f "$CHANGING"
  stop "$3; the lines above say why.$more"
}
