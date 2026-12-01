#!/usr/bin/env bash
# Runs once, on first start of an empty data directory (docker-entrypoint-initdb.d).
# Creates one DBOS system database per demo app and the roles Pulse uses.
#
#   dbos_app       login role the demo apps connect as; owns the `dbos` schema and every table DBOS creates.
#   pulse_ro       read-only role for Pulse views: SELECT on everything in `dbos`, including tables
#                  created later by DBOS migrations (via ALTER DEFAULT PRIVILEGES FOR ROLE dbos_app).
#   pulse_actions  role for Pulse actions (DBOSClient cancel/resume/fork) and the audit log.
#   pulse_app      Pulse's own database role (PULSE_DATABASE_URL): owns databases pulse_app_dev (the dev server)
#                  and pulse_app_test (unit tests wipe it); Pulse creates and migrates schema `pulse_app` itself.
#
# Idempotent: re-run it against a running stack to (re)apply roles and grants without touching data:
#   docker compose exec -T postgres bash /docker-entrypoint-initdb.d/10-init.sh
set -euo pipefail

DATABASES=(demo_ts4 demo_ts5 demo_py2 demo_py3)

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<'SQL'
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbos_app') THEN CREATE ROLE dbos_app LOGIN PASSWORD 'dbos_app'; END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pulse_ro') THEN CREATE ROLE pulse_ro LOGIN PASSWORD 'pulse_ro'; END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pulse_actions') THEN CREATE ROLE pulse_actions LOGIN PASSWORD 'pulse_actions'; END IF;
  END $$;
  ALTER ROLE pulse_ro SET default_transaction_read_only = on;
SQL

for db in "${DATABASES[@]}"; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '${db}'" | grep -q 1 \
    || psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres -c "CREATE DATABASE ${db} OWNER dbos_app"

  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$db" <<'SQL'
    -- DBOS Python < 3 runs CREATE EXTENSION "uuid-ossp" in its first migration; pre-create it as superuser.
    CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

    -- Pre-create the system schema owned by the app role. DBOS migrations use CREATE SCHEMA IF NOT EXISTS
    -- (TS) or check information_schema.schemata first (Python), so an existing schema is accepted.
    CREATE SCHEMA IF NOT EXISTS dbos AUTHORIZATION dbos_app;

    GRANT USAGE ON SCHEMA dbos TO pulse_ro;
    GRANT SELECT ON ALL TABLES IN SCHEMA dbos TO pulse_ro;
    ALTER DEFAULT PRIVILEGES FOR ROLE dbos_app IN SCHEMA dbos GRANT SELECT ON TABLES TO pulse_ro;

    -- ---------- pulse_actions ----------
    -- Exactly what @dbos-inc/dbos-sdk 5.7.0 DBOSClient needs for cancelWorkflow / resumeWorkflow / forkWorkflow
    -- (derived from its SQL; see src/actions/columns.ts for the per-column list and source lines). It calls no
    -- functions (no EXECUTE) and touches no sequences.
    --   workflow_status          SELECT, INSERT, UPDATE  cancel/resume UPDATE … RETURNING, resume existence check,
    --                                                    cancel cascade (parent_workflow_id), fork read + insert + was_forked_from
    --   workflow_input           SELECT, INSERT          fork copies the inputs
    --   operation_outputs        SELECT, INSERT          fork copies steps < startStep
    --   streams                  SELECT, INSERT          fork copies streams < startStep
    --   workflow_events_history  SELECT, INSERT          fork copies event history < startStep
    --   workflow_events          INSERT                  fork writes the latest event values (read from history)
    -- Tables appear when the app first migrates (after this script on a fresh volume), and older schemas lack some
    -- (workflow_input), so the grants are applied by a function that runs now and again from an event trigger after
    -- every CREATE TABLE in `dbos`. It revokes first, so the result is always exactly this list.
    GRANT USAGE ON SCHEMA dbos TO pulse_actions;
    -- An earlier version of this script granted SELECT, INSERT, UPDATE on all future tables; undo that.
    ALTER DEFAULT PRIVILEGES FOR ROLE dbos_app IN SCHEMA dbos REVOKE ALL ON TABLES FROM pulse_actions;

    -- Pulse's own schema for pulse.audit_log, owned by the actions role (so it needs no CREATE on the database).
    CREATE SCHEMA IF NOT EXISTS pulse AUTHORIZATION pulse_actions;

    -- Owned by the superuser, not by dbos_app or pulse_actions, so neither can replace the definer function.
    CREATE SCHEMA IF NOT EXISTS pulse_grants;
    REVOKE ALL ON SCHEMA pulse_grants FROM PUBLIC;

    CREATE OR REPLACE FUNCTION pulse_grants.apply_actions_grants() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
    DECLARE
      t record;
    BEGIN
      IF to_regnamespace('dbos') IS NULL THEN RETURN; END IF;
      FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'dbos' AND c.relkind IN ('r', 'p') LOOP
        EXECUTE format('REVOKE ALL ON dbos.%I FROM pulse_actions', t.relname);
      END LOOP;
      FOR t IN SELECT * FROM (VALUES
          ('workflow_status', 'SELECT, INSERT, UPDATE'),
          ('workflow_input', 'SELECT, INSERT'),
          ('operation_outputs', 'SELECT, INSERT'),
          ('streams', 'SELECT, INSERT'),
          ('workflow_events_history', 'SELECT, INSERT'),
          ('workflow_events', 'INSERT')) AS g(tbl, privs) LOOP
        IF to_regclass(format('dbos.%I', t.tbl)) IS NOT NULL THEN
          EXECUTE format('GRANT %s ON dbos.%I TO pulse_actions', t.privs, t.tbl);
        END IF;
      END LOOP;
    END $$;
    REVOKE ALL ON FUNCTION pulse_grants.apply_actions_grants() FROM PUBLIC;

    CREATE OR REPLACE FUNCTION pulse_grants.on_create_table() RETURNS event_trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
    BEGIN
      IF EXISTS (SELECT FROM pg_event_trigger_ddl_commands() WHERE schema_name = 'dbos') THEN
        PERFORM pulse_grants.apply_actions_grants();
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- Never break a DBOS migration over a Pulse grant.
      RAISE WARNING 'pulse_grants: could not apply pulse_actions grants: %', SQLERRM;
    END $$;
    REVOKE ALL ON FUNCTION pulse_grants.on_create_table() FROM PUBLIC;

    DROP EVENT TRIGGER IF EXISTS pulse_actions_grants;
    CREATE EVENT TRIGGER pulse_actions_grants ON ddl_command_end WHEN TAG IN ('CREATE TABLE')
      EXECUTE FUNCTION pulse_grants.on_create_table();

    SELECT pulse_grants.apply_actions_grants();
SQL
done

# ---------- Pulse's own database (users, sessions, grants): role pulse_app, password pulse_app_dev (dev only).
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<'SQL'
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pulse_app') THEN CREATE ROLE pulse_app LOGIN PASSWORD 'pulse_app_dev'; END IF;
  END $$;
SQL
for db in pulse_app_dev pulse_app_test; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '${db}'" | grep -q 1 \
    || psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres -c "CREATE DATABASE ${db} OWNER pulse_app"
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$db" -c "REVOKE ALL ON DATABASE ${db} FROM PUBLIC; GRANT CONNECT, TEMP ON DATABASE ${db} TO pulse_app;"
done
