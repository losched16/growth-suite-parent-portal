#!/usr/bin/env bash
# OPERATOR-RUN: runs the pgEventStore harness against STAGING only. The connection string is read silently from the
# terminal, exported to this process only, and never printed or written. The harness's guard refuses anything that is
# not the exact staging project (ref anfyqupiwzoeemgmdxhd) and verifies the connected role/tables before any write.
set -euo pipefail
cd "$(dirname "$0")/../.."
read -r -s -p "Staging connection string for role pgit_role (input hidden): " PG_STORE_IT_URL; echo
export PG_STORE_IT_URL PG_STORE_IT=1 PG_STORE_IT_TARGET=staging PG_STORE_IT_STAGING_REF=anfyqupiwzoeemgmdxhd GS_ENVIRONMENT=staging
npm run test:pgstore-it 2>&1 | sed -E 's#postgres(ql)?://[^ ]+#postgres://[redacted]#g'
