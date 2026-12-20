#!/usr/bin/env bash
# Disposable LOCAL Postgres for the pgEventStore integration harness. No secrets: loopback only, trust auth, throwaway dir.
# usage: scripts/pgstore-it/local-pg.sh start|stop   (prints PG_STORE_IT_URL on start)
set -euo pipefail
BIN=${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)}
DIR=${PGSTORE_IT_DIR:-/tmp/pgstore-it-cluster}
PORT=${PGSTORE_IT_PORT:-54329}
DB=pgstore_it_$(basename "$DIR" | tr -c 'a-z0-9' '_' | cut -c1-20)
RUN() { if [ "$(id -u)" = 0 ]; then runuser -u postgres -- "$@"; else "$@"; fi; }
case "${1:-}" in
  start)
    [ -d "$DIR" ] && { echo "refusing: $DIR exists (stop first)" >&2; exit 1; }
    mkdir -p "$DIR"; [ "$(id -u)" = 0 ] && chown postgres "$DIR"
    RUN "$BIN/initdb" -D "$DIR/data" -A trust -U postgres >/dev/null
    RUN "$BIN/pg_ctl" -D "$DIR/data" -o "-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=$DIR" -l "$DIR/log" -w start >/dev/null
    RUN "$BIN/createdb" -h 127.0.0.1 -p "$PORT" -U postgres "$DB"
    # minimal parent table (the real `schools` has more columns; the store only needs the FK target)
    RUN "$BIN/psql" -h 127.0.0.1 -p "$PORT" -U postgres -d "$DB" -q -v ON_ERROR_STOP=1 -c "create table schools (id uuid primary key default gen_random_uuid(), name text not null)"
    # the REAL migration DDL for the three event tables (extracted verbatim from the dashboards repo's migration 125)
    SQL=$(python3 - "${MIGRATION_125:?set MIGRATION_125 to the path of 125_guardian_access_and_event_inbox.sql}" <<'PY'
import sys; s=open(sys.argv[1]).read()
a=s.index('create table if not exists votel_event_endpoint'); b=s.index('alter table guardian_student_access enable')
print(s[a:b])
PY
)
    printf '%s\n' "$SQL" | RUN "$BIN/psql" -h 127.0.0.1 -p "$PORT" -U postgres -d "$DB" -q -v ON_ERROR_STOP=1
    echo "postgresql://postgres@127.0.0.1:$PORT/$DB" ;;
  stop) RUN "$BIN/pg_ctl" -D "$DIR/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$DIR" ;;
  *) echo "usage: $0 start|stop" >&2; exit 2 ;;
esac
