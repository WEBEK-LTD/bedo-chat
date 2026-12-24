#!/bin/bash
# Makes the program from its source. The source comes in as a tar archive, and what is needed to run goes out as one.
#
#   build.sh <a folder of its own> <pnpm>
#
# program.sh starts it as a user that exists only meanwhile, who can write in that folder and nowhere else.
set -euo pipefail
exec 3>&1 >&2 # only the result goes where the result is expected
HERE=$1 PNPM=$2
export HOME=$HERE/home TMPDIR=$HERE/tmp CI=1
pnpm() { node "$PNPM" "$@"; }

cd "$HERE"
mkdir source home tmp
tar -C source -x
cd source
pnpm install --frozen-lockfile --filter '@bedo/api...' --store-dir "$HERE/store"
pnpm --filter '@bedo/api...' run build
pnpm --filter @bedo/api --prod --legacy deploy "$HERE/release"
cp -R supabase/migrations "$HERE/release/migrations"
mkdir "$HERE/release/sql"
cp docs/owner-sql/site-move-functions.sql deploy/server/compare.sql "$HERE/release/sql/"
tar -C "$HERE/release" -c . >&3
