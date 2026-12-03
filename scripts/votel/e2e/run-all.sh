#!/usr/bin/env bash
# Full LOCAL staging-readiness cycle: disposable DB + mock Votel + both apps. Synthetic data only. Nothing leaves this machine.
# Prereq: disposable Postgres at 127.0.0.1:55432 (see docs/votel/STAGING-RUNBOOK.md §Local rehearsal), `npm i` in both repos.
set -uo pipefail
P="$(cd "$(dirname "$0")/../../.." && pwd)"; D="$(cd "$P/../growth-suite-dashboards" && pwd)"; E="$P/scripts/votel/e2e"
export E2E_CREDS=/tmp/e2e-creds.json PGURL=postgres://postgres@127.0.0.1:55432
psql "$PGURL/postgres" -qc "DROP DATABASE IF EXISTS votel_e2e WITH (FORCE)" -c "CREATE DATABASE votel_e2e"
( . "$E/env.sh"; cd "$P"; E2E_CREDS_OUT=$E2E_CREDS node --experimental-strip-types "$E/seed.mjs" 2>&1 | tail -n 1 )
pkill -f "mock-votel.mjs" 2>/dev/null; ( . "$E/env.sh"; nohup node "$E/mock-votel.mjs" >/tmp/mock.log 2>&1 & )
start() { pkill -f "next dev" 2>/dev/null; sleep 2
  ( . "$E/env.sh"; [ "$1" = off ] && unset VOTEL_PORTAL_POC VOTEL_WRITES_ENABLED; cd "$P"; nohup npx next dev -p 3100 >/tmp/portal.log 2>&1 & )
  ( . "$E/env-dash.sh"; [ "$1" = off ] && unset VOTEL_FORMS_ADMIN_ENABLED VOTEL_PORTAL_POC VOTEL_WRITES_ENABLED; cd "$D"; nohup npx next dev -p 3200 >/tmp/dash.log 2>&1 & )
  for i in $(seq 1 40); do curl -sf -o /dev/null http://localhost:3100/login && curl -sf -o /dev/null http://localhost:3200/staff && return 0; sleep 1; done; echo "servers did not start"; return 1; }
rc=0
start on || exit 1
node "$E/run-e2e.mjs"      | grep -E "^(PASS|FAIL)|passed" ; [ "${PIPESTATUS[0]}" = 0 ] || rc=1
node "$E/run-failures.mjs" | grep -E "^(PASS|FAIL)"        ; [ "${PIPESTATUS[0]}" = 0 ] || rc=1
REG_MODE=on node "$E/run-regression.mjs" | tail -n 1
start off || exit 1
REG_MODE=off node "$E/run-regression.mjs" | tail -n 1
REG_MODE=compare node "$E/run-regression.mjs" | grep -E "^(PASS|FAIL)|passed|statuses" ; [ "${PIPESTATUS[0]}" = 0 ] || rc=1
pkill -f "next dev"; pkill -f "mock-votel.mjs"
echo "overall: $([ $rc = 0 ] && echo PASS || echo FAIL)"; exit $rc
