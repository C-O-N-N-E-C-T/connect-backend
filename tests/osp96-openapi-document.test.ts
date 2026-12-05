import { readFileSync } from 'node:fs';
import SwaggerParser from '@apidevtools/swagger-parser';
import { describe, expect, it } from 'vitest';
import {
  OPENAPI_INFO_VERSION,
  buildOpenApiDocument,
  errorCodesFor,
  getOpenApiDocument,
} from '../src/openapi/document.js';
import { API_OPERATIONS } from '../src/openapi/operations.js';
import {
  auditLogsQuerySchema,
  createUserBodySchema,
  deviceIdParamSchema,
  listUsersQuerySchema,
  userIdParamSchema,
} from '../src/schemas/admin.js';
import { DEVICE_NAME_MAX_LENGTH, sessionRequestSchema } from '../src/schemas/auth-session.js';
import {
  SYNC_MAX_FIELD_NOTES,
  SYNC_MAX_OBSERVATIONS,
  assignmentBodySchema,
  syncBodySchema,
  victimIdParamSchema,
  victimOverrideBodySchema,
} from '../src/schemas/business.js';
import { APP_ROLES } from '../src/types/database.js';
import { ERROR_CODES } from '../src/types/errors.js';
import {
  operation,
  specDocument,
  specOperation,
  type SpecDocument,
  type SpecOperation,
} from './helpers/osp96-contract.js';

// OSP-96: static checks of the generated OpenAPI document. No app, no requests.

const doc = specDocument();
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

const SESSION_OPS = API_OPERATIONS.filter((op) => op.auth === 'session');
const PROTECTED_OPS = API_OPERATIONS.filter((op) => op.auth !== 'none');
const ROLE_OPS = API_OPERATIONS.filter((op) => op.roles);

function specOperations(d: SpecDocument): Array<[string, string, SpecOperation]> {
  return Object.entries(d.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, op]) => [path, method, op] as [string, string, SpecOperation]),
  );
}

function errorEnum(specOp: SpecOperation, status: number | string): string[] {
  const schema = specOp.responses[String(status)]?.content?.['application/json']?.schema as
    | { properties?: { error_code?: { enum?: string[] } } }
    | undefined;
  return schema?.properties?.error_code?.enum ?? [];
}

/** Every documented error code that is not in ERROR_CODES ("path method status code"). */
function unknownErrorCodes(d: SpecDocument): string[] {
  const known = new Set<string>(ERROR_CODES);
  return specOperations(d).flatMap(([path, method, op]) =>
    Object.keys(op.responses)
      .filter((status) => Number(status) >= 400)
      .flatMap((status) =>
        errorEnum(op, status)
          .filter((code) => !known.has(code))
          .map((code) => `${path} ${method} ${status} ${code}`),
      ),
  );
}

describe('OSP-96 OpenAPI document: structure', () => {
  it('is a valid OpenAPI 3.0.3 document (swagger-parser)', async () => {
    expect(doc.openapi).toBe('3.0.3');
    await expect(SwaggerParser.validate(structuredClone(doc) as never)).resolves.toBeDefined();
  });

  it('info.version equals the package.json version', () => {
    expect(doc.info.version).toBe(pkg.version);
    expect(OPENAPI_INFO_VERSION).toBe(pkg.version);
  });

  it('documents exactly the 17 operations of API_OPERATIONS, with unique operationIds', () => {
    const ops = specOperations(doc);
    const ids = ops.map(([, , op]) => op.operationId);
    expect(ops).toHaveLength(17);
    expect(API_OPERATIONS).toHaveLength(17);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(ids)).toEqual(new Set(API_OPERATIONS.map((op) => op.operationId)));
    for (const [path, method, specOp] of ops) {
      const op = operation(specOp.operationId);
      expect(`${op.method} ${op.path}`).toBe(`${method} ${path}`);
    }
  });

  it('documents every path template parameter as a required path parameter', () => {
    for (const [path, , op] of specOperations(doc)) {
      const templated = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      const inPath = (op.parameters ?? []).filter((p) => p.in === 'path');
      expect(inPath.map((p) => p.name).sort(), path).toEqual(templated);
      expect(inPath.every((p) => p.required === true), path).toBe(true);
    }
  });

  it('getOpenApiDocument() is memoized; buildOpenApiDocument() builds a fresh equal document', () => {
    const first = getOpenApiDocument();
    expect(getOpenApiDocument()).toBe(first);
    const fresh = buildOpenApiDocument();
    expect(fresh).not.toBe(first);
    expect(JSON.parse(JSON.stringify(fresh))).toEqual(JSON.parse(JSON.stringify(first)));
  });
});

describe('OSP-96 OpenAPI document: security and roles', () => {
  it('declares the bearerAuth HTTP bearer (JWT) scheme', () => {
    expect(doc.components.securitySchemes.bearerAuth).toMatchObject({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });
  });

  it('only the two health checks are public (security: []); everything else needs bearerAuth', () => {
    const publicIds = specOperations(doc)
      .filter(([, , op]) => Array.isArray(op.security) && op.security.length === 0)
      .map(([, , op]) => op.operationId)
      .sort();
    expect(publicIds).toEqual(['getApiHealth', 'getHealth']);
    for (const op of PROTECTED_OPS) {
      expect(specOperation(op, doc).security, op.operationId).toEqual([{ bearerAuth: [] }]);
    }
  });

  it('x-required-roles equals the roles of API_OPERATIONS and only role operations carry it', () => {
    for (const op of API_OPERATIONS) {
      expect(specOperation(op, doc)['x-required-roles'], op.operationId).toEqual(
        op.roles ? [...op.roles] : undefined,
      );
    }
    expect(ROLE_OPS.map((op) => op.operationId)).toHaveLength(12);
  });

  it('role operations document 403 ROLE_FORBIDDEN; operations without roles do not', () => {
    for (const op of API_OPERATIONS) {
      expect(errorEnum(specOperation(op, doc), 403).includes('ROLE_FORBIDDEN'), op.operationId).toBe(
        Boolean(op.roles),
      );
    }
  });

  it('the generated role table in info.description agrees with x-required-roles', () => {
    const description = doc.info.description ?? '';
    for (const op of PROTECTED_OPS) {
      const cells = APP_ROLES.map((role) => (!op.roles || op.roles.includes(role) ? 'yes' : '403'));
      expect(description).toContain(
        `| \`${op.method.toUpperCase()} ${op.path}\` | ${cells.join(' | ')} |`,
      );
    }
    for (const code of ERROR_CODES) expect(description).toContain(`\`${code}\``);
  });

  it('only createAssignment is marked x-stub', () => {
    const stubs = specOperations(doc)
      .filter(([, , op]) => op['x-stub'] === true)
      .map(([, , op]) => op.operationId);
    expect(stubs).toEqual(['createAssignment']);
  });
});

describe('OSP-96 OpenAPI document: error responses', () => {
  it('every documented error_code is a member of ERROR_CODES', () => {
    expect(unknownErrorCodes(doc)).toEqual([]);
  });

  it('sanity: the error_code check reports a code that is not in ERROR_CODES', () => {
    const mutated = specDocument();
    const schema = mutated.paths['/api/v1/auth/me']?.get?.responses['403']?.content?.['application/json']
      ?.schema as { properties: { error_code: { enum: string[] } } };
    schema.properties.error_code.enum.push('TEAPOT');
    expect(unknownErrorCodes(mutated)).toEqual(['/api/v1/auth/me get 403 TEAPOT']);
  });

  it('every error response is a strict { error_code, message } object whose enum equals errorCodesFor(op)', () => {
    for (const op of API_OPERATIONS) {
      const specOp = specOperation(op, doc);
      const errorStatuses = Object.keys(specOp.responses).filter((s) => Number(s) >= 400);
      expect(errorStatuses.map(Number), op.operationId).toEqual([...errorCodesFor(op).keys()]);
      for (const [status, codes] of errorCodesFor(op)) {
        const schema = specOp.responses[String(status)]?.content?.['application/json']?.schema;
        expect(schema, `${op.operationId} ${status}`).toMatchObject({
          type: 'object',
          required: ['error_code', 'message'],
          additionalProperties: false,
          properties: { message: { type: 'string' } },
        });
        expect(errorEnum(specOp, status), `${op.operationId} ${status}`).toEqual(codes);
      }
    }
  });

  it('every operation documents 426 HTTPS_REQUIRED with the Upgrade header', () => {
    for (const op of API_OPERATIONS) {
      const specOp = specOperation(op, doc);
      expect(errorEnum(specOp, 426), op.operationId).toEqual(['HTTPS_REQUIRED']);
      expect(specOp.responses['426']?.headers, op.operationId).toHaveProperty('Upgrade');
    }
  });

  it('every protected operation documents 400, 401 (with WWW-Authenticate) and 500', () => {
    for (const op of PROTECTED_OPS) {
      const specOp = specOperation(op, doc);
      expect(errorEnum(specOp, 400), op.operationId).toEqual(['VALIDATION_ERROR']);
      expect(errorEnum(specOp, 401), op.operationId).toEqual(['UNAUTHENTICATED']);
      expect(specOp.responses['401']?.headers, op.operationId).toHaveProperty('WWW-Authenticate');
      expect(errorEnum(specOp, 500), op.operationId).toEqual(['INTERNAL_ERROR']);
    }
    for (const id of ['getHealth', 'getApiHealth']) {
      expect(Object.keys(specOperation(operation(id), doc).responses).sort()).toEqual(['200', '426']);
    }
  });

  it('session operations document 403 ACCOUNT_DISABLED, SESSION_NOT_BOUND and DEVICE_REVOKED', () => {
    expect(SESSION_OPS).toHaveLength(14);
    for (const op of SESSION_OPS) {
      expect(errorEnum(specOperation(op, doc), 403), op.operationId).toEqual(
        expect.arrayContaining(['ACCOUNT_DISABLED', 'SESSION_NOT_BOUND', 'DEVICE_REVOKED']),
      );
    }
  });

  it('createSession documents 403 ACCOUNT_DISABLED and DEVICE_REVOKED only (it is the binding call)', () => {
    expect(errorEnum(specOperation(operation('createSession'), doc), 403).sort()).toEqual([
      'ACCOUNT_DISABLED',
      'DEVICE_REVOKED',
    ]);
  });

  it('429 RATE_LIMITED (with RateLimit-* and Retry-After) is documented on createSession and logout only', () => {
    const limited = specOperations(doc)
      .filter(([, , op]) => op.responses['429'])
      .map(([, , op]) => op.operationId)
      .sort();
    expect(limited).toEqual(['createSession', 'logout']);
    for (const id of limited) {
      const specOp = specOperation(operation(id), doc);
      expect(errorEnum(specOp, 429)).toEqual(['RATE_LIMITED']);
      expect(Object.keys(specOp.responses['429']?.headers ?? {}).sort()).toEqual([
        'RateLimit-Limit',
        'RateLimit-Policy',
        'RateLimit-Remaining',
        'RateLimit-Reset',
        'Retry-After',
      ]);
    }
  });

  it('operation-specific 404 / 409 statuses are documented where the routes can answer them', () => {
    const with404 = API_OPERATIONS.filter((op) => specOperation(op, doc).responses['404']).map((o) => o.operationId);
    expect(with404.sort()).toEqual(
      ['getVictim', 'listUserDevices', 'overrideVictim', 'reactivateUser', 'revokeAllUserSessions', 'revokeUserDevice'].sort(),
    );
    const with409 = API_OPERATIONS.filter((op) => specOperation(op, doc).responses['409']).map((o) => o.operationId);
    expect(with409.sort()).toEqual(['createUser', 'revokeAllUserSessions']);
  });
});

describe('OSP-96 OpenAPI document: success responses', () => {
  it('each operation documents exactly one 2xx: its success status, with content unless 204', () => {
    for (const op of API_OPERATIONS) {
      const responses = specOperation(op, doc).responses;
      const success = Object.keys(responses).filter((s) => Number(s) < 400);
      expect(success, op.operationId).toEqual([String(op.success.status)]);
      const content = responses[String(op.success.status)]?.content;
      if (op.success.status === 204) expect(content, op.operationId).toBeUndefined();
      else expect(content?.['application/json']?.schema, op.operationId).toHaveProperty('$ref');
    }
    expect(operation('logout').success).toMatchObject({ status: 204 });
    expect(operation('logout').success.schema).toBeUndefined();
  });

  it('Cache-Control is documented on exactly the no-store successes', () => {
    for (const op of API_OPERATIONS) {
      const headers = specOperation(op, doc).responses[String(op.success.status)]?.headers ?? {};
      expect('Cache-Control' in headers, op.operationId).toBe(Boolean(op.success.noStore));
    }
  });
});

describe('OSP-96 OpenAPI document: request schemas are the route schemas', () => {
  const body = (id: string) => operation(id).request?.body;
  const query = (id: string) => operation(id).request?.query;
  const param = (id: string, name: string) => operation(id).request?.params?.shape[name];

  it('request bodies and queries are the same instances the routes validate with', () => {
    expect(body('createSession')).toBe(sessionRequestSchema);
    expect(body('syncBatch')).toBe(syncBodySchema);
    expect(body('overrideVictim')).toBe(victimOverrideBodySchema);
    expect(body('createAssignment')).toBe(assignmentBodySchema);
    expect(body('createUser')).toBe(createUserBodySchema);
    expect(query('listUsers')).toBe(listUsersQuerySchema);
    expect(query('listAuditLogs')).toBe(auditLogsQuerySchema);
  });

  it('path parameters use the route id schemas', () => {
    expect(param('getVictim', 'id')).toBe(victimIdParamSchema);
    expect(param('overrideVictim', 'id')).toBe(victimIdParamSchema);
    for (const id of ['listUserDevices', 'revokeUserDevice', 'revokeAllUserSessions', 'reactivateUser']) {
      expect(param(id, 'id'), id).toBe(userIdParamSchema);
    }
    expect(param('revokeUserDevice', 'deviceId')).toBe(deviceIdParamSchema);
  });

  it('operations with a body document it as a required JSON $ref to a named component', () => {
    const expected: Record<string, string> = {
      createSession: 'SessionRequest',
      syncBatch: 'SyncRequest',
      overrideVictim: 'VictimOverrideRequest',
      createAssignment: 'AssignmentRequest',
      createUser: 'CreateUserRequest',
    };
    for (const op of API_OPERATIONS) {
      const requestBody = specOperation(op, doc).requestBody;
      const name = expected[op.operationId];
      if (!name) {
        expect(requestBody, op.operationId).toBeUndefined();
        continue;
      }
      expect(requestBody?.required, op.operationId).toBe(true);
      expect(requestBody?.content['application/json']?.schema).toEqual({
        $ref: `#/components/schemas/${name}`,
      });
    }
  });
});

describe('OSP-96 OpenAPI document: component spot checks', () => {
  const schemas = doc.components.schemas;
  type Obj = { additionalProperties?: unknown; properties: Record<string, Record<string, unknown>> };

  it('SyncRequest is closed and carries the batch limits', () => {
    const sync = schemas.SyncRequest as unknown as Obj;
    expect(sync.additionalProperties).toBe(false);
    expect(sync.properties.observations?.maxItems).toBe(SYNC_MAX_OBSERVATIONS);
    expect(sync.properties.field_notes?.maxItems).toBe(SYNC_MAX_FIELD_NOTES);
    expect(SYNC_MAX_OBSERVATIONS).toBe(500);
    expect(SYNC_MAX_FIELD_NOTES).toBe(200);
  });

  it('SessionRequest limits device_name to DEVICE_NAME_MAX_LENGTH and stays open (unknown keys ignored)', () => {
    const session = schemas.SessionRequest as unknown as Obj;
    expect(session.properties.device_name).toMatchObject({ minLength: 1, maxLength: DEVICE_NAME_MAX_LENGTH });
    expect(DEVICE_NAME_MAX_LENGTH).toBe(100);
    expect(session.additionalProperties).not.toBe(false);
  });

  it('CreateUserRequest is not closed (unknown keys are stripped) and lists every role', () => {
    const create = schemas.CreateUserRequest as unknown as Obj;
    expect(create.additionalProperties).not.toBe(false);
    expect(create.properties.role?.enum).toEqual([...APP_ROLES]);
    expect(create.properties.password).toMatchObject({ minLength: 10, maxLength: 72 });
  });

  it('VictimOverrideRequest and AssignmentRequest are closed', () => {
    expect((schemas.VictimOverrideRequest as unknown as Obj).additionalProperties).toBe(false);
    expect((schemas.AssignmentRequest as unknown as Obj).additionalProperties).toBe(false);
  });

  it('paging query parameters: limit default 50, 1..100; offset default 0, max 100000', () => {
    for (const id of ['listUsers', 'listAuditLogs']) {
      const params = specOperation(operation(id), doc).parameters ?? [];
      const limit = params.find((p) => p.name === 'limit');
      const offset = params.find((p) => p.name === 'offset');
      expect(limit, id).toMatchObject({ in: 'query', required: false });
      expect(limit?.schema, id).toMatchObject({ type: 'integer', default: 50, minimum: 1, maximum: 100 });
      // `offset` is also rendered nullable (generator quirk, see docs/osp-96-openapi.md section 8).
      expect(offset?.schema, id).toMatchObject({ type: 'integer', default: 0, minimum: 0, maximum: 100000 });
    }
  });

  it('ErrorResponse lists every ERROR_CODES value', () => {
    const error = schemas.ErrorResponse as unknown as Obj;
    expect(error.additionalProperties).toBe(false);
    expect(error.properties.error_code?.enum).toEqual([...ERROR_CODES]);
  });
});
