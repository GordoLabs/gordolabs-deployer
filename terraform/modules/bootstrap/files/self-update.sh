#!/usr/bin/env bash
# Replaces the Deployer on this server when an owner asks for it in the browser. A container can't
# replace itself, and one that could command Docker would be root here. So the Deployer only leaves a
# note in update/ask, and this script, which systemd starts as root, does the rest. It trusts the note
# with nothing: it installs the newest commit of the branch the server was set up with, or nothing.
#
#   source   prints what bootstrap.sh has to build: the version set up here, or the one installed since
#   install  makes systemd start this script, for a note and every hour
#   run      answers a note, or looks for a newer version
#
# main.tf leaves the comments out: AWS takes no more than 16 KB.
set -euo pipefail
cd "$(dirname "$0")"
. ./.env
dir="$DRAFTMESH_DATA_DIR/update"
base="$DM_BUILD_FROM_GIT"
repository="${base%%#*}"
host="${repository#https://}"
host="${host%%/*}"
image="$DRAFTMESH_IMAGE"
unit=draftmesh-deployer-update
sha='^[0-9a-f]{40}$'
umask 022
# The container may write in ask/ and nowhere else, so root never writes through a link it made there.
install -d "$dir" "$dir/status"
install -d -o 1000 -g 1000 -m 700 "$dir/ask"

commit="${base##*#}"
# What was installed here since. It counts until the Deployer that set the server up chooses another version.
if [ -f "$dir/installed" ] && { read -r was && read -r now; } < "$dir/installed" && [ "$was" = "$base" ]; then commit="$now"; fi

if [ "$1" = source ]; then echo "$repository#$commit"; exit; fi

if [ "$1" = install ]; then
  [ -d /run/systemd/system ] || exit 0
  at=/etc/systemd/system
  printf '[Unit]\nRequiresMountsFor=%s\nAfter=docker.service network-online.target\n[Service]\nType=oneshot\nExecStart=/usr/bin/env bash %s/self-update.sh run\n' "$DRAFTMESH_DATA_DIR" "$PWD" > $at/$unit.service
  printf '[Path]\nPathExists=%s/ask/request\n[Install]\nWantedBy=multi-user.target\n' "$dir" > $at/$unit.path
  printf '[Timer]\nOnBootSec=1min\nOnUnitInactiveSec=1h\n[Install]\nWantedBy=timers.target\n' > $at/$unit.timer
  systemctl daemon-reload
  systemctl enable -q $unit.path $unit.timer
  systemctl restart $unit.path $unit.timer
  exit
fi

exec 9> "$dir/lock"
flock 9
newest='' checked='' problem='' state=idle answered='' for=''
# Only this script writes it.
[ ! -f "$dir/state" ] || . "$dir/state"
# From before the server was set up again.
[ "$for" = "$base" ] || { problem='' state=idle; }

# A new file each time, because the container may be reading the old one.
save() {
  state="$1"
  printf "newest='%s' checked='%s' problem='%s' state='%s' answered='%s' for='%s'\n" "$newest" "$checked" "$problem" "$state" "$answered" "$base" > "$dir/state"
  printf '{"format":1,"repository":"%s","branch":"%s","commit":"%s","newest":"%s","checkedAt":"%s","problem":"%s","state":"%s","answered":"%s"}\n' \
    "${repository%.git}" "$DEPLOYER_BRANCH" "$commit" "$newest" "$checked" "$problem" "$state" "$answered" > "$dir/status/.new"
  mv -f "$dir/status/.new" "$dir/status/status.json"
}

look() (
  export GIT_TERMINAL_PROMPT=0
  if [ -s git-token ]; then
    export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.https://$host/.extraHeader"
    GIT_CONFIG_VALUE_0="Authorization: Basic $(printf 'x-access-token:%s' "$(cat git-token)" | base64 | tr -d '\n')"
    export GIT_CONFIG_VALUE_0
  fi
  timeout 60 git ls-remote "$repository" "refs/heads/$DEPLOYER_BRANCH" | cut -f 1
)

start() { docker compose up -d --no-deps --wait --wait-timeout 300 draftmesh; }

# The accounts go back too: a newer version may have changed their format. Nothing else does, because
# the records of the servers have to say what was last done to them.
back() {
  docker compose stop draftmesh || true
  if [ -f "$dir/before/complete" ]; then
    { rm -rf "$DRAFTMESH_DATA_DIR"/data/meta.db* && cp -a "$dir"/before/meta.db* "$DRAFTMESH_DATA_DIR/data/"; } || true
  fi
  docker tag "$image-before" "$image" || true
  start || true
  problem=start
  save idle
}

# The machine stopped halfway through an update.
case "$state" in
  starting) if [ "$commit" = "$newest" ]; then save idle; else back; fi ;;
  building) problem=build; save idle ;;
esac

ask='' id='' want=''
if [ -e "$dir/ask/request" ]; then
  # Anything can lie there: also a pipe that never ends, or a folder.
  read -r ask id want < <(timeout 5 head -c 100 "$dir/ask/request" 2>/dev/null) || true
  rm -rf "$dir/ask/request"
  [[ "$id" =~ ^[0-9a-f-]{36}$ ]] || ask=''
fi
[ -z "$ask" ] || answered="$id"

found="$(look)" || found=''
if [[ ! "$found" =~ $sha ]]; then problem=look; save idle; exit; fi
newest="$found" checked="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
# What went wrong with an update stays until somebody asks again.
if [ -n "$ask" ] || [ "$problem" = look ]; then problem=''; fi
if [ "$ask" != update ] || [ "$newest" = "$commit" ]; then save idle; exit; fi
if [ "$want" != "$newest" ]; then problem=moved; save idle; exit; fi

# The Deployer keeps running while the new one is built.
save building
build=(build -q -t "$image-next" --target "$DM_BUILD_TARGET")
[ ! -s git-token ] || build+=(--secret "id=GIT_AUTH_TOKEN.$host,src=git-token")
if ! docker "${build[@]}" "$repository#$newest"; then problem=build; save idle; exit; fi

docker tag "$image" "$image-before"
rm -rf "$dir/before"
save starting
# It finishes what it is changing in a cloud first: see stop_grace_period.
if docker compose stop draftmesh && install -d -m 700 "$dir/before" && cp -a "$DRAFTMESH_DATA_DIR"/data/meta.db* "$dir/before/" &&
  touch "$dir/before/complete" && docker tag "$image-next" "$image" && start; then
  commit="$newest"
  printf '%s\n%s\n' "$base" "$commit" > "$dir/installed"
  save idle
  rm -rf "$dir/before"
  docker image rm "$image-next" "$image-before" || true
  docker builder prune -f --filter until=168h || true
else
  back
fi
