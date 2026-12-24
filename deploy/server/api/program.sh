# shellcheck shell=bash
# The site's own program, made on this server from its source (D-73): what the installer of the trial (install.sh), the one
# of the live site (../live/install.sh) and its updates (bedo-live update) have in common. They read this file; it does
# nothing by itself. Before that they say how they stop (the function stop), and where things are:
#
#   PROGRAM    the folder that gets Node.js, the program (a folder for each version of it) and cloudflared
#   SOURCE     the project's source
#   WORKSHOP   an empty folder on the same disk as PROGRAM, for what is not finished
#   TOOLS      the folder in which build.sh is

# Every version was out for two weeks before it came here, and nothing with another checksum is opened.
NODE=24.24.0
NODE_SHA256=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937
PNPM=10.28.0
PNPM_SHA512=05df71d1421f21399e053fde567cea34d446fa02c76571441bfc1c7956e98e363088982d940465fd34480d4d90a0668bc12362f8aa88000a64e83d0b0e47be48
CLOUDFLARED=2026.11.2
CLOUDFLARED_SHA256=56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf

# What the program is made of: its code, the updates of its database, and what the move of the site needs in a database.
PARTS=(.npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json packages apps/api
  supabase/migrations docs/owner-sql/site-move-functions.sql deploy/server/compare.sql)

free_mb() { df -Pm "$1" | awk 'NR == 2 { print $4 }'; }

get() { # get <address> <file> <sha256sum or sha512sum> <checksum>
  curl -q --proto '=https' --tlsv1.2 -fsSL --retry 3 --connect-timeout 20 -o "$2" "$1" || stop "$1 could not be fetched."
  "$3" --quiet --status -c <<< "$4  $2" || stop "what came from $1 is not what it has to be. Nothing of it was used."
}

source_is_here() {
  local part
  for part in "${PARTS[@]}"; do
    [ -e "$SOURCE/$part" ] || stop "$SOURCE/$part is missing. The whole line has to run, also the part that fetches the source."
  done
}

name_of_release() { # the fingerprint of everything that a release is made of
  { echo "$NODE $PNPM"; cat "$TOOLS/build.sh"; cd "$SOURCE" && find "${PARTS[@]}" -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum; } | sha256sum | cut -c 1-12
}

# A folder is complete when it has the file "complete", with the checksums of all its files. It is written when they are
# on the disk, so no loss of power leaves empty ones behind it.
is_complete() { [ -s "$1/complete" ] && (cd "$1" && sha256sum --quiet --status -c complete); } # is_complete <folder>
say_complete() { # say_complete <folder>
  (cd "$1" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) > "$1.sums"
  sync -f "$1"
  mv "$1.sums" "$1/complete"
}

bring_node() {
  if is_complete "$PROGRAM/node/$NODE"; then
    echo '  already here'
    return
  fi
  get "https://nodejs.org/dist/v$NODE/node-v$NODE-linux-x64.tar.gz" "$WORKSHOP/node.tar.gz" sha256sum "$NODE_SHA256"
  mkdir "$WORKSHOP/node"
  tar -xzf "$WORKSHOP/node.tar.gz" -C "$WORKSHOP/node" --strip-components=1 --no-same-owner --no-same-permissions
  "$WORKSHOP/node/bin/node" --version > /dev/null || stop 'this Node.js does not run on this system.'
  say_complete "$WORKSHOP/node"
  rm -rf "${PROGRAM:?}/node/$NODE"
  mv "$WORKSHOP/node" "$PROGRAM/node/$NODE"
  echo '  with the checksum it has to have'
}

bring_program() { # makes the program, unless this version of it is here. It is in $RELEASE then
  local name folder proxy part
  RELEASE=$PROGRAM/releases/$(name_of_release)
  if is_complete "$RELEASE"; then
    echo '  already here'
    return
  fi
  get "https://registry.npmjs.org/pnpm/-/pnpm-$PNPM.tgz" "$WORKSHOP/pnpm.tgz" sha512sum "$PNPM_SHA512"
  mkdir "$WORKSHOP/pnpm"
  tar -xzf "$WORKSHOP/pnpm.tgz" -C "$WORKSHOP/pnpm" --strip-components=1 --no-same-owner --no-same-permissions
  install -m 0755 "$TOOLS/build.sh" "$WORKSHOP/build.sh"
  # It is made by a user that exists only meanwhile and can write in one folder. That user can open neither the websites
  # nor the databases, and what comes out belongs to root.
  name=${PROGRAM##*/}-build
  folder=/var/cache/$name
  proxy=()
  for part in https_proxy no_proxy; do [ -z "${!part:-}" ] || proxy+=("--setenv=$part=${!part}"); done
  clear_away() { # also one that goes on without the window in which it began
    systemctl stop "${PROGRAM##*/}-build.service" > /dev/null 2>&1 || true
    rm -rf "/var/cache/private/${PROGRAM##*/}-build" "/var/cache/${PROGRAM##*/}-build"
  }
  clear_away
  tar -C "$SOURCE" -c "${PARTS[@]}" |
    systemd-run --quiet --wait --pipe --collect "--unit=$name" -p DynamicUser=yes "-pCacheDirectory=$name" -p CacheDirectoryMode=0700 \
      -p ProtectHome=yes -p PrivateDevices=yes -p ProtectKernelTunables=yes -p ProtectKernelModules=yes -p ProtectControlGroups=yes \
      -p RestrictNamespaces=yes -p CapabilityBoundingSet= -p NoNewPrivileges=yes -p Nice=10 -p IOSchedulingPriority=7 -p CPUQuota=400% \
      -p MemoryMax=4G -p RuntimeMaxSec=900 "--setenv=PATH=$PROGRAM/node/$NODE/bin:/usr/bin:/bin" \
      --setenv=NODE_EXTRA_CA_CERTS=/etc/pki/tls/certs/ca-bundle.crt "${proxy[@]}" \
      /bin/bash "$WORKSHOP/build.sh" "$folder" "$WORKSHOP/pnpm/bin/pnpm.cjs" > "$WORKSHOP/release.tar" 2> "$WORKSHOP/build.log" ||
    { clear_away; tail -n 30 "$WORKSHOP/build.log" >&2; stop 'the program could not be made; the lines above say why.'; }
  clear_away
  install -d -m 0700 "$WORKSHOP/made"
  mkdir "$WORKSHOP/made/release"
  tar -xf "$WORKSHOP/release.tar" -C "$WORKSHOP/made/release" --no-same-owner --no-same-permissions
  [ -z "$(find "$WORKSHOP/made/release" \( ! -type f ! -type d ! -type l \) -o \( ! -type l -perm /7022 \) | head -n 1)" ] || stop 'the program has files in it that do not belong there.'
  for part in dist/server/main.js dist/server/keeper-main.js dist/trial/main.js migrations sql/compare.sql sql/site-move-functions.sql; do
    [ -e "$WORKSHOP/made/release/$part" ] || stop "the program was made, but $part is not in it."
  done
  ln -s "$PROGRAM/node/$NODE/bin/node" "$WORKSHOP/made/release/node"
  say_complete "$WORKSHOP/made/release"
  rm -rf "$RELEASE"
  mv "$WORKSHOP/made/release" "$RELEASE"
  echo "  ${RELEASE##*/}, $(du -sm "$RELEASE" | cut -f 1) MB"
}

bring_cloudflared() {
  if sha256sum --quiet --status -c <<< "$CLOUDFLARED_SHA256  $PROGRAM/cloudflared" 2> /dev/null; then
    echo '  already here'
    return
  fi
  get "https://github.com/cloudflare/cloudflared/releases/download/$CLOUDFLARED/cloudflared-linux-amd64" "$WORKSHOP/cloudflared" sha256sum "$CLOUDFLARED_SHA256"
  chmod 0755 "$WORKSHOP/cloudflared"
  sync "$WORKSHOP/cloudflared"
  mv "$WORKSHOP/cloudflared" "$PROGRAM/cloudflared"
  echo '  with the checksum it has to have'
}

keep_two_releases() { # $RELEASE and the one before it stay, with the Node.js that they were made with
  local folder
  touch "$RELEASE"
  find "$PROGRAM/releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -rn | tail -n +3 | cut -d ' ' -f 2 | xargs -r rm -rf
  for folder in "$PROGRAM"/node/*; do
    [ -n "$(find "$PROGRAM/releases" -mindepth 2 -maxdepth 2 -name node -lname "$folder/*")" ] || rm -rf "$folder"
  done
}
