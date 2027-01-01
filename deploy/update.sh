#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
Usage: bash deploy/update.sh [--with-tools]

Update the HomeCMS main branch, rebuild the Docker image and wait for CMS
health/readiness. Use --with-tools to also run the explicit site bootstrap.
HELP
}

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

main() {
  local with_tools=false
  case "${1:-}" in
    '') [[ $# -eq 0 ]] || { usage >&2; exit 2; } ;;
    --with-tools) [[ $# -eq 1 ]] || { usage >&2; exit 2; }; with_tools=true ;;
    -h|--help) [[ $# -eq 1 ]] || { usage >&2; exit 2; }; usage; return ;;
    *) usage >&2; exit 2 ;;
  esac

  cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
  [[ "$(git branch --show-current)" == main ]] || fail 'Check out the HomeCMS main branch first.'
  [[ -f .env ]] || fail 'The deployment .env is missing.'

  # The multi-site guide permits a local edit to compose.yml (sites.yml mount).
  # Keep it intact; Git will stop if an incoming change cannot be merged safely.
  git diff --cached --quiet || fail 'Commit or unstage staged changes before deploying.'
  git diff --quiet -- . ':(exclude)compose.yml' ||
    fail 'Resolve local tracked changes (other than compose.yml) before deploying.'

  docker compose version >/dev/null
  docker info >/dev/null
  local up_help
  up_help="$(docker compose up --help)"
  [[ "$up_help" == *--wait-timeout* ]] || fail 'Update Docker Compose to a version supporting up --wait-timeout.'

  echo '==> Updating HomeCMS from origin/main (fast-forward only)'
  git fetch origin main
  git merge-base --is-ancestor HEAD FETCH_HEAD ||
    fail 'Local main is ahead of or diverged from origin/main; resolve it manually.'
  git merge --ff-only --no-autostash --no-overwrite-ignore FETCH_HEAD

  echo "==> Building HomeCMS at $(git rev-parse --short HEAD)"
  docker compose --env-file .env config --quiet
  if [[ "$with_tools" == true ]]; then
    docker compose --env-file .env --profile tools config --quiet
  fi
  docker compose --env-file .env build --pull hugo-cms

  if [[ "$with_tools" == true ]]; then
    echo '==> Preparing explicitly allowed site toolchains and dependencies'
    docker compose --env-file .env --profile tools run --rm --no-deps --pull never tool-bootstrap
  fi

  echo '==> Starting HomeCMS and waiting for container health'
  if ! docker compose --env-file .env up -d --no-build --pull never --wait --wait-timeout 120 hugo-cms; then
    fail 'CMS did not become healthy. Inspect: docker compose ps; docker compose logs --tail=100 hugo-cms'
  fi

  echo '==> Checking CMS site readiness'
  if ! docker compose --env-file .env exec -T hugo-cms curl --fail --silent --show-error --max-time 10 --output /dev/null http://127.0.0.1:8080/ready; then
    fail 'CMS readiness check failed. Inspect: docker compose logs --tail=100 hugo-cms'
  fi

  docker compose --env-file .env ps hugo-cms
  echo "==> Deployed HomeCMS $(git rev-parse --short HEAD)"
}

# Parse the complete function before fetching: a fast-forward may replace this
# very script while it runs.
main "$@"
