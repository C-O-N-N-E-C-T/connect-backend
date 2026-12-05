# OSP-96: OpenAPI 3.0 documentation and Swagger UI

Scope: a machine-readable OpenAPI 3.0.3 document for every endpoint, an interactive Swagger UI, and
tests that keep both in line with the code.
Depends on: OSP-60/70 (auth endpoints), OSP-61 (guard), OSP-62 (RBAC), OSP-64 (HTTPS, rate limit),
OSP-66 (admin API), OSP-97 (sync, victims).

| Path | Serves |
|---|---|
| `GET /docs` | `301` to `/docs/` |
| `GET /docs/` | Swagger UI (assets below `/docs/`) |
| `GET /openapi.json` | The OpenAPI document |

All three are **off in production** (see section 3).

## 1. Documented operations

17 operations. Every operation can also answer `426 HTTPS_REQUIRED` (production, plain HTTP). Every
operation except the two health checks can also answer `400 VALIDATION_ERROR` (malformed or oversized
JSON body, even on endpoints that read no body), `401 UNAUTHENTICATED` and `500 INTERNAL_ERROR`.
Guarded operations ("session") can answer `403 ACCOUNT_DISABLED`, `SESSION_NOT_BOUND` or
`DEVICE_REVOKED`, plus `ROLE_FORBIDDEN` when they are role-restricted.

| Method | Path | operationId | Auth | Roles | Success | Further errors |
|---|---|---|---|---|---|---|
| GET | `/health` | `getHealth` | none | - | 200 | - |
| GET | `/api/v1/health` | `getApiHealth` | none | - | 200 | - |
| POST | `/api/v1/auth/session` | `createSession` | token | any | 200, `no-store` | 403 `ACCOUNT_DISABLED` / `DEVICE_REVOKED`, 429 |
| POST | `/api/v1/auth/logout` | `logout` | session | any | 204 | 429 |
| GET | `/api/v1/auth/me` | `getMe` | session | any | 200, `no-store` | - (not rate limited) |
| POST | `/api/v1/sync` | `syncBatch` | session | rescuer | 200 | - |
| GET | `/api/v1/victims` | `listVictims` | session | coordinator, administrator | 200, `no-store` | - |
| GET | `/api/v1/victims/{id}` | `getVictim` | session | coordinator, administrator | 200, `no-store` | 404 |
| PATCH | `/api/v1/victims/{id}/override` | `overrideVictim` | session | coordinator | 200 | 404 |
| POST | `/api/v1/assignments` | `createAssignment` | session | coordinator | 201 (stub, `x-stub: true`) | - |
| GET | `/api/v1/admin/users` | `listUsers` | session | administrator | 200, `no-store` | - |
| POST | `/api/v1/admin/users` | `createUser` | session | administrator | 201, `no-store` | 403 `ROLE_FORBIDDEN` for `role: administrator`, 409 duplicate e-mail |
| GET | `/api/v1/admin/users/{id}/devices` | `listUserDevices` | session | administrator | 200, `no-store` | 404 |
| POST | `/api/v1/admin/users/{id}/devices/{deviceId}/revoke` | `revokeUserDevice` | session | administrator | 200, `no-store` | 404 |
| POST | `/api/v1/admin/users/{id}/revoke-all` | `revokeAllUserSessions` | session | administrator | 200, `no-store` | 404, 409 own account |
| POST | `/api/v1/admin/users/{id}/reactivate` | `reactivateUser` | session | administrator | 200, `no-store` | 404 |
| GET | `/api/v1/admin/audit-logs` | `listAuditLogs` | session | administrator | 200, `no-store` | - |

"token" means a valid Bearer token without a bound device (only `POST /api/v1/auth/session`);
"session" means the full OSP-61 guard. Allowed roles are published per operation as
`x-required-roles`. The document's description holds the full error code table, the auth flow and
the role matrix.

## 2. How the document stays in line with the code

```
src/types/errors.ts         ERROR_CODES  ->  ErrorCode type and the OpenAPI error enums
src/schemas/*.ts            request schemas the routes validate with (same instances)
src/schemas/responses.ts    response schemas; compile-time checks against the TS types
src/openapi/operations.ts   API_OPERATIONS: the one list of documented operations
src/openapi/document.ts     buildOpenApiDocument(): registry -> OpenAPI 3.0.3
src/routes/docs.ts          /docs, /openapi.json
```

- **Requests:** `API_OPERATIONS` references the Zod schemas the routes validate with, not copies.
  A changed limit (for example `SYNC_MAX_OBSERVATIONS`) changes the document automatically.
- **Responses:** every response body has a `.strict()` Zod schema in `src/schemas/responses.ts`. Routes
  mark their response literals with `satisfies <Type>`, and a type-level check at the end of the file
  compares each schema with the TypeScript type the code really returns (`VictimRecord`,
  `AdminUserRow`, `SyncResponse`, ...). A mismatch breaks `npm run typecheck`.
- **Errors:** `ErrorCode` is derived from `ERROR_CODES`. Per operation, the builder adds the shared
  codes (HTTPS, guard, body parser, rate limiter, roles) to the operation's own ones; the result is
  exported as `errorCodesFor(op)` so the tests use the same list.
- **Routes:** the tests compare the routes the app registers with `API_OPERATIONS`, so a new or
  removed endpoint without a matching entry fails `npm test`.
- `zod-to-openapi` is an extension of Zod (`src/openapi/zod-extend.ts`). It only adds `.openapi()`;
  `parse` / `safeParse` behave exactly as before. The routes import only types from the new modules.

## 3. Access policy

- **Disabled in production.** The docs router checks `env.NODE_ENV` on every request. With
  `production` it leaves the router and the request ends in the normal `404 NOT_FOUND` handler, for
  `/docs`, everything below `/docs/` and `/openapi.json`. The document is built lazily on the first
  request, so production never builds it. No extra environment variable.
- **Why not administrator-only:** a browser sends no `Authorization` header when it loads the page and
  its assets, the API has no cookie session, and the guard also needs a device-bound session. The
  docs describe the public contract only (no secrets, no data), so off-in-production is enough.
- **Order in `app.ts`:** helmet -> `requireHttps` -> CORS -> `/health` -> docs -> `/api/v1`. Plain HTTP
  in production still gets `426` first. `/api/v1/docs` is an ordinary unknown `/api/v1` path (`401`
  without a token). The docs never reach the auth guard or the rate limiter.
- **CSP:** the docs replace the app-wide Content Security Policy with their own: `script-src 'self'`
  (Swagger UI's init code is the separate file `/docs/swagger-ui-init.js`, so no inline script and
  no `unsafe-eval`), `style-src 'self' 'unsafe-inline'` (inline styles in the page), `img-src 'self'
  data:`, `connect-src 'self'`, and no `upgrade-insecure-requests` (it would break the assets on
  `http://localhost`). Every other route keeps the default helmet CSP.
- The Swagger UI validator badge is disabled (`validatorUrl: null`), so the page makes no external
  calls.

## 4. Error contract and authentication in the document

- `ErrorResponse` (`{ error_code, message }`, `error_code` from `ERROR_CODES`) is a component. Each
  error response of an operation lists only the codes that status can carry for that operation.
- Documented headers: `WWW-Authenticate: Bearer` on 401, `Upgrade` on 426, `RateLimit-*` and
  `Retry-After` on 429, `Cache-Control: no-store` on the success responses that send it.
- Security scheme `bearerAuth` (HTTP bearer, JWT). Health checks have `security: []`. The scheme
  description states that protected endpoints also need the session bound through
  `POST /api/v1/auth/session` (otherwise `403 SESSION_NOT_BOUND`).

## 5. Local usage

```
npm run dev                      # then open http://localhost:3000/docs
```

1. Sign in with Supabase Auth (for example a seeded account) and copy the access token.
2. **Authorize** in Swagger UI and paste the token (without `Bearer `).
3. Call `POST /api/v1/auth/session` first with `{ "device_id": "<uuid>", "device_name": "Swagger" }`.
   Every other protected endpoint answers `403 SESSION_NOT_BOUND` until then.

Export the document without starting the server (no `.env` needed):

```
npm run openapi:export -- openapi.json      # or: npm run -s openapi:export > openapi.json
```

## 6. Tests

All run in `npm test` (no network, no database; real Supabase is spied and must not be called).

| File | Checks |
|---|---|
| `tests/osp96-openapi-document.test.ts` | Valid OpenAPI 3.0.3 (`@apidevtools/swagger-parser`); `info.version` equals `package.json`; 17 unique operations; security, shared error statuses, roles, rate-limit 429s; request bodies are the route schemas; component spot checks |
| `tests/osp96-openapi-routes.test.ts` | Registered routes equal the documented operations; every documented operation is routed; undocumented roles get `403 ROLE_FORBIDDEN`; no token gets `401` |
| `tests/osp96-docs-route.test.ts` | Redirect, Swagger UI page and assets, `/openapi.json`, docs CSP, `404` in production, `426` over plain HTTP in production |
| `tests/osp96-response-conformance.test.ts` | One real response per operation and representative errors parse against the documented schema and status |
| `tests/osp96-api-flows.test.ts` | Field-to-dashboard and administrator provisioning flows, every response conforming |
| `tests/osp96-schema-validation.test.ts` | Request, environment and response schemas not covered by earlier tests |

Shared helper: `tests/helpers/osp96-contract.ts` (`expectConforms`, and an app wired to every in-memory fake).

## 7. Maintenance

A new endpoint needs, in the same change:

1. the route in `src/routes/*` (registered through `createProtectedApiRouter`);
2. an entry in `API_OPERATIONS` (`src/openapi/operations.ts`) that references the route's request
   schemas, plus a component name in `REQUEST_BODY_COMPONENTS` if it has a body;
3. a response schema in `src/schemas/responses.ts` and `satisfies <Type>` on the response literal.

A new column that reaches a response must be added to its response schema (the schemas are strict).
A release bumps `OPENAPI_INFO_VERSION` together with `package.json` (a test compares them).

`@asteasolutions/zod-to-openapi` stays on `^7.3.4` while the project uses Zod 3; version 8 and later
require Zod 4.

## 8. Known limits

- Responses are not validated at runtime; the conformance tests and the type checks cover them.
- `POST /api/v1/assignments` is still a stub (`x-stub: true`): validated and echoed back, not stored.
- `/admin/audit-logs` `from` / `to` must be UTC timestamps ending in `Z`; offsets such as `+03:00`
  answer 400.
- Zod rules without a JSON Schema form (at least one sync item, non-empty override payload, trimming,
  lower-cased e-mail) are written in the request component descriptions.
- The `offset` query parameter is shown as `nullable`: the generator derives it from
  `z.coerce.number()`, which accepts `null`. A query string cannot send `null`, so this has no effect.
