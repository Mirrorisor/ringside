#!/usr/bin/env bash
# Pull the latest code, rebuild and restart. Run on the droplet:  bash deploy/update.sh
# The database lives in a Docker volume, so an update never touches it.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
[ -f .env ] || { echo "deploy/.env is missing: cp .env.example .env and edit it first." >&2; exit 1; }
git pull --ff-only
docker compose build
docker compose up -d --remove-orphans
docker image prune -f
docker compose ps
