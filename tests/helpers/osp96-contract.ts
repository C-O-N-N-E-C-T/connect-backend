/**
 * OSP-96 test helpers: the OpenAPI document as plain data, a combined app wired to every
 * in-memory fake (session store, victim store, audit store, admin store, Auth port), and
 * `expectConforms`, which checks a real response against the documented contract.
 * No network, no Supabase.
 */
import type { Response as TestResponse } from 'supertest';
import { expect } from 'vitest';
import { createApp } from '../../src/app.js';
import { buildOpenApiDocument, errorCodesFor } from '../../src/openapi/document.js';
import { API_OPERATIONS, type ApiOperation } from '../../src/openapi/operations.js';
import { errorResponseSchema } from '../../src/schemas/responses.js';
import type { AppRole } from '../../src/types/database.js';
import { createFakeWorld } from './osp60-fakes.js';
import { fakeAuditStore, fakeVictimStore, victim } from './osp65-fakes.js';
import {
  adminAuth,
  coordAuth,
  createDirectory,
  fakeAdminStore,
  fakeAuthAdmin,
  guardDepsFor,
  rescuerAuth,
} from './osp66-fakes.js';

/** Loose views of the generated document (the generator's types are too wide to index). */
export interface SpecResponse {
  description: string;
  headers?: Record<string, unknown>;
  content?: Record<string, { schema: Record<string, unknown> }>;
}
export interface SpecOperation {
  operationId: string;
  security?: unknown[];
  parameters?: Array<{ name: string; in: string; required?: boolean; schema: Record<string, unknown> }>;
  requestBody?: { required?: boolean; content: Record<string, { schema: Record<string, unknown> }> };
  responses: Record<string, SpecResponse>;
  'x-required-roles'?: AppRole[];
  'x-stub'?: boolean;
}
export interface SpecDocument {
  openapi: string;
  info: { version: string; description?: string };
  paths: Record<string, Record<string, SpecOperation>>;
  components: {
    schemas: Record<string, Record<string, unknown>>;
    securitySchemes: Record<string, Record<string, unknown>>;
  };
}

/** A fresh document, JSON round-tripped (what /openapi.json serves). */
export function specDocument(): SpecDocument {
  return JSON.parse(JSON.stringify(buildOpenApiDocument())) as SpecDocument;
}

const SPEC = specDocument();

export const FALL_THROUGH_404_MESSAGE = 'The requested endpoint does not exist.';

export function operation(operationId: string): ApiOperation {
  const op = API_OPERATIONS.find((o) => o.operationId === operationId);
  if (!op) throw new Error(`unknown operationId ${operationId}`);
  return op;
}

export function specOperation(op: ApiOperation, doc: SpecDocument = SPEC): SpecOperation {
  const specOp = doc.paths[op.path]?.[op.method];
  if (!specOp) throw new Error(`${op.operationId} missing from the document`);
  return specOp;
}

/** Auth headers per role (osp66 directory: all three users have a bound, non-revoked device). */
export const AUTH_BY_ROLE: Record<AppRole, { Authorization: string }> = {
  rescuer: rescuerAuth,
  coordinator: coordAuth,
  administrator: adminAuth,
};

/**
 * One app wired to every fake: the guard and the admin endpoints read the osp66 directory,
 * victim endpoints use the osp65 stores, /auth/session and /auth/logout write into an osp60
 * session world. Each call builds fresh state (and a fresh auth rate-limit budget).
 */
export function createContractWorld() {
  const dir = createDirectory();
  const adminStore = fakeAdminStore(dir);
  const authAdmin = fakeAuthAdmin();
  const audit = fakeAuditStore();
  const victims = fakeVictimStore([victim()], audit);
  const sessions = createFakeWorld();
  const app = createApp({
    authGuardDeps: guardDepsFor(dir),
    sessionStore: sessions.store,
    victimStore: victims,
    auditLogStore: audit,
    adminStore,
    authAdmin,
  });
  return { dir, adminStore, authAdmin, audit, victims, sessions, app };
}

/** Operation ids that produced a conforming success response (coverage bookkeeping). */
export const conformingSuccesses = new Set<string>();

/**
 * Checks a real response against the documented contract of `operationId`:
 *  - the status is documented for the operation;
 *  - 2xx: it is the documented success status and the body parses with the (strict) success
 *    schema; no schema means an empty body (204);
 *  - error: the body parses with the Unified HTTP Error Contract schema and its `error_code`
 *    is one the document lists for that status;
 *  - every header documented for that status is present, and `Cache-Control: no-store` is
 *    sent exactly when it is documented.
 */
export function expectConforms(operationId: string, res: TestResponse): void {
  const op = operation(operationId);
  const documented = specOperation(op).responses[String(res.status)];
  const where = `${operationId} -> ${res.status} ${JSON.stringify(res.body)}`;
  expect(documented, `${where}: status not documented`).toBeDefined();
  if (!documented) return;

  if (res.status < 400) {
    expect(res.status, where).toBe(op.success.status);
    if (op.success.schema) {
      const parsed = op.success.schema.safeParse(res.body);
      expect(parsed.success, `${where}: ${parsed.success ? '' : parsed.error.message}`).toBe(true);
      expect(documented.content?.['application/json'], where).toBeDefined();
    } else {
      expect(res.text ?? '', where).toBe('');
      expect(documented.content, where).toBeUndefined();
    }
    const noStore = res.headers['cache-control'] === 'no-store';
    expect(noStore, `${where}: Cache-Control no-store`).toBe(Boolean(op.success.noStore));
    conformingSuccesses.add(operationId);
  } else {
    const parsed = errorResponseSchema.safeParse(res.body);
    expect(parsed.success, `${where}: not the error contract`).toBe(true);
    expect(errorCodesFor(op).get(res.status) ?? [], where).toContain(res.body.error_code);
    const schema = documented.content?.['application/json']?.schema as
      | { properties: { error_code: { enum: string[] } } }
      | undefined;
    expect(schema?.properties.error_code.enum ?? [], where).toContain(res.body.error_code);
  }

  for (const header of Object.keys(documented.headers ?? {})) {
    expect(res.headers[header.toLowerCase()], `${where}: header ${header}`).toBeDefined();
  }
}
