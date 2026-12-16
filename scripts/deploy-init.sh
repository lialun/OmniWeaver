#!/bin/sh
# Generate credentials for a NEW installation. Never rotate an existing instance implicitly.
set -eu
umask 077
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
overlay=
case "${1:-}" in
  --small) overlay=compose.small.yaml; shift ;;
  --2g) overlay=compose.2g.yaml; shift ;;
  --4g) overlay=compose.4g.yaml; shift ;;
esac
target=${1:-.env}
if [ "$#" -gt 1 ] || [ "${target#--}" != "$target" ]; then
  echo 'Usage: sh scripts/deploy-init.sh [--small|--2g|--4g] [new-env-path]' >&2
  exit 1
fi
if [ -e "$target" ] || [ -L "$target" ]; then
  echo 'ENV_EXISTS: keep the existing configuration; initialization never overwrites it.' >&2
  exit 1
fi
command -v openssl >/dev/null 2>&1 || { echo 'OPENSSL_REQUIRED' >&2; exit 1; }
OW_INIT_TOKEN=$(openssl rand -hex 32)
OW_INIT_KEY=$(openssl rand -hex 32)
OW_INIT_PASSWORD=$(openssl rand -hex 32)
export OW_INIT_TOKEN OW_INIT_KEY OW_INIT_PASSWORD
# noclobber also protects a file created after the initial check.
(set -C; : > "$target") || exit 1
trap 'rm -f -- "$target"' HUP INT TERM
if ! awk -v overlay="$overlay" '
  /^COMPOSE_FILE=/ && overlay != "" { print $0 ":" overlay; next }
  /^API_TOKEN=/ { print "API_TOKEN=" ENVIRON["OW_INIT_TOKEN"]; next }
  /^POSTGRES_PASSWORD=/ { print "POSTGRES_PASSWORD=" ENVIRON["OW_INIT_PASSWORD"]; next }
  /^# SECRETS_KEY=/ { print "SECRETS_KEY=" ENVIRON["OW_INIT_KEY"]; next }
  /^DATABASE_URL=/ { print "DATABASE_URL=postgresql://omniweaver:" ENVIRON["OW_INIT_PASSWORD"] "@127.0.0.1:5432/omniweaver"; next }
  { print }
' "$root/.env.example" > "$target"; then rm -f -- "$target"; exit 1; fi
chmod 600 "$target"
unset OW_INIT_TOKEN OW_INIT_KEY OW_INIT_PASSWORD
trap - HUP INT TERM
echo 'Created new environment configuration (mode 0600). Keep an encrypted backup; credentials were not printed.'
