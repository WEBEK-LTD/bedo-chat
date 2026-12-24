#!/bin/bash
# The whole Bedo Family site on this server (D-73): the program that answers what the website and the apps ask, made here
# from this source, Node.js to run it, and the program that makes a link to it. Then it starts a trial on the newest copy
# of the database (bedo-api trial).
#
#   bash install.sh     as root (WHM -> Terminal), on a server that has the copies already (../install.sh). It can run
#                       again at any time.
#
# Everything lives in a folder of its own (/opt/bedo-api) and works as a system user of its own (bedo-trial). Nothing
# runs when no trial does. The live site, its database, the copies, cPanel and the websites are not touched. README.md
# says how to remove it again.
set -Eeuo pipefail
trap 'echo "STOPPED in line $LINENO: $BASH_COMMAND" >&2' ERR
umask 022 # some servers give root a stricter one, and then bedo-trial could not open its own program

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PROGRAM=/opt/bedo-api SOURCE=$(cd "$HERE/../../.." && pwd) TOOLS=$HERE
WORKSHOP=$PROGRAM/.new

stop() { trap - ERR; printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }
step() { printf '\n%s\n' "$*"; }
# shellcheck source=deploy/server/api/program.sh
. "$HERE/program.sh"

# --- 1. this server ----------------------------------------------------------------------------------------------------

step '1/5 Looking at this server'
[ "$(id -u)" = 0 ] || stop 'run this as root (WHM -> Terminal).'
source_is_here
[ -x /opt/bedo-db/bin/bedo-copy ] && [ -r /etc/bedo-db/copy.conf ] || stop 'the copies of the database have to be on this server first (Admin Dashboard -> Server copies -> Connect a server).'
grep -q "$(printf '\tcomplete\t')" "$(. /etc/bedo-db/copy.conf && echo "$FILES")/history.tsv" 2> /dev/null || stop 'there is no complete copy here yet. Take one first: bedo-copy now'
systemctl is-active --quiet bedo-db.service || stop 'the database on this server does not run: systemctl start bedo-db'
WANTED_MB=${BEDO_WANTED_MB:-1500}
for place in /opt /var; do [ "$(free_mb "$place")" -ge "$WANTED_MB" ] || stop "less than $WANTED_MB MB are free in $place."; done
echo '  It has the copies, and enough space'

install -d -m 0755 "$PROGRAM" "$PROGRAM"/{bin,share,node,releases}
exec 9> "$PROGRAM/install.lock"
flock -n 9 || stop 'this installer is running already, in another window.'
rm -rf "$WORKSHOP"
install -d -m 0755 "$WORKSHOP"
trap 'rm -rf "$WORKSHOP"' EXIT

# --- 2. to 4. what it needs --------------------------------------------------------------------------------------------

step "2/5 Node.js $NODE, from nodejs.org"
bring_node
step '3/5 The program, made here from its source'
bring_program
step "4/5 cloudflared $CLOUDFLARED, from Cloudflare, which makes a link to the trial when you want one"
bring_cloudflared

# --- 5. user and command -----------------------------------------------------------------------------------------------

step '5/5 A system user and the command bedo-api'
id bedo-trial > /dev/null 2>&1 || useradd --system --user-group --home-dir /var/lib/bedo-trial --no-create-home --shell /sbin/nologin --comment 'Bedo Family trial' bedo-trial
install -m 0755 "$HERE/bedo-api" "$PROGRAM/bin/bedo-api"
install -m 0644 "$HERE/trial.sql" "$HERE"/bedo-trial{.socket,.service,-front.service,-link.service} "$PROGRAM/share/"
ln -sfn "$RELEASE" "$PROGRAM/newest"
ln -sfn "$PROGRAM/bin/bedo-api" /usr/local/bin/bedo-api
! command -v restorecon > /dev/null || restorecon -R "$PROGRAM" 2> /dev/null || true
keep_two_releases
echo '  bedo-trial, bedo-api'

rm -rf "$WORKSHOP"
exec 9>&-
echo
exec "$PROGRAM/bin/bedo-api" trial
