#!/usr/bin/env bash
# Production deploy pipeline for TrafficLab.
#
# Order is deliberate: apply remote D1 migrations BEFORE deploying the new
# worker code, so schema and code ship together. The web bundle is built in
# between because wrangler uploads packages/web/dist through the ASSETS binding.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$ROOT"

# D1 binding name from packages/worker/wrangler.toml.
D1_BINDING="${D1_BINDING:-DB}"

echo "==> Applying D1 migrations (remote binding: ${D1_BINDING})"
# `--force` skips the interactive confirm so non-TTY CI runs never hang.
pnpm --filter worker exec wrangler d1 migrations apply "$D1_BINDING" --remote --force

echo "==> Building web assets"
pnpm --filter web build

echo "==> Deploying worker and assets"
pnpm --filter worker exec wrangler deploy

echo "==> Deploy complete"
