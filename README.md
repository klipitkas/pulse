# Pulse

**See the heartbeat of your DBOS workflows.**

Pulse is a lightweight, self-hosted dashboard for [DBOS Transact](https://docs.dbos.dev) (TypeScript, Python, Go, and Java). Point it at your DBOS PostgreSQL system database—zero SDK changes or app instrumentation required—and immediately inspect workflows, step timelines, payloads, queues, and optionally cancel, resume, or fork workflows.

> Independent open-source project, **not affiliated with or endorsed by DBOS, Inc.** ("DBOS" is a trademark of DBOS, Inc.)

![Pulse workflows dashboard](docs/screenshots/workflows.png)

## Contents

- [Quick Start](#quick-start) · [Try the Demo](#try-the-demo) · [Features](#features) · [Production Setup](#production-setup) · [Authentication](#authentication) · [Requirements](#requirements) · [Development](#development)
- **Docs:** [Full config reference](config.example.yaml) · [Auth & RBAC guide](docs/AUTH.md) · [Actions SQL grants](docker/postgres/init.sh)

## Quick Start

Run Pulse in one command against your DBOS **system database** (the PostgreSQL URL you pass to DBOS as `systemDatabaseUrl` / `system_database_url`):

```bash
docker run --rm -p 127.0.0.1:3000:3000 \
  -e DBOS_SYSTEM_DATABASE_URL='postgres://user:pass@host.docker.internal:5432/my_dbos_sys_db' \
  ghcr.io/klipitkas/pulse:latest
```

Already have `DBOS_SYSTEM_DATABASE_URL` in your app's `.env`? Just pass `--env-file .env`:

```bash
docker run --rm -p 127.0.0.1:3000:3000 --env-file .env ghcr.io/klipitkas/pulse:latest
```

Open **http://127.0.0.1:3000** (on Linux, add `--add-host=host.docker.internal:host-gateway`).

- Want cancel / resume / fork enabled? Add `-e ACTIONS_ENABLED=true`.
- Custom app name, schema, or shared system DB? Add `-e PULSE_APP_NAME="My App"`, `-e PULSE_SCHEMA=my_schema`, or `-e PULSE_APPLICATION_NAME=my_app`.

### Try the Demo

No DBOS app handy? Spin up Postgres, four live demo apps (TypeScript & Python), and Pulse locally:

```bash
git clone https://github.com/klipitkas/pulse.git && cd pulse
docker compose --profile app up -d
```

Open **http://127.0.0.1:3000**.

## Features

- **Overview:** hourly volume by status, failure rate, p50/p95 durations, and period comparisons (24h / 7d).
- **Live workflows:** real-time updates over SSE with filters for status, name, queue, version, executor, time range, and ID prefix.
- **Workflow detail:** timings, safely decoded inputs/outputs/errors (Python pickles are never executed), Gantt step timeline, child workflows, events, and messages.
- **Queues:** backlog, active vs. concurrency limit, oldest wait time, and queue health.
- **Actions (opt-in):** cancel, resume, and step-level fork with confirmation dialogs and an audit log.
- **Multi-app & RBAC:** monitor multiple apps from one instance with optional OIDC / GitHub / proxy / password login and per-app read/write roles with payload hiding.

![Forking a workflow from a chosen step](docs/screenshots/fork-dialog.png)

## Production Setup

For teams or multiple apps, use a read-only Postgres role, a `config.yaml`, and Docker Compose.

<details>
<summary><strong>1. Create a read-only Postgres role (recommended)</strong></summary>

Run this against your DBOS system database:

```sql
CREATE ROLE pulse_ro LOGIN PASSWORD '…';
GRANT CONNECT ON DATABASE <system_db> TO pulse_ro;
GRANT USAGE ON SCHEMA dbos TO pulse_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA dbos TO pulse_ro;
ALTER DEFAULT PRIVILEGES FOR ROLE <app_db_role> IN SCHEMA dbos GRANT SELECT ON TABLES TO pulse_ro;
ALTER ROLE pulse_ro SET default_transaction_read_only = on;
```

*(Optional)* For cancel/resume/fork, create a `pulse_actions` role using the minimal grants in [`docker/postgres/init.sh`](docker/postgres/init.sh), set `actionsDatabase` on the app, and set `server.actions: true`.

</details>

**2. Create `config.yaml`** (see [`config.example.yaml`](config.example.yaml) for every option; `${VAR}` injects secrets from env):

```yaml
server:
  actions: false # true to enable cancel / resume / fork

apps:
  - id: orders
    name: Orders API
    database: ${ORDERS_RO_URL}
    language: ts # ts | py | go | java
```

**3. Run with Docker Compose:**

```yaml
services:
  pulse:
    image: ghcr.io/klipitkas/pulse:latest
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    ports: ["127.0.0.1:3000:3000"]
    volumes:
      - ./config.yaml:/etc/pulse/config.yaml:ro
    environment:
      ORDERS_RO_URL: ${ORDERS_RO_URL}
```

**Checklist when exposing to a team:**
- Put Pulse behind a TLS reverse proxy (Caddy, nginx, etc.) and set `auth.mode` to something other than `none`.
- Keep SSE unbuffered on `/apps/:id/events` (Pulse sends `X-Accel-Buffering: no`, and falls back to polling if buffered).
- For OIDC, set `auth.publicUrl` to your external URL (callback: `<publicUrl>/auth/<provider>/callback`).
- Health probes: `/healthz` (liveness) and `/readyz` (readiness).

## Authentication

Set `auth.mode` in `config.yaml` (or `AUTH_MODE`):

- `none` *(default)* — no login; for localhost or SSH tunnels.
- `password` — single admin password (`npm run hash-password`).
- `proxy` — trust headers from an upstream SSO proxy (oauth2-proxy, Cloudflare Access, etc.).
- `oidc` — team sign-in via OIDC (Keycloak, Authentik, GitLab, …) or GitHub, with per-app `read`/`write` roles and payload hiding managed at `/admin`.

See **[docs/AUTH.md](docs/AUTH.md)** for provider configs and role setup.

## Requirements

| Component | Minimum |
|---|---|
| DBOS Transact (read) | TypeScript ≥ 4.26, Python ≥ 2.30 (Go and Java also supported) |
| DBOS Transact (actions) | Cancel/resume: TS ≥ 5.7, Py ≥ 3.7 · Fork: TS ≥ 5.0, Py ≥ 3.0 |
| System database | PostgreSQL (SQLite and DBOS Enterprise sharding are not supported) |
| Pulse database *(optional)* | PostgreSQL ≥ 15 (only needed for OIDC or per-app roles) |
| Runtime | Docker, or Node.js 24 (`npm ci && npm run build && npm start`) |

## Development

```bash
nvm use                   # Node 24
npm install
docker compose up -d      # Postgres on :5433 + 4 demo apps
npm run dev               # Pulse on :3000
npm run dev:fake          # No DB needed: fake data on :3100, gallery at /_components
npm run check             # Lint + typecheck + unit tests
npm run test:integration  # Integration tests against demo apps (Keycloak needs --profile auth)
```

## License

[MIT](LICENSE). Bundled fonts (Geist, Geist Mono) are under the SIL Open Font License; htmx is under the 0BSD license.
