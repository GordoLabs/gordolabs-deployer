# 3. Another product than DraftMesh, from its own repository. This follows the first two steps of
#    bootstrap.sh, which main.tf puts in front of it.
source_dir="$PWD/source"
secrets="$DRAFTMESH_DATA_DIR/secrets.env"
install -d "$DRAFTMESH_DATA_DIR/caddy/data" "$DRAFTMESH_DATA_DIR/caddy/config"

if ! command -v git >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q git
  else
    die "install git, then run again"
  fi
fi

repository="${DM_BUILD_FROM_GIT%%#*}"
ref="${DM_BUILD_FROM_GIT#*#}"
host="${repository#https://}"
host="${host%%/*}"
log "downloading $repository at $ref"
# In a subshell, so that only git ever sees the token. Its key names the host, so git sends it nowhere else.
(
  export GIT_TERMINAL_PROMPT=0
  if [ -s git-token ]; then
    export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.https://$host/.extraHeader"
    GIT_CONFIG_VALUE_0="Authorization: Basic $(printf 'x-access-token:%s' "$(cat git-token)" | base64 | tr -d '\n')"
    export GIT_CONFIG_VALUE_0
  fi
  umask 022
  # GitHub offers two kinds of repository, and git only fetches into the same kind. The newer one has longer commit ids.
  kind=()
  head="$(git ls-remote "$repository" HEAD | cut -f 1)" || true
  [ "${#head}" != 64 ] || kind=(--object-format=sha256)
  git init -q ${kind[@]+"${kind[@]}"} "$source_dir" &&
    git -C "$source_dir" fetch -q --depth 1 "$repository" "$ref" &&
    git -C "$source_dir" checkout -q --force FETCH_HEAD &&
    git -C "$source_dir" clean -ffdxq
) || die "could not download $repository at $ref"

if [ -n "${DEPLOYER_PREPARE:-}" ]; then
  log "running $DEPLOYER_PREPARE"
  (umask 022 && cd "$source_dir" && bash "$DEPLOYER_PREPARE") || die "could not prepare it with $DEPLOYER_PREPARE"
fi

# 4. Secrets nobody has to know. They stay on the data disk, beside the data they open, and never change by themselves.
touch "$secrets"
chmod 600 "$secrets"
for name in ${DEPLOYER_SECRETS:-}; do
  grep -q "^$name=" "$secrets" || echo "$name='$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')'" >> "$secrets"
done

# 5. Build, then start or apply a changed setting. `up` waits for the jobs that a service depends on.
log "building it"
docker compose build -q || die "could not build it"
docker compose pull -q --ignore-buildable || die "could not download the images it uses"
# What ran until now, to tidy up after the swap: a server that stays would fill up with old images.
images() { docker compose ps -aq | xargs -r docker inspect -f '{{.Image}}' | sort -u; }
before="$(images)" || before=''
# The Caddy that runs takes up a changed Caddyfile before the swap, without dropping a connection.
restart=''
if [ -n "$(docker compose ps -q --status running caddy)" ]; then
  docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || restart=caddy
fi
docker compose up -d --remove-orphans || die "could not start it"
[ -z "$restart" ] || docker compose restart caddy
# Only what this product used before and does not use now. Docker refuses to remove what another container uses.
comm -23 <(echo "$before") <(images) | xargs -r docker image rm >/dev/null 2>&1 || true
[ -z "${DM_DATA_DEVICE:-}" ] || docker builder prune -f --filter until=168h >/dev/null 2>&1 || true
log "started"
