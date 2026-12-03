#!/usr/bin/env bash
# Copies the PURE, shared Votel modules from the parent portal (canonical) into the
# dashboards repo. Usage: scripts/votel/sync-to-dashboards.sh /path/to/growth-suite-dashboards
# The dashboards copies are GENERATED: never edit them there.
set -euo pipefail
DEST="${1:?path to growth-suite-dashboards}"
SRC="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$DEST/lib/votel"
HDR="// GENERATED COPY — do not edit here. Canonical source: growth-suite-parent-portal/lib/votel/\n// Regenerate with growth-suite-parent-portal/scripts/votel/sync-to-dashboards.sh\n"
for f in types client form-adapter contact-fields; do
  { printf "$HDR"; sed "s#'../forms/types.ts'#'./portal-form-types.ts'#" "$SRC/lib/votel/$f.ts"; } > "$DEST/lib/votel/$f.ts"
done
{ printf "$HDR"; cat "$SRC/lib/forms/types.ts"; } > "$DEST/lib/votel/portal-form-types.ts"
# DB-test infrastructure (baseline schema, alias loader, the migrations under test)
T="$DEST/lib/votel/__tests__/db"; mkdir -p "$T/generated"
for f in baseline-schema.sql alias-hooks.mjs register-alias.mjs; do cp "$SRC/lib/votel/__tests__/db/$f" "$T/generated/$f"; done
cp "$SRC"/docs/votel/proposed-migrations/*.sql "$T/generated/"
echo "synced -> $DEST/lib/votel"
