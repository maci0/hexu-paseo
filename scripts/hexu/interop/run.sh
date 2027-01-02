#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
ref=${UPSTREAM_PASEO_REF:-v0.23.2}
cache=${UPSTREAM_PASEO_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/hexu-paseo/interop}
mkdir -p "$cache"
cache=$(cd "$cache" && pwd -P)
case "$cache/" in
  "$root/"*) printf 'Use an upstream cache outside this checkout.\n' >&2; exit 1 ;;
esac
export CI=1 EXPO_NO_TELEMETRY=1 ELECTRON_SKIP_BINARY_DOWNLOAD=1 ONNXRUNTIME_NODE_INSTALL=skip LEFTHOOK=0

# Cache immutable inputs by commit. A branch override is resolved afresh on every run.
url=https://github.com/getpaseo/paseo.git
if [[ "$ref" == v0.23.2 ]]; then
  commit=c5fe6c9d1b3555a069217630cb24a47bd1f29877
elif [[ "$ref" =~ ^[0-9a-f]{40}$ ]]; then
  commit=$ref
else
  refs=$(git ls-remote --exit-code "$url" "refs/tags/$ref^{}" "refs/tags/$ref" "refs/heads/$ref")
  commit=$(printf '%s\n' "$refs" | awk '/\^{}$/ { print $1; found=1; exit } NR==1 { first=$1 } END { if (!found) print first }')
fi
upstream="$cache/$commit"
if [[ ! -f "$upstream/.interop-ready" ]]; then
  staging=$(mktemp -d "$cache/.build.XXXXXXXX")
  trap 'rm -rf -- "$staging"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  git -C "$staging" init -q
  git -C "$staging" fetch --depth 1 "$url" "$commit"
  git -C "$staging" checkout --detach FETCH_HEAD
  (
    cd "$staging"
    npm ci --prefer-offline --no-audit --no-fund
    npm run build:web --workspace=@getpaseo/app
  )
  touch "$staging/.interop-ready"
  # Rename without replacing a cache entry published by another run.
  node -e 'try { require("node:fs").renameSync(process.argv[1], process.argv[2]) } catch (e) { if (!["EEXIST", "ENOTEMPTY"].includes(e.code)) throw e }' "$staging" "$upstream"
  rm -rf -- "$staging"
  trap - EXIT INT TERM
fi
actual=$(git -C "$upstream" rev-parse HEAD)
if [[ "$actual" != "$commit" ]]; then
  printf 'Expected upstream commit %s but cache contains %s.\n' "$commit" "$actual" >&2
  exit 1
fi
printf 'Upstream Paseo %s (%s)\n' "$ref" "$actual"

cd "$root"
if [[ ! -f node_modules/.bin/tsx ]]; then
  npm ci --prefer-offline --no-audit --no-fund --include-workspace-root \
    --workspace=@getpaseo/protocol --workspace=@getpaseo/relay \
    --workspace=@getpaseo/highlight --workspace=@getpaseo/plugin \
    --workspace=@getpaseo/client --workspace=@getpaseo/builtin-plugins \
    --workspace=@getpaseo/server --workspace=@getpaseo/cli
fi
npm run build:server
if [[ -z "${PLAYWRIGHT_CHROMIUM_EXECUTABLE:-}" ]]; then
  node "$upstream/node_modules/playwright/cli.js" install chromium
fi

exec node scripts/hexu/interop/suite.mjs "$upstream"
