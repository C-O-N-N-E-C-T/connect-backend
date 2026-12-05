import './zod-extend.js';
import {
  OpenAPIRegistry,
  OpenApiGeneratorV3,
  type ResponseConfig,
} from '@asteasolutions/zod-to-openapi';
import { z, type ZodTypeAny } from 'zod';
import { createUserBodySchema } from '../schemas/admin.js';
import { sessionRequestSchema } from '../schemas/auth-session.js';
import {
  assignmentBodySchema,
  syncBodySchema,
  victimOverrideBodySchema,
} from '../schemas/business.js';
import { errorResponseSchema } from '../schemas/responses.js';
import { APP_ROLES } from '../types/database.js';
import { ERROR_CODES, type ErrorCode } from '../types/errors.js';
import { API_OPERATIONS, type ApiOperation } from './operations.js';

/**
 * OSP-96: builds the OpenAPI 3.0 document from `API_OPERATIONS` and the Zod schemas the routes
 * use. Nothing here touches env, Supabase or the routers, so tests and the export script can
 * build the document without a running app.
 */

export type OpenApiDocument = ReturnType<OpenApiGeneratorV3['generateDocument']>;

/** Must equal the `version` in package.json (checked by the tests). */
export const OPENAPI_INFO_VERSION = '0.4.0';

/**
 * Component names of the request bodies (`$ref` targets), plus the rules a JSON schema cannot
 * express. Every documented body needs an entry.
 */
const REQUEST_BODY_COMPONENTS: ReadonlyArray<readonly [ZodTypeAny, string, string]> = [
  [sessionRequestSchema, 'SessionRequest', 'Unknown keys are ignored; `device_name` is trimmed.'],
  [syncBodySchema, 'SyncRequest', 'At least one observation or field note is required.'],
  [
    victimOverrideBodySchema,
    'VictimOverrideRequest',
    '`payload` must contain at least one field; `reason` is trimmed.',
  ],
  [assignmentBodySchema, 'AssignmentRequest', '`note` is trimmed.'],
  [
    createUserBodySchema,
    'CreateUserRequest',
    "Unknown keys are ignored; `email` is trimmed and lower-cased. `role: 'administrator'` " +
      'passes validation but is refused with 403 `ROLE_FORBIDDEN`.',
  ],
];

/** HTTP status and meaning of every error code (typed by `ErrorCode`, so none can be missing). */
const ERROR_CODE_TABLE: Record<ErrorCode, { status: number; meaning: string }> = {
  UNAUTHENTICATED: { status: 401, meaning: 'Missing, malformed, expired or invalid access token.' },
  ROLE_FORBIDDEN: { status: 403, meaning: 'The role of the account may not call this endpoint.' },
  SESSION_NOT_BOUND: {
    status: 403,
    meaning: 'The token session is not bound to a device; call `POST /api/v1/auth/session`.',
  },
  DEVICE_REVOKED: { status: 403, meaning: 'The device has been revoked by an administrator.' },
  ACCOUNT_DISABLED: {
    status: 403,
    meaning: 'The account is disabled, has no profile, or was globally signed out.',
  },
  RATE_LIMITED: { status: 429, meaning: 'Too many authentication requests.' },
  HTTPS_REQUIRED: { status: 426, meaning: 'Plain HTTP in production; retry over HTTPS.' },
  VALIDATION_ERROR: {
    status: 400,
    meaning: 'Malformed or oversized JSON body, or invalid parameters, query or body.',
  },
  NOT_FOUND: { status: 404, meaning: 'Unknown endpoint or record.' },
  CONFLICT: { status: 409, meaning: 'The request conflicts with the current state.' },
  INTERNAL_ERROR: {
    status: 500,
    meaning: 'Unexpected error, Auth service outage or database error. Details are never sent.',
  },
};

const STATUS_DESCRIPTIONS: Record<number, string> = {
  400: 'Validation failed.',
  401: 'Not authenticated.',
  403: 'Forbidden.',
  404: 'Not found.',
  409: 'Conflict.',
  426: 'HTTPS required (production only).',
  429: 'Rate limit exceeded (10 requests per minute per client IP).',
  500: 'Internal error.',
};

const stringHeader = (description: string, example?: string) => ({
  description,
  schema: { type: 'string' as const, ...(example === undefined ? {} : { example }) },
});

const STATUS_HEADERS: Record<number, ResponseConfig['headers']> = {
  401: { 'WWW-Authenticate': stringHeader('Always `Bearer` (RFC 6750).', 'Bearer') },
  426: { Upgrade: stringHeader('Protocols to retry with.', 'TLS/1.2, HTTP/1.1') },
  429: {
    'RateLimit-Policy': stringHeader('Limit and window (IETF draft-6).', '10;w=60'),
    'RateLimit-Limit': stringHeader('Requests allowed per window.', '10'),
    'RateLimit-Remaining': stringHeader('Requests left in the window.', '0'),
    'RateLimit-Reset': stringHeader('Seconds until the window resets.', '42'),
    'Retry-After': stringHeader('Seconds to wait before retrying.', '42'),
  },
};

/**
 * Every error status an operation can answer, with its codes: the shared ones (HTTPS, guard,
 * body parser, rate limiter, roles) plus the operation's own `errors`. Statuses ascending.
 */
export function errorCodesFor(op: ApiOperation): Map<number, ErrorCode[]> {
  const codes = new Map<number, ErrorCode[]>();
  const add = (status: number, ...list: readonly ErrorCode[]) => {
    const current = codes.get(status) ?? [];
    codes.set(status, [...new Set([...current, ...list])]);
  };

  add(426, 'HTTPS_REQUIRED');
  if (op.auth !== 'none') {
    // `jsonBody` runs on every protected route (and on /auth/session), so any of them can
    // answer 400 for a malformed body, even endpoints that read no body.
    add(400, 'VALIDATION_ERROR');
    add(401, 'UNAUTHENTICATED');
    add(500, 'INTERNAL_ERROR');
  }
  if (op.auth === 'token') add(403, 'ACCOUNT_DISABLED', 'DEVICE_REVOKED');
  if (op.auth === 'session') add(403, 'ACCOUNT_DISABLED', 'SESSION_NOT_BOUND', 'DEVICE_REVOKED');
  if (op.roles) add(403, 'ROLE_FORBIDDEN');
  if (op.rateLimited) add(429, 'RATE_LIMITED');
  for (const [status, list] of Object.entries(op.errors ?? {})) add(Number(status), ...list);

  return new Map([...codes].sort(([a], [b]) => a - b));
}

function errorResponses(op: ApiOperation): Record<string, ResponseConfig> {
  const responses: Record<string, ResponseConfig> = {};
  for (const [status, codes] of errorCodesFor(op)) {
    const schema = z
      .object({
        error_code: z.enum(codes as [ErrorCode, ...ErrorCode[]]),
        message: z.string(),
      })
      .strict();
    const codeList = codes.map((code) => `\`${code}\``).join(', ');
    responses[status] = {
      description: `${STATUS_DESCRIPTIONS[status] ?? 'Error.'} Error codes: ${codeList}.`,
      headers: STATUS_HEADERS[status],
      content: { 'application/json': { schema } },
    };
  }
  return responses;
}

function successResponse(op: ApiOperation): ResponseConfig {
  const { description, schema, noStore } = op.success;
  return {
    description,
    ...(noStore ? { headers: { 'Cache-Control': stringHeader('Never cached.', 'no-store') } } : {}),
    ...(schema ? { content: { 'application/json': { schema } } } : {}),
  };
}

function rbacTable(): string {
  const rows = API_OPERATIONS.filter((op) => op.auth !== 'none').map((op) => {
    const cells = APP_ROLES.map((role) => (!op.roles || op.roles.includes(role) ? 'yes' : '403'));
    return `| \`${op.method.toUpperCase()} ${op.path}\` | ${cells.join(' | ')} |`;
  });
  const header = [
    `| Endpoint | ${APP_ROLES.join(' | ')} |`,
    `|---|${'---|'.repeat(APP_ROLES.length)}`,
  ];
  return [...header, ...rows].join('\n');
}

function errorCodeTable(): string {
  const rows = [...ERROR_CODES]
    .sort((a, b) => ERROR_CODE_TABLE[a].status - ERROR_CODE_TABLE[b].status)
    .map((code) => {
      const { status, meaning } = ERROR_CODE_TABLE[code];
      return `| ${status} | \`${code}\` | ${meaning} |`;
    });
  return ['| Status | `error_code` | Meaning |', '|---|---|---|', ...rows].join('\n');
}

function infoDescription(): string {
  return `REST API of the CONNECT backend (offline-first earthquake search and rescue).

## Authentication

1. Sign in with Supabase Auth on the client and take the **access token**.
2. Call \`POST /api/v1/auth/session\` with \`Authorization: Bearer <token>\` and the device id.
   This binds the token's session to the device.
3. Call the other endpoints with the same \`Authorization\` header. A token whose session is not
   bound answers \`403 SESSION_NOT_BOUND\`; a revoked device \`403 DEVICE_REVOKED\`; a disabled
   account \`403 ACCOUNT_DISABLED\`.

The role is always read from the database, never from the token or the request.

## Unified HTTP Error Contract

Every error response has the body \`{ "error_code": "...", "message": "..." }\`.

${errorCodeTable()}

- Unknown paths under \`/api/v1\` answer \`401\` without a valid token and \`404\` with one;
  other unknown paths answer \`404 NOT_FOUND\`.
- In production, plain HTTP answers \`426 HTTPS_REQUIRED\` on every path.
- \`/api/v1/auth/*\` is limited to 10 requests per minute per client IP (\`429 RATE_LIMITED\`),
  except \`GET /api/v1/auth/me\`.

## Roles

${rbacTable()}

## This documentation

\`/docs\` and \`/openapi.json\` are served only outside production (\`NODE_ENV\` other than
\`production\`); in production both answer \`404\`.`;
}

const TAGS = [
  { name: 'Health', description: 'Liveness checks. Public.' },
  { name: 'Auth', description: 'Session binding, logout and session check (OSP-60, OSP-70).' },
  { name: 'Sync', description: 'Field data upload from the rescuer app (OSP-97).' },
  { name: 'Victims', description: 'Consolidated victim records (OSP-62, OSP-97).' },
  { name: 'Assignments', description: 'Rescuer assignments (stub).' },
  { name: 'Admin', description: 'Account, device and audit log administration (OSP-66).' },
];

/** Builds a fresh document on every call (tests); the docs route uses `getOpenApiDocument()`. */
export function buildOpenApiDocument(): OpenApiDocument {
  const registry = new OpenAPIRegistry();

  registry.registerComponent('securitySchemes', 'bearerAuth', {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
    description:
      'Supabase access token. Protected endpoints also need the session bound to a device via ' +
      '`POST /api/v1/auth/session`; otherwise they answer `403 SESSION_NOT_BOUND`.',
  });
  registry.register('ErrorResponse', errorResponseSchema);

  // register() returns a copy carrying the component name; the routes keep their originals.
  const requestBodies = new Map(
    REQUEST_BODY_COMPONENTS.map(([schema, name, description]) => [
      schema,
      registry.register(name, schema.openapi({ description })),
    ]),
  );

  for (const op of API_OPERATIONS) {
    const { params, query, body } = op.request ?? {};
    let bodySchema: ZodTypeAny | undefined;
    if (body) {
      bodySchema = requestBodies.get(body);
      if (!bodySchema) throw new Error(`OpenAPI: no component name for ${op.operationId} body`);
    }

    registry.registerPath({
      method: op.method,
      path: op.path,
      operationId: op.operationId,
      tags: op.tags,
      summary: op.summary,
      description: op.description,
      security: op.auth === 'none' ? [] : [{ bearerAuth: [] }],
      ...(op.roles ? { 'x-required-roles': [...op.roles] } : {}),
      ...(op.stub ? { 'x-stub': true } : {}),
      request: {
        params,
        query,
        ...(bodySchema
          ? { body: { required: true, content: { 'application/json': { schema: bodySchema } } } }
          : {}),
      },
      responses: {
        [op.success.status]: successResponse(op),
        ...errorResponses(op),
      },
    });
  }

  return new OpenApiGeneratorV3(registry.definitions).generateDocument({
    openapi: '3.0.3',
    info: {
      title: 'CONNECT Backend API',
      version: OPENAPI_INFO_VERSION,
      description: infoDescription(),
    },
    servers: [{ url: '/' }],
    tags: TAGS,
  });
}

let cachedDocument: OpenApiDocument | undefined;

/** Built on first use and reused; never built in production (the docs route is off there). */
export function getOpenApiDocument(): OpenApiDocument {
  cachedDocument ??= buildOpenApiDocument();
  return cachedDocument;
}
