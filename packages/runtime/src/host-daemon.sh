#!/bin/sh
set -eu

# Private cgroup namespace + delegated host leaf keep every inner guest inside
# the outer container budget. This helper never receives guest-supplied code.
directory=$(dirname "$0")
node "$directory/host-cgroup.ts"

# An outer restart keeps this file but replaces the PID namespace. Preserve an
# actual daemon and discard only a stale registration, as in the host launcher.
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
exec dockerd --host=unix:///var/run/docker.sock --exec-opt native.cgroupdriver=cgroupfs
