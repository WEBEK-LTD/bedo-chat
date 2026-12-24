# shellcheck shell=bash
# shellcheck disable=SC2034 # write_down() goes through the names
# bedo-live update (D-76): the newest version of the site's program, from the branch main of the project's source. systemd
# asks for it every minute, so what is merged is on this server a few minutes later, as on the website.
#
# A version is made and tried first, beside the one that works. Only then are the updates of the database run (when the
# site works here), and the two programs start again one after the other. One that cannot be made, or does not start
# here, is left alone, and the one that works goes on. It is tried again every hour, because a full disk or a page that
# did not arrive is no fault of the version, and at once when main has a newer one.
#
# What it knows is in updates.json: people see it with bedo-live status, and the website's build waits for it.

# shellcheck source=deploy/server/api/program.sh
. "$SHARE/program.sh"
LEFT_OUT=$PROGRAM/left-out # touched when a version was left out
RUNNING='' MAIN='' LOOKED='' FAILED='' WHY=''

remembered() {
  local text
  text=$(cat "$UPDATES" 2> /dev/null) || return 0
  [[ ! $text =~ \"running\":\"([0-9a-f]{40})\" ]] || RUNNING=${BASH_REMATCH[1]}
  [[ ! $text =~ \"failed\":\"([0-9a-f]{40})\" ]] || FAILED=${BASH_REMATCH[1]}
  [[ ! $text =~ \"why\":\"([^\"]*)\" ]] || WHY=${BASH_REMATCH[1]}
}

write_down() {
  local text name value
  for name in RUNNING MAIN LOOKED FAILED WHY; do
    value=${!name}
    value=${value//[\"\\[:cntrl:]]/ } # so that it is right as JSON, and can be read again above
    [ -n "$value" ] && value="\"$value\"" || value=null
    text+="${text:+,}\"${name,,}\":$value"
  done
  printf '{%s}\n' "$text" > "$UPDATES.new"
  mv "$UPDATES.new" "$UPDATES"
}

newest_version() { # the commit that the branch main is at: git's own question, without git
  curl -q -sS --fail --proto '=https' --tlsv1.2 -L --connect-timeout 10 --max-time 30 "$SOURCE_AT.git/info/refs?service=git-upload-pack" 2> /dev/null |
    tr -d '\0' | grep -aoE '[0-9a-f]{40} refs/heads/main$' | cut -c 1-40
}

fetch_source() { # into $WORKSHOP/source. Nothing in it is run here: it is made into a program behind walls (program.sh)
  curl -q -sS --fail --proto '=https' --tlsv1.2 -L --retry 3 --connect-timeout 20 --max-time 300 -o "$WORKSHOP/source.tar.gz" "$SOURCE_AT/archive/$MAIN.tar.gz" &&
    mkdir "$WORKSHOP/source" &&
    tar -xzf "$WORKSHOP/source.tar.gz" -C "$WORKSHOP/source" --strip-components=1 --no-same-owner --no-same-permissions
}

take_over() { # makes it, tries it, and puts it in the place of the one that works
  local why
  WORKSHOP=$WORKSHOP/try
  rm -rf "$WORKSHOP"
  mkdir "$WORKSHOP"
  source_is_here
  echo "Node.js $NODE"
  bring_node
  echo 'The program, made here from its source'
  bring_program
  if [ "$(readlink "$CURRENT")" = "$RELEASE" ] && [ ! -e "$CHANGING" ]; then
    echo 'Nothing of it is new for this server'
    return
  fi
  echo 'Trying it, beside the one that works'
  if ! as_program bedo-live-try "$RELEASE" try-main.js < /dev/null > "$WORKSHOP/tried"; then
    grep -v '^It does not work here: ' "$WORKSHOP/tried" | tail -n 20 || true
    why=$(sed -n 's/^It does not work here: //p' "$WORKSHOP/tried" | tail -n 1)
    stop "${why:-it ended before it could answer}"
  fi
  put_in_place
  keep_two_releases
}

update() { # update [by-itself]
  local by_itself=${1:-} try code=1 on_error
  if [ -n "$by_itself" ]; then only_one 0 || return 0; else only_one_or_stop; fi
  remembered
  MAIN=$(newest_version) || MAIN=''
  if [ -z "$MAIN" ]; then
    # It is asked again in a minute. bedo-live status says up to when this went well.
    [ -z "$by_itself" ] || return 0
    stop "$SOURCE_AT could not be asked for the newest version. The program that works goes on."
  fi
  LOOKED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  if [ "$MAIN" = "$RUNNING" ]; then
    write_down
    [ -n "$by_itself" ] || echo "The newest version (${MAIN:0:7}) works here already."
    return
  fi
  if [ "$MAIN" = "$FAILED" ] && [ -n "$by_itself" ] && [ -n "$(find "$LEFT_OUT" -mmin -60 2> /dev/null)" ]; then
    write_down
    return
  fi
  FAILED='' WHY=''
  write_down
  echo "A newer version of the site's program: ${MAIN:0:7}"
  WORKSHOP=$PROGRAM/.update
  rm -rf "$WORKSHOP"
  mkdir "$WORKSHOP"
  trap 'rm -rf "$PROGRAM/.update"' EXIT
  fetch_source || stop "$SOURCE_AT did not send it. This is tried again by itself."
  SOURCE=$WORKSHOP/source TOOLS=$SHARE
  on_error=$(trap -p ERR)
  for try in 1 2; do # one page that did not arrive is no reason to leave a version out
    [ "$try" = 1 ] || { echo 'Once more, in a moment'; sleep 20; }
    # In a shell of its own, which ends when something stops it, and says what that was. Not as a condition, because then it
    # would not end.
    set +e
    trap - ERR
    (set -e; eval "$on_error"; take_over) 2>&1 | tee "$WORKSHOP/said"
    code=${PIPESTATUS[0]}
    eval "$on_error"
    set -e
    [ "$code" != 0 ] || break
  done
  if [ "$code" != 0 ]; then
    FAILED=$MAIN WHY=$(sed -nE 's/^STOPPED[^:]*: //p' "$WORKSHOP/said" | tail -n 1 | sed -E 's/; the lines above say why\..*//; s/\.$//' | cut -c 1-300)
    write_down
    touch "$LEFT_OUT"
    stop "the newest version (${MAIN:0:7}) does not work here. The one before it goes on."
  fi
  RUNNING=$MAIN
  write_down
  echo "The newest version (${MAIN:0:7}) works here now."
}
