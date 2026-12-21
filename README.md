# connect-backend

Node.js + Express + TypeScript backend API and Supabase CLI migrations for the **CONNECT** offline-first earthquake search-and-rescue coordination system (**Epic E10 — Authentication & Access Control**).

## Quick Start

1. **Install Node.js & dependencies:**
   Requires **Node.js `26.x` Active LTS** (fallback `24.x`; see `.nvmrc`).
   ```bash
   npm ci
   npx supabase --version
   ```
2. **Configure & verify environment variables:**
   ```bash
   cp .env.example .env
   ```
   Fill in `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, and `DATABASE_URL` in `.env` (never commit `.env`), then verify your local setup:
   ```bash
   node scripts/check-env.mjs
   ```
3. **Run in development mode:**
   ```bash
   npm run dev
   ```
4. **Seed pre-provisioned accounts (`OSP-59`, idempotent):**
   Fill `SEED_*` email and password variables in `.env`, then run:
   ```bash
   npm run seed
   ```
   This provisions the `'administrator'`, `'coordinator'`, and `'rescuer'` accounts via Supabase Auth Admin API (`email_confirm: true`, `app_metadata.role`) and upserts their `public.user_profiles` rows. Re-running `npm run seed` produces no duplicates or errors.
5. **Run tests & typecheck:**
   ```bash
   npm run typecheck
   npm test                    # unit tests (no network, no Docker)
   npx supabase start          # Docker must be running
   npm run test:integration    # Supertest API integration tests against the local stack
   npx supabase stop
   ```

## Environment Variables

| Variable | Local (`development`) | Docker compose (`backend` / `backend-prod`) | Render (`production`) | Purpose |
| --- | --- | --- | --- | --- |
| `NODE_ENV` | `development` | `development` / `production` | `production` | Enables HTTPS enforcement (`426 HTTPS_REQUIRED` for plain HTTP), hides internal error details and disables `/docs` and `/openapi.json` (`404`). |
| `PORT` | `3000` | `3000` (inside the container) | Injected by Render (`10000`); do not set | HTTP port the server listens on. |
| `CORS_ORIGIN` | `http://localhost:5173` | `http://localhost:5173` | Web Coordination Dashboard URL | The only origin allowed by CORS. |
| `TRUST_PROXY` | `0` | `0` / `1` | `1` | Number of reverse-proxy hops in front of the app. Needed so HTTPS detection and per-IP rate limiting see the real client. Leave `0` when no proxy is present. |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `DATABASE_URL` | Local/dev project | `host.docker.internal` URLs (set in `docker-compose.yml`); keys from the gitignored `.env.docker` | Production project | Supabase and database connection. Never expose the service role key to clients. |

## Security Behavior

- **HTTPS (NFR-SEC-02, AC-19):** In production, plain HTTP requests are rejected with `426 Upgrade Required`. TLS is terminated by Render, not by the app. On Render, a plain `http://` request is redirected to HTTPS by Render's edge (301 expected) before it reaches the app, so the 426 applies to requests that reach the app with `X-Forwarded-Proto: http`. That case is checked locally with the `backend-prod` compose service (see [Docker](#docker-local-osp-95)).
- **HSTS:** Responses include `Strict-Transport-Security` with a one-year max-age and `includeSubDomains`.
- **CORS:** Only `CORS_ORIGIN` receives an `Access-Control-Allow-Origin` header.
- **Rate limiting:** `/api/v1/auth/*` allows 10 requests per minute per client IP. Exceeding it returns `429 RATE_LIMITED`. The counter is in memory, so it applies per running instance. Exception: `GET /api/v1/auth/me` (OSP-70 dashboard session check) is not counted.

## Auth Endpoints (OSP-60)

| Endpoint | Guarded | Purpose |
| --- | --- | --- |
| `POST /api/v1/auth/session` | No (verifies the token itself) | Called right after Supabase sign-in with `{device_id, device_name}`. Binds the token's `session_id` to the device, writes a `LOGIN` audit row and returns `{user_id, role, device_id}`, plus a 72 h unsigned `offline_mission_grant` for rescuers. |
| `POST /api/v1/auth/logout` | Yes | Clears this session's device binding and writes a `LOGOUT` audit row. `204`, no body. Call it before Supabase `signOut()`. |
| `GET /api/v1/auth/me` | Yes | OSP-70 lightweight session check for the web dashboard. `200` `{user_id, role, device_id}` with `Cache-Control: no-store`; no audit row. A revoked device/account gets the guard's `403`. Exempt from the `/api/v1/auth/*` rate limit (exact `GET` only). |

Until `/auth/session` succeeds, every guarded request with that token gets `403 SESSION_NOT_BOUND`. Full contract and error codes: [docs/osp-60-auth-session.md](docs/osp-60-auth-session.md).

## Administrator Endpoints (OSP-66)

All of these require a token whose user has `role = 'administrator'`. Other roles get `403 ROLE_FORBIDDEN`.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/v1/admin/users?limit&offset` | List accounts (paged, newest first). |
| `POST /api/v1/admin/users` | Create a `rescuer` or `coordinator` account. `administrator` is refused with `403 ROLE_FORBIDDEN`. |
| `GET /api/v1/admin/users/:id/devices` | Devices of a user. Session ids are never returned. |
| `POST /api/v1/admin/users/:id/devices/:deviceId/revoke` | Revoke one device. Its next call gets `403 DEVICE_REVOKED`; other devices are unaffected. |
| `POST /api/v1/admin/users/:id/revoke-all` | Disable the account and delete all its sessions. Its calls get `403 ACCOUNT_DISABLED`. Refused for your own account (`409`). |
| `POST /api/v1/admin/users/:id/reactivate` | Re-enable a disabled account. Tokens issued before the disable stay invalid. |
| `GET /api/v1/admin/audit-logs` | Filter by `action_type`, `actor_user_id`, `target_record_id`, `from`, `to`; paged. |

Design, database functions and the manual verification steps: [docs/osp-66-admin-api.md](docs/osp-66-admin-api.md).

## API Documentation (OSP-96)

Outside production (`NODE_ENV` other than `production`), the server publishes its OpenAPI 3.0 document and Swagger UI:

| Path | Content |
| --- | --- |
| `/docs` | Swagger UI. Use **Authorize** with a Supabase access token, then call `POST /api/v1/auth/session` before any other protected endpoint. |
| `/openapi.json` | OpenAPI 3.0.3 document: all endpoints, request and response schemas, roles and error codes. |

In production both answer `404`. To get the document without running the server: `npm run openapi:export -- openapi.json`.

The document is generated from the same Zod schemas the routes validate with, and tests compare it with the registered routes and real responses. Details and maintenance rules: [docs/osp-96-openapi.md](docs/osp-96-openapi.md).

## Docker (local, OSP-95)

`docker-compose.yml` runs the backend and the web dashboard in separate containers. The database tier is the local Supabase stack, which runs in its own containers:

```
browser (host) -> web       http://localhost:5173   nginx + static SPA      (service: web)
               -> backend   http://localhost:3000   Express API             (service: backend)
               -> Supabase  http://127.0.0.1:54321  Kong/GoTrue/PostgREST   (Supabase CLI)
backend container -> Supabase via host.docker.internal:54321 (API) / :54322 (Postgres)
```

**Prerequisites:** Docker running, and `connect-web` checked out next to this repository (`../connect-web`). Ports 3000 and 5173 must be free, so stop `npm run dev` in either repo first.

1. Start the database tier:
   ```bash
   npx supabase start
   ```
2. Generate `.env.docker` once. It holds the local Supabase keys, is gitignored and never enters an image:
   ```bash
   { echo 'CONNECT_DOCKER_ENV=1'; npx supabase status -o env \
       --override-name auth.anon_key=SUPABASE_ANON_KEY \
       --override-name auth.service_role_key=SUPABASE_SERVICE_ROLE_KEY 2>/dev/null \
     | grep -E '^SUPABASE_(ANON|SERVICE_ROLE)_KEY='; } > .env.docker && chmod 600 .env.docker
   grep -c -E '^(CONNECT_DOCKER_ENV|SUPABASE_ANON_KEY|SUPABASE_SERVICE_ROLE_KEY)=' .env.docker   # expect 3
   ```
   Regenerate it after `npx supabase stop --no-backup` or a Supabase CLI upgrade, because the keys may change.
3. Build and start:
   ```bash
   docker compose --env-file .env.docker up --build -d
   docker compose --env-file .env.docker ps        # backend and web: healthy
   ```
4. Open **`http://localhost:5173`**. Use `localhost`, not `127.0.0.1`, because CORS matches the origin exactly. The API is at `http://localhost:3000`.
5. Stop:
   ```bash
   docker compose --env-file .env.docker down
   ```
   If `backend-prod` (below) is still running, stop it with `--profile prod-check down` as well.

Always pass `--env-file .env.docker`. Without it, compose refuses to start ("Run docker compose with --env-file .env.docker"). This guard exists because compose would otherwise read `.env`, which points to the hosted project. A `SUPABASE_ANON_KEY` exported in your shell overrides the anon key baked into the web image (compose interpolation); unset it before running compose. The backend container's keys always come from `.env.docker`.

**Production-mode check (426 proof).** `backend-prod` runs the same image the way Render does (`NODE_ENV=production`, `TRUST_PROXY=1`) on port 3001:

```bash
docker compose --env-file .env.docker --profile prod-check up --build -d backend-prod
curl -i -H 'X-Forwarded-Proto: http'  http://localhost:3001/api/v1/health   # 426 HTTPS_REQUIRED
curl -i                               http://localhost:3001/api/v1/health   # 426 HTTPS_REQUIRED
curl -i -H 'X-Forwarded-Proto: https' http://localhost:3001/api/v1/health   # 200 + HSTS (what Render's edge sends)
docker compose --env-file .env.docker --profile prod-check down
```

**Local login accounts (optional):** create `.env.local-supabase` (gitignored) by copying `.env.example`, setting `SUPABASE_URL=http://127.0.0.1:54321`, the two keys from `npx supabase status -o env`, and the `SEED_*` values. Then run `node --env-file=.env.local-supabase --import tsx src/scripts/seed.ts`. Values from Node's `--env-file` take precedence over dotenv's `.env`. Do not use plain `npm run seed` for this, because it reads `.env`, which targets the hosted project.

Image details (multi-stage build, non-root user, health check) and the recorded verification output: [docs/osp-95-deployment.md](docs/osp-95-deployment.md).

## Deployment (Render)

The backend is deployed to Render with the **Docker** runtime, using the `Dockerfile` in this repository. Full guide, verification commands and evidence: [docs/osp-95-deployment.md](docs/osp-95-deployment.md).

1. **Prerequisite:** the hosted Supabase project has all migrations applied (`npx supabase link --project-ref <ref>`, then `npx supabase db push`). The access token hook must be enabled as described in [docs/supabase-settings.md](docs/supabase-settings.md).
2. **Create a Web Service** in Render: New → Web Service → connect `C-O-N-N-E-C-T/connect-backend`. Branch: `main`, or `OSP-95` to verify before merging.
3. **Language:** Docker. Root Directory: empty. Dockerfile Path: `./Dockerfile`. Docker Build Context: `.`. Instance type: Free. Region: Frankfurt.
4. **Environment variables**, entered in the dashboard only. Never upload `.env` or commit secrets.
   - `NODE_ENV=production`
   - `TRUST_PROXY=1`
   - `CORS_ORIGIN=<web dashboard URL>`. The web dashboard is not hosted yet, so use `http://localhost:5173` for now. It must be a valid URL.
   - `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`: from the hosted project.
   - `DATABASE_URL`: the hosted connection string. Prefer the IPv4 session pooler, because the direct `db.<ref>` host is IPv6-only.
   - Do **not** set `PORT` (Render injects it) or any `SEED_*` variable.
5. **Advanced:** leave **Health Check Path empty**. Render then uses a TCP port check. An HTTP health check would reach the app without `X-Forwarded-Proto: https` and get `426`, which can fail the deploy; see the doc for the details and an optional follow-up. Turn Auto-Deploy on.
6. **Verify after the first deploy:**
   ```bash
   S=your-service.onrender.com   # replace with your Render host
   # Plain HTTP is redirected to HTTPS by Render's edge (expect 301 and an https:// Location)
   curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\n' http://$S/api/v1/health

   # HTTPS must work and send HSTS (expect 200 and Strict-Transport-Security)
   curl -sSI https://$S/api/v1/health

   # TLS 1.1 must be rejected by the server (AC-19)
   openssl s_client -connect $S:443 -servername $S -tls1_1 -cipher 'DEFAULT@SECLEVEL=0' </dev/null
   ```
   The free tier spins down after 15 minutes without traffic, so the first request after that can take up to about a minute.

## O6 experiment protocol and log collection (OSP-110)

`tools/o6-analysis/` holds the O6 field-test tooling for SOW S7 (E11 baseline tests T1-T3). It is not part of the server: `tsconfig.build.json` builds only `src/`, so nothing under `tools/` enters `dist/` or the Docker image.

- [`tools/o6-analysis/PROTOCOL.md`](tools/o6-analysis/PROTOCOL.md): procedure (environments, reference configuration, run types, checklists, battery procedure, first S7 session checklist).
- `bash tools/o6-analysis/collect/prepare-devices.sh --config <json> --serials S1,S2,...`: refuses release builds, pushes `experiment_config.json`, deletes only the experiment logs.
- `bash tools/o6-analysis/collect/collect-logs.sh --run o6-runs/<run id> --env <env> --roles S1=victim,...`: copies the logs into the run folder and writes `run.json` (device metadata, clock offset with uncertainty).
- Both accept `--dry-run` and run in macOS `/bin/bash` 3.2, bash 5 and Git Bash. Run folders go to `o6-runs/` (git-ignored); raw logs are never committed. Details and the `run.json` contract: [`tools/o6-analysis/collect/README.md`](tools/o6-analysis/collect/README.md).

## Continuous Integration (OSP-94)

`.github/workflows/ci.yml` runs on every pull request to `main`, on every push to `main`, and on manual dispatch. It uses no repository secrets.

| Job | Steps | Needs |
| --- | --- | --- |
| `unit` | `npm ci` → `npm run typecheck` → `npm run build` → `npm test` | none |
| `integration` | `npm ci` → `npx supabase start` → `npm run test:integration` → `npx supabase stop --no-backup` (always runs) | `unit` |

### Test strategy

- **Unit tests (`npm test`, `tests/*.test.ts`)** use fakes and in-memory stores (`tests/helpers/osp6*-fakes.ts`). They make no network or database calls. Under Vitest, `src/config/env.ts` uses built-in placeholder values for the Supabase variables, so there is no `.env` and no CI secret. SQL migrations are checked as text here.
- **API integration tests (`npm run test:integration`, `tests/integration/**`)** use Supertest against the real Express app, running in the same process. The app talks to a real **local Docker Supabase** (Postgres with all `supabase/migrations`, GoTrue, PostgREST). The CI job starts this stack with the pinned Supabase CLI from `devDependencies`.
  - **Why not mocks:** RLS, the audit-log triggers, the custom access token hook, the session binding and the retention purge only run inside the real Postgres/GoTrue. Mocking them would test nothing.
  - **Why not a plain `services: postgres` container:** the tests also need GoTrue and PostgREST.
- **O6 collection scripts (OSP-110, `tests/osp110-*.test.ts`)** run the bash scripts against a fake `adb` (`tests/fixtures/osp110/fake-adb.sh`) that answers from fixture files and records every call; no phone is needed. They are skipped where no bash is available.
- **Safety:** keys are read from `npx supabase status`, never from `.env` or secrets. A guard refuses to run if the API or DB host is not `127.0.0.1`/`localhost`. Details: [docs/osp-68-verification.md](docs/osp-68-verification.md).

## Releases and Versioning

- Versions follow [Semantic Versioning](https://semver.org/). Tags are annotated, use the form `vMAJOR.MINOR.PATCH`, and point at a commit on `main` that passed CI.
- `package.json` `version` matches the latest tag. Every tag gets a GitHub Release and an entry in [CHANGELOG.md](CHANGELOG.md).
- `v0.4.0` is the first tag. It is shared by `connect-backend`, `connect-web` and `connect-mobile` (Jira OSP-94 / VCTL-2). Earlier work was not tagged.

## Documentation
- [Supabase Project & Auth Settings (`docs/supabase-settings.md`)](./docs/supabase-settings.md)
- [Deny-by-default RLS and table privileges, OSP-63 (`docs/osp-63-rls.md`)](./docs/osp-63-rls.md)
- [Changelog (CHANGELOG.md)](./CHANGELOG.md)
- [OSP-68 integration tests (docs/osp-68-verification.md)](./docs/osp-68-verification.md)
- [OSP-97 sync and victim tables (docs/osp-97-sync.md)](./docs/osp-97-sync.md)
- [OSP-96 OpenAPI document and Swagger UI (docs/osp-96-openapi.md)](./docs/osp-96-openapi.md)
- [OSP-95 Docker, docker-compose and Render deployment (docs/osp-95-deployment.md)](./docs/osp-95-deployment.md)
- [OSP-110 O6 experiment protocol (tools/o6-analysis/PROTOCOL.md)](./tools/o6-analysis/PROTOCOL.md)
- [OSP-110 log collection scripts and run.json contract (tools/o6-analysis/collect/README.md)](./tools/o6-analysis/collect/README.md)
