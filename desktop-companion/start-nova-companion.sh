#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CMD="${1:-start}"
shift || true
exec node "$SCRIPT_DIR/nova-launcher.js" "$CMD" "$@"
