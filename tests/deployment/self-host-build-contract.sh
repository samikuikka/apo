#!/usr/bin/env bash
# Contract: `scripts/self-host up --build` rebuilds every service that has an
# image build, and a compose config it cannot read stops the command. A deploy
# that starts the previous images and prints "up: started" looks like a success.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# A stub docker: every call is logged on one line, and a call that renders the
# config (without --quiet) lists two services that build an image.
# DOCKER_CONFIG_FAILS makes that render fail, as docker does for a bad argument.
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

echo "self-host build contract: ok"
