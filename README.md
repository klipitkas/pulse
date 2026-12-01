# Pulse

**See the heartbeat of your DBOS workflows.**

Pulse is a lightweight, self-hosted dashboard for applications built with [DBOS Transact](https://docs.dbos.dev) (TypeScript, Python, Go, or Java). It connects directly to your app's DBOS system database—no SDK changes or app instrumentation required—so you can inspect workflows, steps, and queues, and optionally cancel, resume, or fork workflows.

> Independent project, **not affiliated with or endorsed by DBOS, Inc.** ("DBOS" is a trademark of DBOS, Inc.)

![Pulse workflows dashboard](docs/screenshots/workflows.png)

## Table of Contents

- [Features](#features)
- [Requirements](#requirements)
- [Quick Start (Demo)](#quick-start-demo)
- [Connect Your App](#connect-your-app)
- [Configuration](#configuration)
- [Deploy](#deploy)
- [Development](#development)
- [License](#license)

**Guides & References:**
- [Configuration reference](config.example.yaml) — all YAML fields and environment variables
- [Authentication & permissions](docs/AUTH.md) — OIDC, GitHub, proxy, password auth, and per-app roles
- [Actions database grants](docker/postgres/init.sh) — minimal PostgreSQL privileges for cancel/resume/fork

## Features

- **Overview:** workflow volume by status, failure rate, p50/p95 durations, and period-over-period comparisons (24h / 7d).
- **Workflows:** live-updating list (via SSE) with filters for status, name, queue, version, executor, time range, and ID prefix.
- **Workflow detail:** timings, safely decoded inputs/outputs/errors (Python pickles are never executed), step timeline, child workflows, events, and messages.
- **Queues:** backlog, active vs. concurrency limit, oldest wait time, and queue health.
- **Actions (opt-in):** cancel, resume, and fork workflows from a specific step, with confirmation dialogs and an audit log.
- **Multi-app & access control:** monitor multiple apps from one instance with optional sign-in (OIDC, GitHub, auth proxy, or password) and per-app read/write roles.

![Forking a workflow from a chosen step](docs/screenshots/fork-dialog.png)

## Requirements

| Component | Minimum |
|---|---|
| DBOS Transact (read) | TypeScript ≥ 4.26, Python ≥ 2.30 (Go and Java read paths also supported) |
| DBOS Transact (actions) | Cancel/resume: TS ≥ 5.7, Py ≥ 3.7 · Fork: TS ≥ 5.0, Py ≥ 3.0 |
| App system database | PostgreSQL (SQLite and DBOS Enterprise sharding are not supported) |
| Pulse database *(optional)* | PostgreSQL ≥ 15 (only needed for OIDC or per-app roles) |
| Runtime | Docker, or Node.js 24 |

## Quick Start (Demo)

Run Postgres, four demo DBOS apps (TS & Python), and Pulse locally:

```bash
git clone https://github.com/klipitkas/pulse.git && cd pulse
docker compose up -d
docker compose --profile app up -d --build
```

Open **http://127.0.0.1:3000**.

## Connect Your App

Pulse connects to your app's **DBOS system database**—the same PostgreSQL URL you pass to DBOS as `systemDatabaseUrl` (TypeScript) or `system_database_url` (Python), containing the `dbos` schema.

### Fast local test (Docker, no config file)

```bash
docker run --rm -p 127.0.0.1:3000:3000 \
  -e HOST=0.0.0.0 \
  -e PULSE_APP_NAME="My DBOS App" \
  -e PULSE_APP_DATABASE_URL='postgres://user:pass@host.docker.internal:5432/my_app_dbos_sys' \
  ghcr.io/klipitkas/pulse:latest
```

Open **http://127.0.0.1:3000** (check `/readyz` to verify database connectivity).

### Production / multi-app setup (Docker + read-only role)

**1. Create a read-only database role** on your DBOS system database:

```sql
CREATE ROLE pulse_ro LOGIN PASSWORD '…';
GRANT CONNECT ON DATABASE <system_db> TO pulse_ro;
GRANT USAGE ON SCHEMA dbos TO pulse_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA dbos TO pulse_ro;
ALTER DEFAULT PRIVILEGES FOR ROLE <app_db_role> IN SCHEMA dbos GRANT SELECT ON TABLES TO pulse_ro;
ALTER ROLE pulse_ro SET default_transaction_read_only = on;
```

*(Optional)* To enable cancel/resume/fork, create a `pulse_actions` role using the grants in [`docker/postgres/init.sh`](docker/postgres/init.sh), set `actionsDatabase` on the app, and set `server.actions: true` (or `ACTIONS_ENABLED=true`).

**2. Create `config.yaml`:**

```yaml
apps:
  - id: orders
    name: Orders API
    database: ${ORDERS_RO_URL}
    language: ts # ts | py | go | java
    # schema: dbos             # set if you customized DBOS's system schema name
    # applicationName: orders  # set if multiple DBOS apps share one system DB
```

**3. Run with Docker:**

```bash
docker run -d --name pulse --read-only --tmpfs /tmp --cap-drop ALL \
  -p 127.0.0.1:3000:3000 -e HOST=0.0.0.0 \
  -v "$PWD/config.yaml:/etc/pulse/config.yaml:ro" \
  -e ORDERS_RO_URL='postgres://pulse_ro:…@db-host:5432/orders_dbos_sys' \
  ghcr.io/klipitkas/pulse:latest
```

*(To build from source instead: `docker build -t pulse .` and use `pulse` as the image.)*

Open **http://127.0.0.1:3000** (or tunnel via `ssh -L 3000:localhost:3000 your-server`).

## Configuration

Pulse loads the first file found at `$PULSE_CONFIG`, `./config.yaml`, or `/etc/pulse/config.yaml` (or runs from environment variables alone).

- Use `${VAR}` (or `${VAR:-default}`) in YAML to inject secrets from the environment.
- Environment variables (`HOST`, `PORT`, `ACTIONS_ENABLED`, `AUTH_MODE`, `PULSE_APP_DATABASE_URL`, etc.) override file values.
- See [`config.example.yaml`](config.example.yaml) for every available option.

### Authentication modes

Set `auth.mode` (or `AUTH_MODE`):

- `none` *(default)* — no login; intended for localhost or SSH tunnels.
- `password` — single admin password (`npm run hash-password`).
- `proxy` — trust headers from an upstream SSO proxy (oauth2-proxy, Cloudflare Access, etc.).
- `oidc` — team login via OIDC (Keycloak, Authentik, GitLab, …) or GitHub, with per-app `read`/`write` roles and optional payload hiding managed at `/admin`.

For full auth setup, provider configs, and role details, see **[docs/AUTH.md](docs/AUTH.md)**.

## Deploy

Minimal Docker Compose service:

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
      HOST: 0.0.0.0
      ORDERS_RO_URL: ${ORDERS_RO_URL}
```

**Production checklist:**
- Put Pulse behind a TLS-terminating reverse proxy (Caddy, nginx, etc.) and enable an auth mode other than `none`.
- Ensure your proxy does not buffer SSE on `/apps/:id/events` (Pulse sends `X-Accel-Buffering: no`, and falls back to polling if buffered).
- For OIDC, set `auth.publicUrl` to your external URL (callback: `<publicUrl>/auth/<provider>/callback`).
- Probes: `/healthz` (liveness, no DB calls) and `/readyz` (readiness, checks app DBs).

**Without Docker** (Node 24): `npm ci && npm run build && npm start`.

## Development

```bash
nvm use                   # Node 24
npm install
docker compose up -d      # Postgres on :5433 + demo apps
npm run dev               # Pulse on :3000 (uses ./config.yaml)
npm run dev:fake          # No DB needed: fake data on :3100, gallery at /_components
npm run check             # Lint + typecheck + unit tests
npm run test:integration  # Integration tests against demo apps (Keycloak needs --profile auth)
```

## License

[MIT](LICENSE). Bundled fonts (Geist, Geist Mono) are under the SIL Open Font License; htmx is under the 0BSD license.
