# Pulse

**See the heartbeat of your DBOS workflows.**

Pulse is a lightweight, self-hosted dashboard for applications built with [DBOS Transact](https://docs.dbos.dev) (TypeScript, Python, Go, or Java). Point it at your DBOS PostgreSQL system database—no SDK changes or app instrumentation required—to inspect workflows, steps, payloads, and queues, and optionally cancel, resume, or fork workflows.

> Independent open-source project, **not affiliated with or endorsed by DBOS, Inc.** ("DBOS" is a trademark of DBOS, Inc.)

![Pulse walkthrough — overview, live workflows, step timeline, and forking](docs/screenshots/demo.gif)

## Table of Contents

- [Quick Start](#quick-start)
  - [Connect to Your DBOS App (Docker)](#connect-to-your-dbos-app-docker)
  - [Try the Demo](#try-the-demo)
- [Features](#features)
- [Screenshots](#screenshots)
- [Requirements](#requirements)
- [Production Setup](#production-setup)
  - [1. Create a Read-Only Role](#1-create-a-read-only-role)
  - [2. Configure `config.yaml`](#2-configure-configyaml)
  - [3. Run with Docker Compose](#3-run-with-docker-compose)
- [Authentication & Permissions](#authentication--permissions)
- [Development](#development)
- [License](#license)

**Guides & References:**
- [Configuration reference (`config.example.yaml`)](config.example.yaml) — all YAML fields and environment variables
- [Authentication & RBAC guide (`docs/AUTH.md`)](docs/AUTH.md) — OIDC, GitHub, proxy, password auth, and per-app roles
- [Actions database grants (`docker/postgres/init.sh`)](docker/postgres/init.sh) — minimal PostgreSQL privileges for cancel/resume/fork
- [Security policy (`SECURITY.md`)](SECURITY.md) — vulnerability reporting

## Quick Start

### Connect to Your DBOS App (Docker)

Pass your DBOS **system database** URL (the same PostgreSQL URL passed to DBOS as `systemDatabaseUrl` / `system_database_url`):

```bash
docker run --rm -p 127.0.0.1:3000:3000 \
  -e DBOS_SYSTEM_DATABASE_URL='postgres://user:pass@host.docker.internal:5432/my_dbos_sys_db' \
  ghcr.io/klipitkas/pulse:latest
```

Already have `DBOS_SYSTEM_DATABASE_URL` in your app's `.env`?

```bash
docker run --rm -p 127.0.0.1:3000:3000 --env-file .env ghcr.io/klipitkas/pulse:latest
```

Open **http://127.0.0.1:3000** (on Linux, add `--add-host=host.docker.internal:host-gateway`).

| Optional env var | Purpose |
|---|---|
| `ACTIONS_ENABLED=true` | Enable cancel, resume, and fork |
| `PULSE_APP_NAME="My App"` | Display name in the sidebar |
| `PULSE_SCHEMA=my_schema` | Custom DBOS system schema (default: `dbos`) |
| `PULSE_APPLICATION_NAME=my_app` | Scope to one app on a shared system DB |

### Try the Demo

No DBOS app handy? Start Postgres, four live demo apps (TypeScript & Python), and Pulse locally:

```bash
git clone https://github.com/klipitkas/pulse.git && cd pulse
docker compose --profile app up -d
```

Open **http://127.0.0.1:3000**.

## Features

- **Overview:** hourly workflow volume by status, failure rate, p50/p95 durations, and period comparisons (24h / 7d).
- **Live workflows:** real-time updates over Server-Sent Events with filters for status, name, queue, version, executor, time range, and ID prefix.
- **Workflow detail:** timings, safely decoded inputs/outputs/errors (Python pickles are never executed), Gantt step timeline, child workflows, events, and messages.
- **Queues:** backlog, active vs. concurrency limit, oldest wait time, and queue health.
- **Actions (opt-in):** cancel, resume, and step-level fork with confirmation dialogs and an audit log.
- **Multi-app & RBAC:** monitor multiple apps from one instance with optional OIDC / GitHub / proxy / password login and per-app read/write roles with payload hiding.

## Screenshots

| Overview | Workflow Detail & Step Timeline |
|---|---|
| ![Overview](docs/screenshots/overview.png) | ![Workflow detail](docs/screenshots/workflow-detail.png) |

| Queues & Concurrency | Access Control (RBAC) |
|---|---|
| ![Queues](docs/screenshots/queues.png) | ![Access control](docs/screenshots/admin-access.png) |

## Requirements

| Component | Minimum |
|---|---|
| DBOS Transact (read) | TypeScript ≥ 4.26, Python ≥ 2.30 (Go and Java read paths also supported) |
| DBOS Transact (actions) | Cancel/resume: TS ≥ 5.7, Py ≥ 3.7 · Fork: TS ≥ 5.0, Py ≥ 3.0 |
| App system database | PostgreSQL (SQLite and DBOS Enterprise sharding are not supported) |
| Pulse database *(optional)* | PostgreSQL ≥ 15 (only needed for OIDC or per-app roles) |
| Runtime | Docker, or Node.js 24 (`npm ci && npm run build && npm start`) |

## Production Setup

### 1. Create a Read-Only Role

Run this against your app's **DBOS system database**:

```sql
CREATE ROLE pulse_ro LOGIN PASSWORD '…';
GRANT CONNECT ON DATABASE <system_db> TO pulse_ro;
GRANT USAGE ON SCHEMA dbos TO pulse_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA dbos TO pulse_ro;
ALTER DEFAULT PRIVILEGES FOR ROLE <app_db_role> IN SCHEMA dbos GRANT SELECT ON TABLES TO pulse_ro;
ALTER ROLE pulse_ro SET default_transaction_read_only = on;
```

*(Optional)* To enable cancel/resume/fork, create a `pulse_actions` role using the grants in [`docker/postgres/init.sh`](docker/postgres/init.sh), set `actionsDatabase` on the app, and set `server.actions: true`.

### 2. Configure `config.yaml`

Pulse loads the first file found at `$PULSE_CONFIG`, `./config.yaml`, or `/etc/pulse/config.yaml`. Use `${VAR}` to inject secrets from environment variables. See [`config.example.yaml`](config.example.yaml) for every option.

```yaml
server:
  actions: false # true to enable cancel / resume / fork

apps:
  - id: orders
    name: Orders API
    database: ${ORDERS_RO_URL}
    language: ts # ts | py | go | java
```

### 3. Run with Docker Compose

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

**Production checklist:**
- Put Pulse behind a TLS-terminating reverse proxy (Caddy, nginx, etc.) and enable an auth mode other than `none`.
- Keep SSE unbuffered on `/apps/:id/events` (Pulse sends `X-Accel-Buffering: no`, and falls back to polling if buffered).
- For OIDC, set `auth.publicUrl` to your external URL (callback: `<publicUrl>/auth/<provider>/callback`).
- Probes: `/healthz` (liveness, no DB calls) and `/readyz` (readiness, checks app DBs and Pulse DB).

## Authentication & Permissions

Set `auth.mode` in `config.yaml` (or `AUTH_MODE`):

| Mode | Use when |
|---|---|
| `none` *(default)* | Localhost or SSH tunnel only |
| `password` | Single admin password (`npm run hash-password`) |
| `proxy` | Upstream SSO proxy (oauth2-proxy, Cloudflare Access, etc.) |
| `oidc` | Team login via OIDC (Keycloak, Authentik, GitLab, …) or GitHub, with per-app `read`/`write` roles and payload hiding managed at `/admin` |

For provider setup, redirect URLs, and role details, see **[docs/AUTH.md](docs/AUTH.md)**.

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
