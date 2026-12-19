#!/usr/bin/env bash
# Deploys the demo: typecheck, test, deploy the Worker, check that it answers. Cloudflare's
# Workers Builds runs this on every merge to main that touches the demo (its deploy
# command). By hand it needs a signed-in wrangler.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

if [[ -n "${WORKERS_CI_BRANCH:-}" && "$WORKERS_CI_BRANCH" != main ]]; then
  echo "Only main deploys (this is $WORKERS_CI_BRANCH)." >&2
  exit 1
fi

bun install --frozen-lockfile
cd apps/demo
bun run typecheck
bun test

# With no terminal (Workers Builds), wrangler under Bun can stop without deploying and
# still exit 0, so it runs under Node where there is one.
wrangler() {
  if command -v node >/dev/null; then node "$ROOT/node_modules/wrangler/bin/wrangler.js" "$@"
  else bun --bun "$ROOT/node_modules/.bin/wrangler" "$@"; fi
}
out="$(wrangler deploy --message "$(git rev-parse --short HEAD)${WORKERS_CI:+ from main}" 2>&1)" || { echo "$out"; exit 1; }
echo "$out"
grep -q "Current Version ID" <<<"$out" || { echo "wrangler didn't deploy (no new version)." >&2; exit 1; }
curl -fsS --retry 5 --retry-all-errors https://strata-demo.seinsehal.workers.dev/api/info && echo
