# OSP-95: Docker, docker-compose and Render deployment

Jira: OSP-95 (Epic OSP-83). Repos: `connect-backend`, `connect-web`.

## 1. Scope and acceptance criteria

| AC | What it requires | Where it is proven |
| --- | --- | --- |
| DVPS-1 | Backend builds and runs in its own container | §4, rows L1–L6 |
| DVPS-2 | Web builds and runs in its own container, separate from backend and database | §4, rows L1, L7–L9 |
| DVPS-3, WAPP-6-2 | Live HTTPS `/api/v1/health` answers 200 with a one-year HSTS header | §6, row R1 |
| DVPS-3-1 | Live plain HTTP is redirected to HTTPS | §6, row R2 |
| AC-19 | Plain HTTP reaching the app gets `426 HTTPS_REQUIRED`; TLS 1.1 is rejected | §4, rows P1–P4 (426); §6, rows R3–R4 (TLS) |

## 2. Architecture

```
browser (host) -> web       http://localhost:5173   nginx + static SPA      (compose service: web)
               -> backend   http://localhost:3000   Express API             (compose service: backend)
               -> Supabase  http://127.0.0.1:54321  Kong/GoTrue/PostgREST   (Supabase CLI containers)
backend container -> Supabase via host.docker.internal:54321 (API) / :54322 (Postgres)
```

There are three separate tiers:

- **Web:** the `web` container, which is nginx serving the Vite build.
- **Backend:** the `backend` container.
- **Database:** the local Supabase stack, which `npx supabase start` runs in its own containers (`supabase_*_connect-backend`).

**Why the database is not a `postgres` service in `docker-compose.yml`:**

- The backend does not connect to Postgres directly. It calls Supabase Auth (GoTrue) and PostgREST through `supabase-js`. `DATABASE_URL` is validated at startup but not used by `src/`.
- 8 of the 9 migrations depend on Supabase-specific objects that a plain Postgres image does not have: the `auth` schema, the `authenticated`/`service_role` roles, the custom access token hook and `pg_cron`.
- The CI integration job already uses this same stack.

**Why `host.docker.internal` and not the Supabase Docker network:**

- The network name and the container names come from Supabase CLI internals (`project_id`, `--network-id`).
- The published ports are fixed in `supabase/config.toml`.
- Production also reaches Supabase through a URL, so switching to hosted Supabase changes only one variable.
- `extra_hosts: host.docker.internal:host-gateway` makes this work on Linux too. On Docker Desktop the name exists already.

**Browser URLs vs container URLs.** The browser runs on the host, so the web image is built with:

- `VITE_API_BASE_URL=http://localhost:3000`
- `VITE_SUPABASE_URL=http://127.0.0.1:54321`

The backend container uses `http://host.docker.internal:54321`. Tokens issued to the browser are still accepted, because auth-js does not compare the `iss` claim with `SUPABASE_URL`.

The web container is published on host port 5173. That port is both the backend's `CORS_ORIGIN` and Supabase's `site_url`, so neither needs to change.

## 3. Image design

### Backend (`Dockerfile`)

- **Three stages:**
  - `build`: `npm ci` with dev dependencies, then `tsc`.
  - `deps`: `npm ci --omit=dev`.
  - `runtime`: only `package.json`, the production `node_modules` and `dist/`.
- **Base image:** `node:26-alpine`, matching `.nvmrc` and CI. `ARG NODE_VERSION` switches the major version; `engines` allows `>=24`.
- **Install scripts:** `--ignore-scripts` is safe. The packages with install scripts are the dev-only `esbuild` and optional `fsevents`, plus the production `@scarf/scarf` telemetry postinstall (pulled in by `swagger-ui-express`), which is intentionally skipped.
- **User and file ownership:** the runtime runs as `USER node` (uid 1000). The app files are root-owned, so the process cannot modify them.
- **Signals:** `tini` is PID 1 and forwards `SIGTERM`. `src/index.ts` closes the server on `SIGTERM`, so `docker stop` exits with code 0 immediately.
- **Port:** `ENV PORT=3000` is only a default. Render injects `PORT=10000`, and `env.PORT` reads it. This was verified with `PORT=10000`.
- **`HEALTHCHECK`:** the probe calls `GET /api/v1/health` and sends `X-Forwarded-Proto: https`.
  - In production (`NODE_ENV=production`, `TRUST_PROXY>=1`), `requireHttps` is mounted before every route, so a bare HTTP probe would get 426.
  - With `TRUST_PROXY=1`, Express trusts that header from the immediate peer, exactly as it does for Render's edge.
  - If someone deploys with `TRUST_PROXY=0` by mistake, the app rejects every request, and the probe correctly reports `unhealthy`. This was verified.
  - Render ignores Docker `HEALTHCHECK`; see §7.
- **Build context:** `.dockerignore` is an allowlist (`*`, then `!package.json`, `!package-lock.json`, `!tsconfig*.json`, `!src`), plus explicit `**/.env`, `**/.env.*`, `*.pem` and `*.key` exclusions. Env files and keys cannot reach the build context. No secret is passed as a build argument. All configuration comes from the runtime environment.

### Web (`connect-web/Dockerfile`)

- **Stages:** a Vite build on `node:26-alpine`, then `nginxinc/nginx-unprivileged:stable-alpine` (uid 101, port 8080).
- **Build-time values:** `VITE_*` values are public and baked in at build time, so you need one image per environment. `.dockerignore` excludes `.env*`, because Vite would otherwise read those files.
- **`nginx/default.conf`:**
  - SPA fallback for `BrowserRouter` (`try_files … /index.html`).
  - `/assets/` is cached for one year; a missing asset returns a real 404.
  - `/healthz` returns `ok`.
  - `nosniff`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer` are sent on every location.
  - No HSTS, because the local container serves plain HTTP.

## 4. Local verification (2026-12-09)

Environment: macOS, Docker 29.4.1, Compose 5.1.3, Supabase CLI 3.2.0, image Node v26.14.0.

> During this run, host port 3000 was taken by a developer's `npm run dev`. The stack was therefore started with a throwaway override file that published `backend` on host port 3002 (with `VITE_API_BASE_URL=http://localhost:3002`). Commands below show the default port 3000. Nothing else differed.

**Static checks:**

| # | Command | Observed | Result |
| --- | --- | --- | --- |
| S1 | `npm ci && npm run typecheck && npm run build && npm test` (backend) | 34 files, 901 tests passed (includes `osp95-docker.test.ts`) | Pass |
| S2 | `npm ci && npm run typecheck && npm test && npm run build` (web, placeholder `VITE_*`) | 34 files, 532 tests passed; build OK | Pass |

**Compose stack (`docker compose --env-file .env.docker up --build -d`):**

| # | Command | Observed | Result |
| --- | --- | --- | --- |
| L0 | `docker compose config --quiet` (without `--env-file`) | exit 1: `required variable CONNECT_DOCKER_ENV is missing a value: Run docker compose with --env-file .env.docker` | Pass (guard) |
| L1 | `docker compose --env-file .env.docker ps` | `backend Up (healthy)`, `web Up (healthy)` | Pass |
| L2 | `curl -i http://localhost:3000/api/v1/health` | `HTTP/1.1 200 OK`, `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `{"status":"ok","service":"connect-backend","version":"v1"}` | Pass |
| L3 | `curl -sI -H 'Origin: http://localhost:5173' …/api/v1/health` | `Access-Control-Allow-Origin: http://localhost:5173` | Pass |
| L4 | Backend container → Supabase: `fetch('http://host.docker.internal:54321/auth/v1/health')` | `200` | Pass |
| L5 | Browser auth flow: Supabase magic-link session from `127.0.0.1:54321`, then `POST /api/v1/auth/session` → `GET /api/v1/auth/me` → `POST /api/v1/auth/logout` with `Origin: http://localhost:5173`. The CORS preflight was also checked. | preflight `204`; `200` (role `coordinator`, ACAO `http://localhost:5173`) → `200` → `204`; temporary user deleted | Pass |
| L6 | `exec backend id -u`, `ls -A /app`, `docker image inspect connect-backend:local --format '{{json .Config.Env}}' \| grep -c SUPABASE`, `docker history … \| grep -ci service_role` | `1000`; `dist node_modules package.json`; `0` (no keys baked into the image; the running container gets them from `env_file`); `0` | Pass |
| L7 | `curl http://localhost:5173/`, `/login`, `/admin/users` | `200 text/html` (SPA fallback) | Pass |
| L8 | `curl http://localhost:5173/assets/does-not-exist.js`; a real hashed asset | `404`; `200`, `Cache-Control: public, max-age=31536000, immutable` | Pass |
| L9 | `curl http://localhost:5173/healthz`; `exec web id -u`; headers on `/` | `ok`; `101`; `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-cache` | Pass |

Image sizes: `connect-backend:local` 302 MB, of which the Node 26 binary is 141 MB, `node_modules` 34 MB and `dist` 0.6 MB. `connect-web:local` is 91 MB.

**Production mode (`--profile prod-check up -d backend-prod`, port 3001, `NODE_ENV=production`, `TRUST_PROXY=1`):**

| # | Command | Observed | Result |
| --- | --- | --- | --- |
| P0 | `docker inspect --format '{{.State.Health.Status}}' connect-backend-prod-1` | `healthy`; log shows `Server listening on port 3000 (production mode)` | Pass |
| P1 | `curl -i -H 'X-Forwarded-Proto: http' http://localhost:3001/api/v1/health` | `HTTP/1.1 426 Upgrade Required`, `Upgrade: TLS/1.2, HTTP/1.1`, `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `{"error_code":"HTTPS_REQUIRED","message":"HTTPS is required. Retry this request over https://."}` | Pass |
| P2 | `curl -i http://localhost:3001/api/v1/health` (no header) | `HTTP/1.1 426 Upgrade Required`, same body | Pass |
| P3 | `curl -i -H 'X-Forwarded-Proto: https' http://localhost:3001/api/v1/health` (simulates Render's edge) | `HTTP/1.1 200 OK` + HSTS | Pass |
| P4 | `/docs`, `/openapi.json` in production | `404`, `404` | Pass |
| P5 | Same image with `NODE_ENV=production TRUST_PROXY=0` | `unhealthy`, plus the startup warning about `TRUST_PROXY=0` | Pass (fails loudly) |
| P6 | Same image with `PORT=10000` (as Render injects) | listens on 10000, `healthy`, `200` | Pass |
| P7 | `docker stop` on `backend-prod` | stopped in under 1 s, exit code 0 (tini forwards SIGTERM) | Pass |

## 5. Render setup (manual)

Render is configured by hand in the dashboard; there is no `render.yaml`.

0. **Prerequisite:** the hosted Supabase project has every migration applied (`npx supabase link --project-ref <ref>`, then `npx supabase db push`). The OSP-97 migration replaces the old stub tables. The access token hook must be enabled as described in [supabase-settings.md](supabase-settings.md).
1. In Render, choose **New → Web Service** and connect `C-O-N-N-E-C-T/connect-backend`. Use branch `OSP-95` to verify before merging, then switch to `main`.
2. **Language:** Docker. Root Directory: empty. Dockerfile Path: `./Dockerfile`. Docker Build Context: `.`. Instance type: Free. Region: Frankfurt.
3. **Environment variables**, entered in the dashboard only:

   | Key | Value |
   | --- | --- |
   | `NODE_ENV` | `production` |
   | `TRUST_PROXY` | `1` |
   | `CORS_ORIGIN` | Web dashboard URL. The dashboard is not hosted yet, so use `http://localhost:5173` for now. It must be a valid URL. |
   | `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | From the hosted Supabase project |
   | `DATABASE_URL` | Hosted connection string. Prefer the IPv4 session pooler, because the direct `db.<ref>` host is IPv6-only. |

   Do **not** set `PORT` (Render injects it) or any `SEED_*` variable. Never upload `.env`.
4. **Advanced:** leave **Health Check Path empty** (see §7). Turn on Auto-Deploy on commit.
5. Deploy, then run §6 and fill in the table.

## 6. Live verification (2026-12-09)

**Live URL:** `https://connect-backend-y02h.onrender.com` (Render Free, Frankfurt, Docker runtime, branch `OSP-95`, first deploy of commit `ab270d5`)

```bash
S=connect-backend-y02h.onrender.com
# R1: HTTPS + HSTS
curl -sSI https://$S/api/v1/health
# R2: HTTP -> HTTPS redirect
curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' http://$S/api/v1/health
# R3: TLS 1.2 and 1.3 negotiate
openssl s_client -connect $S:443 -servername $S -tls1_2 </dev/null 2>/dev/null | grep -E 'Protocol|Cipher'
openssl s_client -connect $S:443 -servername $S -tls1_3 </dev/null 2>/dev/null | grep -E 'Protocol|Cipher'
# R4: TLS 1.1 rejected by the server
openssl s_client -connect $S:443 -servername $S -tls1_1 -cipher 'DEFAULT@SECLEVEL=0' </dev/null
# R5: cold start (after 15+ minutes idle)
curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' https://$S/api/v1/health
```

**How to read the TLS 1.1 result (R4):**

- **Valid proof:** exit code 1, a server alert (`tlsv1 alert protocol version` / alert 70, or `handshake failure`), `Cipher is (NONE)`, and more than 0 bytes written, which shows a ClientHello was sent. Add `-msg` to see the ClientHello with version `0x0302`.
- **Not proof:** `no protocols available` or `no ciphers available`. Those mean the local client refused before contacting the server. OpenSSL 4.x does this without `@SECLEVEL=0`.
- **Fallbacks:** `/usr/bin/openssl s_client … -tls1_1` (LibreSSL on macOS), or `/usr/bin/curl -v --tlsv1.1 --tls-max 1.1 https://$S/api/v1/health`.

| # | Check | Expected | Observed | Result |
| --- | --- | --- | --- | --- |
| R1 | HTTPS health | `HTTP/2 200`, `strict-transport-security: max-age=31536000; includeSubDomains` | `HTTP/2 200`, `strict-transport-security: max-age=31536000; includeSubDomains`, body `{"status":"ok","service":"connect-backend","version":"v1"}` | Pass |
| R2 | HTTP redirect | `301 https://$S/api/v1/health`. Render does not document the exact code; if it returns 308, record that and tell the AC owner. | `HTTP/1.1 301 Moved Permanently`, `Location: https://connect-backend-y02h.onrender.com/api/v1/health` | Pass |
| R3 | TLS 1.2 / 1.3 | `TLSv1.2` / `TLSv1.3` negotiated | `New, TLSv1.2, Cipher is ECDHE-ECDSA-AES128-GCM-SHA256`; `New, TLSv1.3, Cipher is TLS_AES_256_GCM_SHA384` | Pass |
| R4 | TLS 1.1 | server alert, handshake fails | `tlsv1 alert protocol version … SSL alert number 70`, `read 7 bytes and written 151 bytes`, `Cipher is (NONE)` (OpenSSL 4.1.0 with `DEFAULT@SECLEVEL=0`). TLS 1.0 (`-tls1`): same alert 70. | Pass (AC-19) |
| R5 | Cold start | `200`, time recorded | After 21 minutes idle (09:44 UTC): first request `200` in `12.43s` (instance spin-up); next request `200` in `0.20s` | Pass |
| R6 | Production hardening | `/docs`, `/openapi.json` disabled; bad token rejected; CORS origin | `404`, `404`; `POST /api/v1/auth/session` with a garbage Bearer token: `401 UNAUTHENTICATED`; `access-control-allow-origin: http://localhost:5173` | Pass |

## 7. Render health check: decision and risk

**Decision: Health Check Path is left empty (Option A).** Render's HTTP health check sends a GET to the path, and only a 2xx or 3xx response counts as healthy. Render does not document sending `X-Forwarded-Proto`. If the probe reaches the app without that header, it gets `426`, and the deploy can fail. With the path empty, Render checks that the port accepts TCP connections. The app does no I/O at startup (`createClient` does not connect), so listening on the port means it is ready.

**Optional follow-up (Option B, not implemented):** exempt only `GET`/`HEAD /health` (the root liveness route, which returns no data) from `requireHttps`, and keep `/api/v1/health` enforced so the AC-19 proofs do not change. This would need:

- unit tests in `tests/osp64-security.test.ts`:
  - `GET /health` and `HEAD /health` return 200 in production without the header;
  - `GET /api/v1/health`, `POST /health` and `GET /HEALTH` still return 426;
- then setting the Render Health Check Path to `/health`.

This changes security behaviour, so it needs a separate decision.

You can also test Render's behaviour directly: set the path to `/api/v1/health` on one deploy. If the deploy hangs or fails its health check, Render's probe does not send the header. Clear the path again and record the result here.

## 8. Render free tier behaviour

- The service spins down after 15 minutes with no inbound traffic. The next request waits while the instance starts, which can take up to about a minute (measured: 12.4s on 2026-12-09, see R5).
- Rate-limit counters are kept in memory and reset on every restart.
- The free quota is about 750 instance hours per month.
- Before a demo, warm the service up with `curl https://connect-backend-y02h.onrender.com/api/v1/health`.
- The first mobile or web login after an idle period can hit a client timeout. Retrying works once the instance is up.

## 9. Pointing the Android app at Render

In `connect-mobile/local.properties`, which is git-ignored and never committed:

```properties
# The SAME hosted project Render's SUPABASE_URL uses
SUPABASE_URL=https://<project-ref>.supabase.co
SUPABASE_ANON_KEY=<anon key of that project>
# No trailing slash, no /api/v1
API_BASE_URL=https://connect-backend-y02h.onrender.com
# Debug builds only; default true = fake backend
CONNECT_FAKE_BACKEND=false
```

Comments must be on their own line: `.properties` files have no trailing comments, so `false   # ...` would make the value invalid and fail the build.

- `CONNECT_FAKE_BACKEND` affects **debug** builds only, and it defaults to `true` (fake backend). Release builds always use the real backend.
- Only `true` or `false` are accepted (case-insensitive). Any other value fails the build.
- The same keys can be set as environment variables. If a key is in both places, `local.properties` wins.
- Rebuild after changing these values: `./gradlew installDebug`.
- `http://` URLs do not work: the network security config sets `cleartextTrafficPermitted="false"`. The Render URL is HTTPS.
