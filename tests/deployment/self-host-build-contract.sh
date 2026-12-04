#!/usr/bin/env bash
# Contract: `scripts/self-host up --build` rebuilds every service that has an
# image build, and a compose config it cannot read stops the command. A deploy
# that starts the previous images and prints "up: started" looks like a success.
# Its cache cleanup caps the build cache but never prunes the package stores.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin"
cat > "$TMP/bin/docker" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$TMP/docker.log"
case " \$* " in
  *" config "*)
    [[ " \$* " == *" --quiet "* ]] && exit 0
    [[ -n "\${DOCKER_CONFIG_FAILS:-}" ]] && exit 1
    printf 'services:\n  backend:\n    build:\n      context: .\n  frontend:\n    build:\n      context: .\n'
    ;;
  *" prune "*)
    # DOCKER_REJECTS_TYPE_FILTER mimics the BuildKit versions without the
    # type filter: they refuse that prune and the script must fall back.
    [[ -n "\${DOCKER_REJECTS_TYPE_FILTER:-}" && " \$* " == *" type!=exec.cachemount "* ]] && exit 1
    ;;
esac
exit 0
STUB
chmod +x "$TMP/bin/docker"

# The least env file the doctor accepts for a server profile.
ENV_FILE="$TMP/apo.env"
cat > "$ENV_FILE" <<'EOF'
APO_DEPLOYMENT_PROFILE=server
AUTH_SECRET=self-host-build-contract-secret-0123456789
EOF
chmod 600 "$ENV_FILE"

fail() { echo "FAIL: $*" >&2; exit 1; }
expect_call() { grep -qE -- "^$1\$" "$TMP/docker.log" || fail "docker was not called with: $2"; }

run_up() {
  : > "$TMP/docker.log"
  PATH="$TMP/bin:$PATH" APO_BUILD_CACHE_KEEP_GB=0 DOCKER_CONFIG_FAILS="${1:-}" \
    "$REPO_ROOT/scripts/self-host" up --env-file "$ENV_FILE" --build
}

echo "== up --build builds each image before starting"
run_up > "$TMP/up.log" 2>&1 || { cat "$TMP/up.log"; fail "up --build failed"; }
COMPOSE="compose --env-file $ENV_FILE -f $REPO_ROOT/docker-compose.yml -f $REPO_ROOT/docker-compose.server.yml"
expect_call "$COMPOSE config" "the compose files as -f arguments when reading the services to build"
expect_call "$COMPOSE build backend" "a build of the backend image"
expect_call "$COMPOSE build frontend" "a build of the frontend image"
expect_call "$COMPOSE up -d --no-build backend frontend" "a start without building, after the builds"

echo "== up --build stops when the compose config cannot be read"
: > "$TMP/docker.log"
if run_up 1 > "$TMP/up.log" 2>&1; then
  fail "up --build succeeded although the compose config could not be read"
fi
grep -q "could not read the services that build an image" "$TMP/up.log" \
  || { cat "$TMP/up.log"; fail "the error does not name the failed config read"; }
! grep -qE " (build|up) " "$TMP/docker.log" \
  || fail "containers were built or started without knowing what to build"

echo "== up --build caps the build cache and spares the package stores"
: > "$TMP/docker.log"
PATH="$TMP/bin:$PATH" APO_BUILD_CACHE_KEEP_GB=25 "$REPO_ROOT/scripts/self-host" \
  up --env-file "$ENV_FILE" --build > "$TMP/up.log" 2>&1 || { cat "$TMP/up.log"; fail "up --build failed"; }
expect_call "image prune -f" "a prune of the dangling images"
expect_call "builder prune -f --max-used-space 25GB --filter type!=exec.cachemount" \
  "a cache cap that leaves the pnpm, npm, and pip stores alone"
! grep -qE "^builder prune .*--keep-storage" "$TMP/docker.log" \
  || fail "the fallback prune ran although the current one succeeded"

echo "== up --build falls back to the plain cap where Docker lacks the type filter"
: > "$TMP/docker.log"
PATH="$TMP/bin:$PATH" APO_BUILD_CACHE_KEEP_GB=25 DOCKER_REJECTS_TYPE_FILTER=1 \
  "$REPO_ROOT/scripts/self-host" up --env-file "$ENV_FILE" --build > "$TMP/up.log" 2>&1 \
  || { cat "$TMP/up.log"; fail "up --build failed on the fallback prune"; }
expect_call "builder prune -f --keep-storage 25GB" "the plain cap as the fallback"

echo "== APO_BUILD_CACHE_KEEP_GB=0 skips the cleanup"
: > "$TMP/docker.log"
PATH="$TMP/bin:$PATH" APO_BUILD_CACHE_KEEP_GB=0 "$REPO_ROOT/scripts/self-host" \
  up --env-file "$ENV_FILE" --build > "$TMP/up.log" 2>&1 || { cat "$TMP/up.log"; fail "up --build failed"; }
! grep -qE " prune " "$TMP/docker.log" || fail "a prune ran although the cap was disabled"

echo "self-host build contract: ok"
