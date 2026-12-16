#!/bin/sh
set -eu

# The shared launcher prepares only this managed host's private budget tree.
# It replaces its shell with dockerd, preserving the existing daemon lifecycle.
sh packages/runtime/src/host-daemon.sh > /tmp/omniweaver-dockerd.log 2>&1 &
daemon=$!
application=''
shutdown() {
  if [ -n "$application" ]; then kill -TERM "$application" 2>/dev/null || true
  else kill -TERM "$daemon" 2>/dev/null || true; fi
}
cleanup() { kill -TERM "$daemon" 2>/dev/null || true; wait "$daemon" 2>/dev/null || true; }
trap shutdown INT TERM
trap cleanup EXIT
attempt=0
until docker info >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 60 ] || ! kill -0 "$daemon" 2>/dev/null; then
    echo 'SANDBOX_DAEMON_UNAVAILABLE' >&2
    exit 1
  fi
  sleep 1
done
image="${RUNTIME_IMAGE:-omniweaver-executor:node24}"
if [ "$image" = 'omniweaver-executor:node24' ]; then
  # Cache by the trusted build recipe, including its base image. Ordinary starts
  # must not depend on registry availability; changing the recipe rebuilds it.
  base="${NODE_IMAGE:-node:24.19.0-bookworm-slim}"
  recipe=$( { cat packages/runtime/Dockerfile; printf '\n%s\n' "$base"; } | sha256sum | cut -d ' ' -f 1)
  cached=$(docker image inspect --format '{{index .Config.Labels "org.omniweaver.executor.recipe"}}' "$image" 2>/dev/null || true)
  if [ "$cached" != "$recipe" ]; then
    echo 'Preparing the isolated Node/gVisor executor...'
    docker build -q --build-arg "NODE_IMAGE=$base" \
      --label "org.omniweaver.executor.recipe=$recipe" \
      -f packages/runtime/Dockerfile -t "$image" packages/runtime >/dev/null
  fi
else
  docker image inspect "$image" >/dev/null 2>&1 || docker pull "$image" >/dev/null
fi
echo 'Isolated executor ready.'
mkdir -p "$RUNTIME_DATA_DIR"
chmod 0700 "$RUNTIME_DATA_DIR"
"$@" &
application=$!
set +e
wait "$application"
status=$?
if kill -0 "$application" 2>/dev/null; then wait "$application"; status=$?; fi
exit "$status"
