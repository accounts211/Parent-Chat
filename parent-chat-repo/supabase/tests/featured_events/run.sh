#!/usr/bin/env bash
# Runs the featured-events checks against a throwaway local Postgres database.
# Usage: PGHOST=... PGPORT=... PGUSER=postgres ./run.sh
# Never point this at the live Supabase project: it creates and drops a database.
set -euo pipefail
cd "$(dirname "$0")/../../.."
DB=featured_events_test
dropdb --if-exists "$DB" >/dev/null
createdb "$DB"
P="psql -q -d $DB -v ON_ERROR_STOP=1"
$P -f supabase/tests/featured_events/supabase_stub.sql
$P -f backend/schema.sql 2>/dev/null
for f in supabase/migrations/*.sql; do $P -f "$f" 2>/dev/null; done
psql -d "$DB" -f supabase/tests/featured_events/test.sql
