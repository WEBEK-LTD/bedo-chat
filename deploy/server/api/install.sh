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

# Every version was out for two weeks before it came here, and nothing with another checksum is opened.
NODE=24.24.0
NODE_SHA256=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937
PNPM=10.28.0
PNPM_SHA512=05df71d1421f21399e053fde567cea34d446fa02c76571441bfc1c7956e98e363088982d940465fd34480d4d90a0668bc12362f8aa88000a64e83d0b0e47be48
CLOUDFLARED=2026.11.2
CLOUDFLARED_SHA256=56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SOURCE=$(cd "$HERE/../../.." && pwd)
PROGRAM=/opt/bedo-api
# What the program is made of.
PARTS=(.npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json packages apps/api)

stop() { trap - ERR; printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }
step() { printf '\n%s\n' "$*"; }
free_mb() { df -Pm "$1" | awk 'NR == 2 { print $4 }'; }
get() { # get <address> <file> <sha256sum or sha512sum> <checksum>
  curl -q --proto '=https' --tlsv1.2 -fsSL --retry 3 --connect-timeout 20 -o "$2" "$1" || stop "$1 could not be fetched."
  "$3" --quiet --status -c <<< "$4  $2" || stop "what came from $1 is not what it has to be. Nothing of it was used."
}
name_of_release() { # the fingerprint of everything that a release is made of
  { echo "$NODE $PNPM"; cat "$HERE/build.sh"; cd "$SOURCE" && find "${PARTS[@]}" -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum; } | sha256sum | cut -c 1-12
}

# --- 1. this server ----------------------------------------------------------------------------------------------------

step '1/5 Looking at this server'
[ "$(id -u)" = 0 ] || stop 'run this as root (WHM -> Terminal).'
for part in "${PARTS[@]}"; do [ -e "$SOURCE/$part" ] || stop "$SOURCE/$part is missing. The whole line has to run, also the part that fetches the source."; done
[ -x /opt/bedo-db/bin/bedo-copy ] && [ -r /etc/bedo-db/copy.conf ] || stop 'the copies of the database have to be on this server first (Admin Dashboard -> Server copies -> Connect a server).'
grep -q "$(printf '\tcomplete\t')" "$(. /etc/bedo-db/copy.conf && echo "$FILES")/history.tsv" 2> /dev/null || stop 'there is no complete copy here yet. Take one first: bedo-copy now'
systemctl is-active --quiet bedo-db.service || stop 'the database on this server does not run: systemctl start bedo-db'
WANTED_MB=${BEDO_WANTED_MB:-1500}
for place in /opt /var; do [ "$(free_mb "$place")" -ge "$WANTED_MB" ] || stop "less than $WANTED_MB MB are free in $place."; done
echo '  It has the copies, and enough space'

install -d -m 0755 "$PROGRAM" "$PROGRAM"/{bin,share,node,releases}
exec 9> "$PROGRAM/install.lock"
flock -n 9 || stop 'this installer is running already, in another window.'
WORKSHOP=$PROGRAM/.new
rm -rf "$WORKSHOP"
install -d -m 0755 "$WORKSHOP"
trap 'rm -rf "$WORKSHOP"' EXIT

# --- 2. Node.js --------------------------------------------------------------------------------------------------------

step "2/5 Node.js $NODE, from nodejs.org"
if [ -e "$PROGRAM/node/$NODE/complete" ]; then
  echo '  already here'
else
  get "https://nodejs.org/dist/v$NODE/node-v$NODE-linux-x64.tar.gz" "$WORKSHOP/node.tar.gz" sha256sum "$NODE_SHA256"
  mkdir "$WORKSHOP/node"
  tar -xzf "$WORKSHOP/node.tar.gz" -C "$WORKSHOP/node" --strip-components=1 --no-same-owner --no-same-permissions
  "$WORKSHOP/node/bin/node" --version > /dev/null || stop 'this Node.js does not run on this system.'
  touch "$WORKSHOP/node/complete"
  rm -rf "${PROGRAM:?}/node/$NODE"
  mv "$WORKSHOP/node" "$PROGRAM/node/$NODE"
  echo '  with the checksum it has to have'
fi

# --- 3. the program ----------------------------------------------------------------------------------------------------

step '3/5 The program, made here from its source'
RELEASE=$PROGRAM/releases/$(name_of_release)
if [ -e "$RELEASE/complete" ]; then
  echo '  already here'
else
  get "https://registry.npmjs.org/pnpm/-/pnpm-$PNPM.tgz" "$WORKSHOP/pnpm.tgz" sha512sum "$PNPM_SHA512"
  mkdir "$WORKSHOP/pnpm"
  tar -xzf "$WORKSHOP/pnpm.tgz" -C "$WORKSHOP/pnpm" --strip-components=1 --no-same-owner --no-same-permissions
  install -m 0755 "$HERE/build.sh" "$WORKSHOP/build.sh"
  # It is made by a user that exists only meanwhile and can write in one folder. That user can open neither the websites
  # nor the copies, and what comes out belongs to root.
  FOLDER=/var/cache/bedo-api-build
  proxy=()
  for name in https_proxy no_proxy; do [ -z "${!name:-}" ] || proxy+=("--setenv=$name=${!name}"); done
  clear_away() { rm -rf /var/cache/private/bedo-api-build /var/cache/bedo-api-build; }
  clear_away
  tar -C "$SOURCE" -c "${PARTS[@]}" |
    systemd-run --quiet --wait --pipe --collect --unit=bedo-api-build -p DynamicUser=yes -p CacheDirectory=bedo-api-build -p CacheDirectoryMode=0700 \
      -p ProtectHome=yes -p PrivateDevices=yes -p ProtectKernelTunables=yes -p ProtectKernelModules=yes -p ProtectControlGroups=yes \
      -p RestrictNamespaces=yes -p CapabilityBoundingSet= -p NoNewPrivileges=yes -p Nice=10 -p CPUQuota=400% -p MemoryMax=4G -p RuntimeMaxSec=900 \
      "--setenv=PATH=$PROGRAM/node/$NODE/bin:/usr/bin:/bin" --setenv=NODE_EXTRA_CA_CERTS=/etc/pki/tls/certs/ca-bundle.crt "${proxy[@]}" \
      /bin/bash "$WORKSHOP/build.sh" "$FOLDER" "$WORKSHOP/pnpm/bin/pnpm.cjs" > "$WORKSHOP/release.tar" 2> "$WORKSHOP/build.log" ||
    { clear_away; tail -n 30 "$WORKSHOP/build.log" >&2; stop 'the program could not be made; the lines above say why.'; }
  clear_away
  install -d -m 0700 "$WORKSHOP/made"
  mkdir "$WORKSHOP/made/release"
  tar -xf "$WORKSHOP/release.tar" -C "$WORKSHOP/made/release" --no-same-owner --no-same-permissions
  [ -z "$(find "$WORKSHOP/made/release" \( ! -type f ! -type d ! -type l \) -o \( ! -type l -perm /7022 \) | head -n 1)" ] || stop 'the program has files in it that do not belong there.'
  [ -f "$WORKSHOP/made/release/dist/trial/main.js" ] || stop 'the program was made, but the trial is not in it.'
  ln -s "$PROGRAM/node/$NODE/bin/node" "$WORKSHOP/made/release/node"
  touch "$WORKSHOP/made/release/complete"
  rm -rf "$RELEASE"
  mv "$WORKSHOP/made/release" "$RELEASE"
  echo "  ${RELEASE##*/}, $(du -sm "$RELEASE" | cut -f 1) MB"
fi

# --- 4. cloudflared ----------------------------------------------------------------------------------------------------

step "4/5 cloudflared $CLOUDFLARED, from Cloudflare, which makes a link to the trial when you want one"
if sha256sum --quiet --status -c <<< "$CLOUDFLARED_SHA256  $PROGRAM/cloudflared" 2> /dev/null; then
  echo '  already here'
else
  get "https://github.com/cloudflare/cloudflared/releases/download/$CLOUDFLARED/cloudflared-linux-amd64" "$WORKSHOP/cloudflared" sha256sum "$CLOUDFLARED_SHA256"
  chmod 0755 "$WORKSHOP/cloudflared"
  mv "$WORKSHOP/cloudflared" "$PROGRAM/cloudflared"
  echo '  with the checksum it has to have'
fi

# --- 5. user and command -----------------------------------------------------------------------------------------------

step '5/5 A system user and the command bedo-api'
id bedo-trial > /dev/null 2>&1 || useradd --system --user-group --home-dir /var/lib/bedo-trial --no-create-home --shell /sbin/nologin --comment 'Bedo Family trial' bedo-trial
install -m 0755 "$HERE/bedo-api" "$PROGRAM/bin/bedo-api"
install -m 0644 "$HERE/trial.sql" "$HERE"/bedo-trial{.socket,.service,-front.service,-link.service} "$PROGRAM/share/"
ln -sfn "$RELEASE" "$PROGRAM/newest"
ln -sfn "$PROGRAM/bin/bedo-api" /usr/local/bin/bedo-api
! command -v restorecon > /dev/null || restorecon -R "$PROGRAM" 2> /dev/null || true
# This release and the one before it stay, with the Node.js that they were made with.
touch "$RELEASE"
find "$PROGRAM/releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -rn | tail -n +3 | cut -d ' ' -f 2 | xargs -r rm -rf
for folder in "$PROGRAM"/node/*; do
  [ -n "$(find "$PROGRAM/releases" -mindepth 2 -maxdepth 2 -name node -lname "$folder/*")" ] || rm -rf "$folder"
done
echo '  bedo-trial, bedo-api'

rm -rf "$WORKSHOP"
exec 9>&-
echo
exec "$PROGRAM/bin/bedo-api" trial
