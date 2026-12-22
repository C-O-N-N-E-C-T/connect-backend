# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- OSP-109: offline O6 log analysis tool (`tools/o6-analysis/`): reads a collected run folder and computes AC-05..AC-09 (delivery, latency, throughput, battery, dedup) into `metrics.md` and CSV files. Node type stripping, no new dependencies; `npm run o6:analyze` (optional `--strict`: exit 3 on any FAIL) and `npm run test:o6` (own tsconfig / Vitest config, extra CI step).
- OSP-109: rotated logs are read whole (the app rotates by rename, so a repeated row is a real AC-09 repeat); possible log gaps from deleted rotations are flagged per instance (`t0_may_be_late`, `t1_may_be_late` in `instances.csv`) and mark AC-05..AC-08 low confidence only where they could change the result; AC-05 is NOT ENOUGH DATA without a rescuer log; a relay log that starts inside an active interval counts from its first line.
- OSP-96: OpenAPI 3.0.3 document at `/openapi.json` and Swagger UI at `/docs`, both disabled in production. Generated from the route Zod schemas plus new response schemas (`src/schemas/responses.ts`); `npm run openapi:export` writes it without starting the server.
- OSP-96: tests that validate the document, compare it with the registered routes, check real responses against it and cover the remaining request schemas.
- OSP-95: production `Dockerfile` (multi-stage, Node 26 Alpine, non-root, tini, health check), allowlist `.dockerignore`, and `docker-compose.yml` (backend + web, local Supabase via the host gateway, `prod-check` profile for the 426 check); Render Docker deployment guide and verification record (`docs/osp-95-deployment.md`); static checks in `tests/osp95-docker.test.ts`.

### Changed
- `ErrorCode` is derived from the new `ERROR_CODES` list (no change to the codes).
- Route response literals are checked against the response schemas with `satisfies` (type-only, no runtime change).

### Fixed
- README: plain `http://` on Render is redirected to HTTPS by Render's edge (301 expected), not answered with 426 by the app. The 426 check now runs locally against the `backend-prod` compose service.

## [0.4.0] - 2026-12-05

First tagged release (Jira OSP-94, VCTL-2). The same version is tagged in connect-web and connect-mobile.

### Added
- OSP-94: GitHub Actions CI on every PR to `main`: typecheck, build, unit tests and Supertest API integration tests against a local Docker Supabase.
- OSP-57: Express + TypeScript service, validated env loader, Supabase CLI config, Node 26 / TypeScript 5.9 alignment, `check:env`.
- OSP-58: auth schema migrations and the custom access token hook.
- OSP-59: idempotent seeder for administrator / coordinator / rescuer accounts.
- OSP-67: 30-day retention purge function and pg_cron schedule.
- OSP-64: HTTPS enforcement (426), HSTS, strict CORS and auth rate limiting.
- OSP-61: JWT auth guard on `/api/v1` with exact public-route exclusions.
- OSP-62: `requireRole` RBAC middleware and business endpoint stubs.
- OSP-60: `POST /api/v1/auth/session` (device binding, login audit, offline grant) and `POST /api/v1/auth/logout`.
- OSP-65: append-only `audit_logs` and auditing of victim-data endpoints.
- OSP-66: administrator API (user provisioning, device and global revoke, audit log queries).
- OSP-70: `GET /api/v1/auth/me` session check.
- OSP-63: deny-by-default RLS policies and table privileges.
- OSP-68: local-only integration suite for AC-19 / AC-28.
- OSP-97: real `POST /api/v1/sync` with sequence-aware victim dedup, suspicious flagging and append-only `rescuer_observations`; `victim_records` / `field_notes` tables replace the OSP-58 stubs; TypeScript port of the 18-byte SOS codec tested against the shared protocol vectors.

### Changed
- `package.json` version 0.1.0 → 0.4.0.

[Unreleased]: https://github.com/C-O-N-N-E-C-T/connect-backend/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/C-O-N-N-E-C-T/connect-backend/releases/tag/v0.4.0
