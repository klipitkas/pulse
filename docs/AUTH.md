# Authentication

Pulse has four auth modes, chosen with `auth.mode` in `config.yaml` (or `AUTH_MODE`). Pulse reads the
first of `$PULSE_CONFIG`, `./config.yaml` and `/etc/pulse/config.yaml`; every option is in
[`config.example.yaml`](../config.example.yaml), and env vars override the file (table below). Whatever the mode, Pulse binds to `127.0.0.1`
by default (`HOST`), and these paths stay public because they expose nothing about your apps:
`/healthz`, `/readyz` and `/static/*`.

| Mode | Who signs in | Use it when |
|---|---|---|
| `none` (default) | nobody | Pulse is only reachable from your machine, an SSH tunnel, or a trusted private network |
| `password` | one admin, with a password | you expose Pulse yourself (behind TLS) and want a simple login |
| `proxy` | whoever your auth proxy lets through | you already run SSO (oauth2-proxy, Authelia, Cloudflare Access, Pomerium, …) in front of it |
| `oidc` | users of your identity providers (Keycloak, Authentik, GitLab, any OIDC provider, GitHub) | you want per-user sign-in and per-app permissions without a proxy |

Every mode resolves a request to a *principal* (`src/auth/principal.ts`: user id, name, email, admin
flag, groups as `provider:group`). What that principal may see and do on each app is the authorization
layer's job (roles per app, managed in the admin UI; see [Permissions](#permissions) below).

The audit log of actions (cancel, resume, fork) records the actor: the principal's name (the admin user
in `password` mode, the proxy's user header in `proxy` mode, the display name in `oidc` mode), and
`anonymous` in `none` mode.

## Pulse's own database (`PULSE_DATABASE_URL`)

Users, their identities and groups, server-side sessions, grants and the admin audit trail live in Pulse's
own Postgres database, in schema `pulse_app`. Pulse creates and migrates it at startup (versioned,
idempotent migrations in `src/store/migrations.ts`; several instances starting at once are serialised by
an advisory lock). Startup fails with a clear message if the database is configured but unreachable.

- **Required** for `AUTH_MODE=oidc`. **Optional** for the other modes: without it, `password`/`proxy`/`none`
  work as before and everyone who gets in is admin; with it, `password` and `proxy` users are stored too
  (so they can be given roles) and `password` mode uses server-side sessions.
- Give it **its own role and database** (Postgres 15+), separate from the apps' read-only roles:

  ```sql
  CREATE ROLE pulse_app LOGIN PASSWORD '…';
  CREATE DATABASE pulse_app OWNER pulse_app;
  ```

  If the role may not create schemas, pre-create `pulse_app` owned by it.
- Keep the password out of the file: `database: ${PULSE_DB_URL}` (or the older `env:PULSE_DB_URL` form).
- **Sessions are server-side** whenever the database is set: the cookie `pulse_session` holds a random
  32-byte token, the database only its SHA-256. Same lifetime as before (12 h idle, 7 days max, sliding;
  the slide is written at most once a minute). Disabling a user or revoking their sessions (admin UI)
  takes effect on their next request; expired rows are deleted hourly.
- **Bootstrap admins:** `auth.admins` (`PULSE_ADMINS`) is a list of `provider:username` (`keycloak:alice`,
  `proxy:ops-lead`, `password:admin`), verified email addresses, or GitHub logins (bare names match the
  login on any `github` provider). A matching user is made admin when they sign in (never un-made: use the
  admin UI). The `password` admin is always admin.

> **Renamed:** the single-app shorthand is now `PULSE_APP_DATABASE_URL` (+ `PULSE_APP_NAME`, …).
> `PULSE_DATABASE_URL` always means Pulse's own database.

## Settings and environment variables

Each `auth` setting in `config.yaml` has an env var twin; a set env var wins over the file. Secrets
belong in the environment: write `${VAR}` (or `${VAR:-default}`) in the file and set `VAR`.

| `config.yaml` | Env var | Mode | Default | Meaning |
|---|---|---|---|---|
| `auth.mode` | `AUTH_MODE` | all | `none` | `none`, `password`, `proxy` or `oidc` |
| `auth.database` | `PULSE_DATABASE_URL` | all (required for oidc) | | Pulse's own database (above) |
| `auth.admins` | `PULSE_ADMINS` (comma list) | all | | Bootstrap admins (above) |
| `auth.providers` | `AUTH_PROVIDERS` (JSON array) | oidc | (required) | Login providers (below). Set one or the other, not both |
| `auth.publicUrl` | `PUBLIC_URL` | oidc | (required) | How users reach Pulse, e.g. `https://pulse.example.com` (callbacks are `<publicUrl>/auth/<id>/callback`) |
| `auth.passwordLogin` | `AUTH_PASSWORD_LOGIN` | oidc | `false` | Also offer the password form (break-glass) |
| `server.host` | `HOST` | all | `127.0.0.1` | Listen address. In `none` mode a non-loopback address logs a warning at startup |
| `auth.password.user` | `ADMIN_USER` | password, oidc break-glass | `admin` | The admin's user name |
| `auth.password.hash` | `ADMIN_PASSWORD_HASH` | password, oidc break-glass | (required) | scrypt hash from `npm run hash-password` |
| `auth.sessionSecret` | `SESSION_SECRET` | password (required), oidc (recommended) | | At least 32 characters; signs session cookies without the DB, and seals the OIDC login-transaction cookie (random per process when unset: sign-ins in progress fail after a restart, and several instances can't share logins) |
| `auth.cookieSecure` | `COOKIE_SECURE` | password, proxy, oidc | `auto` | `auto`: Secure cookies when the request is HTTPS (or `X-Forwarded-Proto: https`); `true` / `false` to force |
| `auth.proxy.trustedProxies` | `TRUSTED_PROXIES` (comma list) | proxy (required), password/oidc (optional) | | IPs/CIDRs, IPv4 and IPv6, e.g. `[127.0.0.1, "::1", 10.0.0.0/8]` |
| `auth.proxy.header` | `AUTH_PROXY_HEADER` | proxy | `X-Forwarded-User` | Header with the authenticated user |
| `auth.proxy.emailHeader` | `AUTH_PROXY_EMAIL_HEADER` | proxy | (none) | Optional header with the user's email, shown in the sidebar |
| `auth.proxy.groupsHeader` | `AUTH_PROXY_GROUPS_HEADER` | proxy | (none) | Optional header with the user's groups, comma-separated (e.g. `Remote-Groups`); they become `proxy:<group>` |

Startup fails if a required setting is missing or malformed (a bad hash, an invalid CIDR, proxy mode
without trusted proxies, an unknown key in the file, an unset `${VAR}`); the message names the setting
(`auth.providers[0].clientSecret: env var KC_SECRET is not set`), never its value.

## `AUTH_MODE=none`

No login. It is for local use: `HOST=127.0.0.1` (the default) plus `ssh -L 3000:127.0.0.1:3000 server`,
or a private network you trust. If `HOST` isn't a loopback address, Pulse still starts (the Docker image
binds `0.0.0.0` inside the container and compose publishes it on `127.0.0.1` only), but it logs:

```
[pulse] WARNING: Pulse is reachable without authentication on 0.0.0.0. …
```

## `AUTH_MODE=password`

A single admin account. The password hash and the session secret come from the environment.

### 1. Generate the hash and a secret

```sh
npm run -s hash-password                           # prompts twice, without echo
printf %s "$PASSWORD" | npm run -s hash-password   # or from a pipe (one trailing newline is dropped)
# scrypt$32768$8$1$<salt>$<hash>

openssl rand -base64 48                            # SESSION_SECRET
```

The runtime image doesn't ship `scripts/`; run the script from a checkout with any recent Node (it only
uses `node:crypto`), or mount it: `docker run --rm -it -v "$PWD/scripts:/s:ro" --entrypoint node pulse:dev /s/hash-password.mjs`.

The hash format is `scrypt$N$r$p$salt_b64$hash_b64` (N=32768, r=8, p=1, 16-byte salt, 32-byte key).
The parameters are stored in the hash, so stronger ones can be used later without breaking old hashes.
Keep `$` characters intact: in a `.env` file or compose, quote the value (`'scrypt$…'`), and in
compose YAML write `$$` for each `$` if the file is interpolated. (In `config.yaml` the hash can be
written as-is; only `${…}` is interpolated.)

```yaml
auth:
  mode: password
  sessionSecret: ${SESSION_SECRET}        # …48 random bytes…
  password:
    user: admin
    hash: ${ADMIN_PASSWORD_HASH}          # scrypt$32768$8$1$…$…
```

### 2. How it behaves

- **Login page** at `/login`: username and password (with a show/hide toggle), with a CSRF token (the form is protected before there is
  a session). A wrong user or a wrong password give the same message. `?next=` returns you to the page
  you came from, but only to a relative path on Pulse itself (`//host`, `https://…`, backslashes and the
  like fall back to `/`).
- **Signed out:** full pages redirect to `/login?next=<page>`. htmx requests get `401` with
  `HX-Redirect: /login?next=<current page>`, so the browser goes to the login page. The live stream
  (`/apps/:id/events`) gets `401`; the page's live indicator then shows "Signed out" and stops
  reconnecting.
- **Session** (without `PULSE_DATABASE_URL`; with it, sessions are server-side as described above): a stateless cookie `pulse_session`, `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure`
  over HTTPS. It holds `{u, iat, exp}` signed with HMAC-SHA256 (key derived from `SESSION_SECRET`).
  It expires after **12 hours without a request** and at most **7 days after login**, however active you
  are. Any request counts as activity, including the live updates of an open tab.
- **Sign out:** the button in the sidebar footer (`POST /logout`, CSRF-protected) clears the cookie.
- **Failed logins** are limited per client IP: each failure answers more slowly (250 ms, doubling, up to
  4 s), and after **5 failures in 5 minutes** that IP gets `429` until the window ends. A successful login
  clears the count. The limiter is in memory (bounded to 10,000 IPs) and resets on restart. Failed attempts
  are logged with the user name and IP, never the password.
- **Client IP behind a reverse proxy:** by default the limiter uses the TCP peer address. Behind a proxy
  that would be the proxy's address for everyone, so set `TRUSTED_PROXIES` to the proxy's address; Pulse
  then uses the rightmost `X-Forwarded-For` hop that isn't a trusted proxy.

### Security notes

- **Use TLS in production.** Over plain HTTP the password and the session cookie travel in clear text.
  Terminate TLS at a reverse proxy (Caddy, nginx, Traefik) and keep Pulse on `127.0.0.1` or a private network.
- **`COOKIE_SECURE`:** `auto` sets `Secure` when Pulse sees HTTPS, directly or through
  `X-Forwarded-Proto: https`. If your proxy doesn't send that header, set `COOKIE_SECURE=true`. Use
  `false` only for local testing over plain HTTP (Pulse warns at startup).
- **Rotating `SESSION_SECRET` signs everyone out** (every existing cookie stops verifying). Sessions are
  stateless, so this is also the only way to revoke a session before it expires, for example after a
  leaked cookie. Changing `ADMIN_USER` also invalidates existing sessions; changing the password does not,
  so rotate the secret together with the password. (With `PULSE_DATABASE_URL`, sessions are rows: revoke
  them in the admin UI, and the secret no longer signs them.)
- Pick a long password (the script requires at least 12 characters). scrypt makes offline guessing
  expensive, but a weak password is still weak.

## `AUTH_MODE=proxy`

Pulse trusts a reverse proxy that has already authenticated the user and passes the user name in a
header (`AUTH_PROXY_HEADER`, default `X-Forwarded-User`).

- The header is trusted **only** when the TCP peer is in `TRUSTED_PROXIES`. Pulse uses the socket's
  peer address, never `X-Forwarded-For`, for this check. Requests from any other peer, and requests
  without the header, get `401`.
- **Make sure the proxy always sets (or strips) the header itself**, so a client can't pass its own
  value through the proxy. The examples below do.
- Keep Pulse unreachable except through the proxy (bind `HOST` to `127.0.0.1` or a private interface).
- There is no login page and no sign out; the sidebar shows "Signed in via proxy" with the user (and the
  email from `AUTH_PROXY_EMAIL_HEADER` as a tooltip, if set). Sign out at your SSO.
- The user header value is shown and written to the audit log as-is (trimmed, at most 200 characters,
  no control characters).
- **Groups:** with `AUTH_PROXY_GROUPS_HEADER` (e.g. Authelia's `Remote-Groups`, oauth2-proxy's
  `X-Auth-Request-Groups`), the comma-separated groups become `proxy:<group>` for grants. Make the proxy
  set or strip this header too.
- **With `PULSE_DATABASE_URL`**, each proxy user is stored as a user (identity `proxy:<user>`, refreshed at
  most every 30 s), so the admin UI can give them roles, make them admin or disable them (a disabled user
  gets `403`). Without it, every proxy user is admin.

```yaml
auth:
  mode: proxy
  proxy:
    header: X-Forwarded-User
    emailHeader: X-Forwarded-Email
    trustedProxies: [127.0.0.1, "::1"]
```

### oauth2-proxy (with nginx `auth_request`)

```nginx
server {
  listen 443 ssl;
  server_name pulse.example.com;
  # ssl_certificate …;

  location /oauth2/ {
    proxy_pass http://127.0.0.1:4180;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
  location = /oauth2/auth {
    proxy_pass http://127.0.0.1:4180;
    proxy_set_header Host $host;
    proxy_set_header Content-Length "";
    proxy_pass_request_body off;
  }

  location / {
    auth_request /oauth2/auth;
    error_page 401 = /oauth2/sign_in;

    # oauth2-proxy run with --set-xauthrequest
    auth_request_set $user  $upstream_http_x_auth_request_user;
    auth_request_set $email $upstream_http_x_auth_request_email;
    # Always overwrite: a client-sent X-Forwarded-User never reaches Pulse.
    proxy_set_header X-Forwarded-User  $user;
    proxy_set_header X-Forwarded-Email $email;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Host $host;

    proxy_pass http://127.0.0.1:3000;
    # Live updates are server-sent events: don't buffer them.
    proxy_buffering off;
    proxy_read_timeout 1h;
  }
}
```

### Caddy (`forward_auth`, e.g. with Authelia or oauth2-proxy)

```caddy
pulse.example.com {
  forward_auth 127.0.0.1:9091 {
    uri /api/authz/forward-auth
    # Copies these headers from the auth response onto the request (replacing any the client sent).
    copy_headers Remote-User Remote-Email
  }
  reverse_proxy 127.0.0.1:3000 {
    flush_interval -1
  }
}
```

With this setup use `AUTH_PROXY_HEADER=Remote-User` and `AUTH_PROXY_EMAIL_HEADER=Remote-Email`.

### Docker

When Pulse runs in a container, the peer is the proxy container's (or the Docker bridge's) address,
not `127.0.0.1`. Set `TRUSTED_PROXIES` to that network, e.g. `172.16.0.0/12`, or better, a dedicated
network's subnet, and don't publish Pulse's port on the host.

## `AUTH_MODE=oidc`

Sign-in with one or more identity providers: any OpenID Connect provider (Keycloak, Authentik, GitLab,
Okta, Entra ID, …) and GitHub (OAuth2; it isn't OIDC, so it has its own adapter). Requires
`auth.database` and `auth.publicUrl`.

```yaml
auth:
  mode: oidc
  publicUrl: https://pulse.example.com
  database: ${PULSE_DATABASE_URL}         # postgres://pulse_app:…@db:5432/pulse_app
  admins: [keycloak:alice, octocat]
  sessionSecret: ${SESSION_SECRET}
  providers:
    - id: keycloak
      type: oidc
      name: Keycloak
      issuer: https://kc.example.com/realms/main
      clientId: pulse
      clientSecret: ${KC_SECRET}
      groupsClaim: groups
    - id: github
      type: github
      name: GitHub
      clientId: Iv1.…
      clientSecret: ${GH_SECRET}
      allowedOrgs: [acme]
```

`AUTH_PROVIDERS` still takes the same list as a JSON array, for env-only setups.

### Provider options

| Option | Types | Meaning |
|---|---|---|
| `id` | all | Lowercase slug: the callback path (`/auth/<id>/callback`) and the prefix of identities and groups (`keycloak:ops`). `password` and `proxy` are reserved. Changing it orphans existing users and grants |
| `name` | all | Button label: "Continue with *name*" |
| `clientId`, `clientSecret` | all | The OAuth client. Put secrets in env vars and reference them as `${VAR}` (or `"env:VAR"`) |
| `allowedDomains` | all | Only users whose **verified** email is in one of these domains may sign in |
| `allowedGroups` | all | Only members of at least one of these groups (as the provider names them) may sign in |
| `issuer` | oidc | Issuer URL; discovery reads `<issuer>/.well-known/openid-configuration`. Must be `https://`, except on loopback or with `allowHttp` |
| `scopes` | oidc | Default `["openid","profile","email"]` |
| `groupsClaim` | oidc | Claim with the user's groups, from the ID token or else userinfo. Unset: no groups. Keycloak full paths (`/team/sub`) lose the leading `/` |
| `trustEmail` | oidc | Treat the email as verified without `email_verified: true` (for IdPs that don't send it) |
| `allowHttp` | oidc | Allow a plain-http issuer that isn't loopback (e.g. `http://keycloak:8080` inside a Docker network) |
| `allowedOrgs` | github | Only members of one of these organizations may sign in |
| `teamsAsGroups` | github | Default `true`: teams become groups `org/team-slug` (organizations are always groups, `org`) |
| `webUrl`, `apiUrl` | github | GitHub Enterprise Server: `https://ghe.example.com` and `https://ghe.example.com/api/v3` |

### How it works

- **Login page:** one button per provider, plus the password form and an "or" divider when
  `AUTH_PASSWORD_LOGIN=true`. A button POSTs (with the CSRF token) to `/auth/<id>/login`, which redirects
  to the provider. The login page's CSP `form-action` lists the providers' origins for that redirect.
- **OIDC** (via [`openid-client`](https://github.com/panva/openid-client)): discovery (cached, retried after a
  failure), Authorization Code with PKCE (S256), `state` and `nonce`; the ID token's signature (JWKS, cached),
  issuer, audience, expiry and nonce are checked; userinfo is fetched when the ID token lacks the name,
  email or the groups claim. The client authenticates with `client_secret_post`.
- **GitHub:** OAuth web flow with `state` and PKCE (S256), scopes `read:user user:email read:org`. Pulse reads
  the user (subject = the numeric id, so renames don't matter), the primary verified email, organizations
  and teams. `allowedOrgs` is checked before anything is stored.
- **Login transaction:** state, PKCE verifier, nonce and `next` travel in a sealed (AES-256-GCM),
  `HttpOnly`, `SameSite=Lax` cookie on `/auth`, valid for 10 minutes and accepted once. `next` goes through
  the same open-redirect guard as the password login.
- **Callback:** the user is found or created by (`provider`, `subject`) (never linked by email), profile
  and this provider's groups are refreshed from the claims, `PULSE_ADMINS` is applied, `last_seen_at` is
  updated, disabled users are refused, and a new server-side session is created (the old one, if any,
  ends; the CSRF nonce rotates).
- **Errors** send you back to the login page with a short reason: not in an allowed organization / domain /
  group, account disabled, cancelled, expired or replayed sign-in, or a provider error. Details go to the
  server log only.
- **Sign out** deletes the session. It doesn't end your session at the provider, so "Continue with …" may
  sign you straight back in.
- **Break-glass:** `AUTH_PASSWORD_LOGIN=true` plus `ADMIN_USER`/`ADMIN_PASSWORD_HASH` keeps the password form
  (same rate limits as `password` mode). That user is stored as `password:<ADMIN_USER>` and is always admin;
  disabling it in the admin UI blocks it like anyone else.

### Keycloak

1. Clients → Create client: OpenID Connect, client ID `pulse`, **Client authentication on** (confidential),
   Standard flow only. Valid redirect URI: `https://pulse.example.com/auth/keycloak/callback`. Under
   Advanced, set "Proof Key for Code Exchange Code Challenge Method" to `S256`.
2. Credentials tab → copy the client secret.
3. Groups: Client scopes → `pulse-dedicated` → Add mapper → By configuration → **Group Membership**, token
   claim name `groups`, *Full group path* off, add to ID token and userinfo.
4. Provider: `{ id: keycloak, type: oidc, name: Keycloak, issuer: "https://kc.example.com/realms/<realm>", clientId: pulse, clientSecret: "${KC_SECRET}", groupsClaim: groups }`.

### Authentik

1. Applications → Create with provider: OAuth2/OpenID Provider, client type Confidential, redirect URI
   `https://pulse.example.com/auth/authentik/callback` (strict), signing key set (RS256).
2. Scopes: `openid`, `email`, `profile` (Authentik's default `profile` mapping includes a `groups` claim with
   the user's group names).
3. Issuer: `https://authentik.example.com/application/o/<application-slug>/`.
4. Provider: `{ id: authentik, type: oidc, name: Authentik, issuer: "https://authentik.example.com/application/o/pulse/", clientId: "…", clientSecret: "${AK_SECRET}", groupsClaim: groups }`.
   Some Authentik versions send `email_verified: false` for every user; add `trustEmail: true` if you
   rely on `allowedDomains` or email entries in `auth.admins` and you trust Authentik's addresses.

### GitLab (gitlab.com or self-managed)

1. User or group Settings → Applications (or Admin → Applications on self-managed): redirect URI
   `https://pulse.example.com/auth/gitlab/callback`, **Confidential**, scopes `openid profile email`.
2. Issuer: `https://gitlab.com`, or your instance's URL.
3. Groups: GitLab puts `groups` (full paths, e.g. `acme/platform/sre`, direct and inherited memberships)
   in **userinfo**, and `groups_direct` (direct memberships only) in the ID token. With
   `groupsClaim: groups` Pulse fetches userinfo; `groupsClaim: groups_direct` reads the ID token.
4. Provider: `{ id: gitlab, type: oidc, name: GitLab, issuer: "https://gitlab.com", clientId: "…", clientSecret: "${GL_SECRET}", groupsClaim: groups }`.
   The username is GitLab's `nickname`, so `admins: [gitlab:<username>]` works.

### GitHub

1. Settings → Developer settings → OAuth Apps → New (or an organization's): callback URL
   `https://pulse.example.com/auth/github/callback`. (A GitHub App with user authorization works too.)
2. Generate a client secret.
3. Provider: `{ id: github, type: github, name: GitHub, clientId: "…", clientSecret: "${GH_SECRET}", allowedOrgs: [acme] }`.
4. Groups are `github:acme` (organization) and `github:acme/sre` (team). If an organization restricts
   OAuth App access, it (and its teams) stay invisible until an org owner approves the app, so its members
   fail `allowedOrgs`.

### Dev Keycloak (compose)

`docker compose --profile auth up -d keycloak` starts Keycloak 26 in dev mode on
`http://127.0.0.1:8180` (admin console: `admin` / `admin-dev-password`), importing
`docker/keycloak/pulse-realm.json`: realm `pulse`, confidential client `pulse` (secret
`pulse-dev-secret`, redirect `http://127.0.0.1:3250/auth/keycloak/callback`, PKCE S256, a `groups`
mapper) and three users. **These passwords are throwaway values for local development only.**

| User | Password | Groups |
|---|---|---|
| `alice` | `alice-dev-password` | `ops` |
| `bob` | `bob-dev-password` | `viewers` |
| `carol` | `carol-dev-password` | none |

`docker/postgres/init.sh` creates role `pulse_app` (password `pulse_app_dev`) and the databases
`pulse_app_dev` (for a dev server) and `pulse_app_test` (wiped by the tests). On an existing volume,
re-run it: `docker compose exec -T postgres bash /docker-entrypoint-initdb.d/10-init.sh`.

```yaml
# config.yaml (git-ignored), then: KC_SECRET=pulse-dev-secret npm run dev
server: { port: 3250 }
apps: […]
auth:
  mode: oidc
  publicUrl: http://127.0.0.1:3250
  cookieSecure: false
  database: postgres://pulse_app:pulse_app_dev@localhost:5433/pulse_app_dev
  admins: [keycloak:alice]
  providers:
    - { id: keycloak, type: oidc, name: Keycloak, issuer: "http://127.0.0.1:8180/realms/pulse", clientId: pulse, clientSecret: "${KC_SECRET}", groupsClaim: groups }
```

`npm run test:integration -- test/integration/oidc.test.ts` runs the full code flow against it
(skipped when Keycloak isn't up).

## Permissions

Who may see and do what, per app. Authentication (above) decides *who* someone is; authorization
decides what that principal gets.

### Without a Pulse database

With no `PULSE_DATABASE_URL` (none / password / proxy), everyone who gets past authentication is
treated as an admin: every app, actions, payloads. There is no admin UI. This is how Pulse behaved before roles existed.

### Roles and grants

With a Pulse database, **no grant means no access**. The app is hidden everywhere: it isn't in the
app switcher, and every URL under it (pages, fragments, the live stream, actions, payload routes)
answers 404, the same as for an app that doesn't exist, so app ids don't leak.

A grant gives one **subject** access to one app:

| Subject | Matches |
|---|---|
| a user | that Pulse user |
| a group | `provider:group` as seen at sign-in (`keycloak:ops`, `github:acme/sre`, `proxy:admins`) |
| Everyone | every signed-in user |

| Role | Can |
|---|---|
| `read` | see the app: overview, workflows, queues, detail pages |
| `write` | read + cancel, resume and fork |

Each grant can also **hide payloads** (see below).

**Effective access** for a user and an app: take the highest role across their own grants, their
groups' grants and Everyone's. Payloads are hidden only if *every* grant giving that role hides them,
so the most permissive grant wins. **Admins** have write on every app with payloads visible;
**disabled** users get nothing (their sessions are deleted when they are disabled).

The first admin comes from `auth.admins` / `PULSE_ADMINS` (list of `provider:username`, emails or GitHub
logins), made admin at sign-in. In password mode the admin user is an admin.

### Enforcement

Every check is server side, on every request (`src/authz/middleware.ts`, mounted after the auth middleware):

- `/apps/:id` and everything under it: no access → 404.
- Actions (`…/actions/:kind`, GET dialog and POST) need `write`; read-only users get **403**, and the POST
  checks again before anything runs. For them, the Cancel / Resume / Fork buttons are disabled
  with the reason "You have read-only access to this app", and the sidebar card says **Read-only access**.
- `/` goes to the first app you can see, or a **No access yet** page with your name and groups
  (so you can tell an admin what to grant) and Sign out.
- `/admin` is for admins only; anyone else gets the 404 page.

Decisions are cached per principal for 5 seconds (bounded to 1,000 principals), and every change in
the admin UI drops the cache at once, so a change applies on the next request. A disabled user is
signed out immediately (their sessions are deleted).

### Hidden payloads

With hide payloads, **no payload bytes leave the server**. That covers workflow inputs, output and
error, step outputs and errors (including a sleep's wake-up time), and event, event-history and
message values. Two layers:

1. The route redacts the data before rendering (`src/authz/hide.ts`), and the payload routes read
   through a redacting reader. The raw `…/payload` route answers 403.
2. While rendering, `PayloadView`, `PayloadTools` and `ErrorView` render the **Hidden by your
   permissions** placeholder (lock icon) instead of the value. That means no copy buttons or copy
   data, no raw or base64 view, no "Open as tree" or lazy links, and no error headline (type and message).
   The action dialog leaves out its error summary too.

What stays visible is metadata: status, names, ids, timings, queue, executor, step names, which step
failed, event keys and message topics. The live fingerprint holds payload md5s (not reversible)
and is tagged with your access level, so a page rendered for one level is never reused for another.
`src/web/authz.test.tsx` checks every route's HTML for a marker string planted in each payload, with
hide on and off.

### Admin UI (`/admin`)

Admins see an **Admin** section in the sidebar:

- **Users**: everyone who has signed in, with email, providers, groups, admin badge, last seen and status, plus search.
  Open a user to make or remove admin, disable or enable them, revoke their sessions, and see their
  **effective access per app**, with the grants that decide it. You can't remove your own admin flag
  or disable yourself.
- **Access**: pick an app and see its grants. Add, edit and remove grants in a dialog: subject (users, groups seen at
  sign-in, or Everyone), role (Read / Write), hide payloads. Pick a user to preview their
  effective access to that app.
- **Audit**: every change (`pulse_app.admin_audit`): who, what, when, newest first.

Every change checks CSRF, re-reads the admin's own flag from the database (not the cache), writes an
audit row and invalidates the authz cache. With JS it closes the dialog and shows a toast; without
JS it redirects back with a notice.

## CSRF, headers and the rest

All modes keep the same protections: every state-changing form (actions, login, logout) carries a
double-submit CSRF token (`pulse_csrf` cookie, `SameSite=Strict`) and is refused unless the browser says
the request is same-origin. The security headers and the CSP (`script-src 'self'`, no inline scripts or
styles) are the same on the login page as everywhere else, except that in `oidc` mode the login page's
`form-action` also allows the providers' origins (the sign-in POST redirects there).
