#!/usr/bin/env bash
# Deploys one commit's image: bash deploy.sh <40-hex git SHA>
# Rolls back to the previous TAG if the API isn't healthy within 60 s, or the worker keeps crashing.
# Prints no container logs: the repo is public, so its Actions output is too.
set -euo pipefail

IMAGE=ghcr.io/anirudhkm-cs/codeduel

# Require one argument, and reject it unless it's 40 hex characters
if [[ $# -ne 1 || ! $1 =~ ^[0-9a-f]{40}$ ]]; then
  echo "usage: $0 <40-character git SHA>" >&2
  exit 2
fi
new=$1

# cd to this script's folder, so compose finds .env and the compose file
cd "$(dirname "${BASH_SOURCE[0]}")"

compose() { docker compose -f docker-compose.prod.yml "$@"; }

# Writes TAG into .env
set_tag() { sed -i "s|^TAG=.*|TAG=$1|" .env; }

# True once the api container reports healthy; gives up after 60 s
wait_healthy() {
  local id status
  for _ in $(seq 30); do
    id=$(compose ps -q api)
    if [[ -n $id ]]; then
      status=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$id")
      [[ $status == healthy ]] && return 0
    fi
    sleep 2
  done
  return 1
}

# True if the worker runs for 10 s without restarting. It has no healthcheck, and with it
# down the site looks fine but nothing is judged. Skipped where its profile is off.
worker_stays_up() {
  local id first state
  compose config --services | grep -qx worker || return 0
  id=$(compose ps -q worker)
  [[ -n $id ]] || return 1
  first=$(docker inspect -f '{{.RestartCount}}' "$id")
  for _ in $(seq 5); do
    sleep 2
    state=$(docker inspect -f '{{.State.Running}} {{.State.Restarting}} {{.RestartCount}}' "$id")
    [[ $state == "true false $first" ]] || return 1
  done
}

# Start whatever TAG says, and check that it works
start() { compose up -d --remove-orphans && wait_healthy && worker_stays_up; }

# Remember the current TAG from .env. Without one there'd be nothing to roll back to.
old=$(grep -m1 '^TAG=' .env | cut -d= -f2- || true)
if [[ -z $old ]]; then
  echo "No TAG in .env: set it to the version that's running" >&2
  exit 2
fi
echo "Deploying $new (was: $old)"

# Pull the new image BEFORE changing anything that's running.
# A variable set in the shell beats the one in .env. Every app service uses
# the same image, so pulling api's is enough.
TAG=$new compose pull api

# Set TAG in .env, so a restart keeps this version; then up -d.
# `up -d` runs migrate and seed first, and fails if either fails or the API
# turns unhealthy (Caddy waits on it), so that failure also rolls back.
set_tag "$new"
if start; then
  echo "Deployed $new"
else
  # Keep the failed run's logs on the server: the rollback replaces its containers
  (umask 077 && compose logs --no-color --tail 200 api worker migrate seed > last-failed-deploy.log 2>&1) || true
  echo "$new doesn't work; rolling back to $old" >&2
  echo "Its logs are on the server, in deploy/last-failed-deploy.log" >&2
  set_tag "$old"
  if start; then
    echo "Rolled back: $old is running" >&2
  else
    echo "ROLLBACK FAILED: the site may be down" >&2
  fi
  exit 1
fi

# The Caddyfile is mounted, so Caddy only sees a change when told. A bad one is refused and
# the old settings stay, but it would stop Caddy at its next restart, so fail loudly.
if ! compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
  echo "$new is running, but Caddy refused deploy/Caddyfile: fix it and deploy again" >&2
  exit 1
fi

# Redeploying the same commit: the previous image is still the one to go back to
[[ $new == "$old" ]] && exit 0

# Remove old images, but keep the new one and the previous one.
# rm refuses images a container still uses, so ignore its errors.
docker image ls "$IMAGE" --format '{{.Tag}}' | while read -r tag; do
  case $tag in
    "$new" | "$old" | '<none>') ;;
    *) docker image rm "$IMAGE:$tag" >/dev/null 2>&1 || true ;;
  esac
done
docker image prune -f >/dev/null
