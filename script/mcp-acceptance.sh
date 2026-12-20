#!/bin/sh
# Small-model acceptance run for the live /mcp/ekubo catalog, using the Cloud
# Wallet harness (cloud-wallet scripts/mcp-acceptance.ts). DCA order lookup
# needs the advanced endpoint. The Cloud Wallet
# catalog is added because handoff scenarios end in wallet tools, and the Curve
# and Merkl catalogs because the Curve scenarios must pick between them.
# CLOUD_WALLET_DIR: a cloud-wallet checkout with dependencies installed
# (default ../cloud-wallet). MCP_ORIGIN: the deployment serving every catalog
# (default production; set it to a staging origin before a release).
# MCP_URL: overrides the Ekubo catalog alone.
# Extra arguments go to the harness, e.g. --cf, --models, --only, --out.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
cloud_wallet=${CLOUD_WALLET_DIR:-$here/../cloud-wallet}
origin=${MCP_ORIGIN:-https://mcp.ekubo.org}
exec npm --prefix "$cloud_wallet" run --silent test:mcp-acceptance -- \
  --catalog "${MCP_URL:-$origin/mcp/ekubo}" \
  --catalog "$origin/mcp/ekubo-advanced" \
  --catalog "$origin/mcp/curve" \
  --catalog "$origin/mcp/merkl" \
  --catalog cloud-wallet \
  --scenarios "$here/test/mcp-acceptance/scenarios.json" \
  "$@"
