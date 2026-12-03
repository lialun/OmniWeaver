#!/bin/sh
set -eu

# The inner daemon is private to this trusted Linux host. Never publish TCP or
# mount the outer Docker socket. Guest containers cannot access this socket.
# A container restart retains this file but replaces its PID namespace. A reused
# PID must not make dockerd mistake an unrelated process for its old daemon.
if [ -f /var/run/docker.pid ]; then
  previous_pid=$(cat /var/run/docker.pid)
  case "$previous_pid" in
    ''|*[!0-9]*) ;;
    *)
      previous_executable=$(readlink "/proc/$previous_pid/exe" 2>/dev/null || true)
      case "$previous_executable" in
        */dockerd|*/dockerd\ \(deleted\))
          echo 'SANDBOX_DAEMON_ALREADY_RUNNING' >&2
          exit 1
          ;;
      esac
      ;;
  esac
  rm -f /var/run/docker.pid
fi
dockerd --host=unix:///var/run/docker.sock > /tmp/omniweaver-dockerd.log 2>&1 &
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
