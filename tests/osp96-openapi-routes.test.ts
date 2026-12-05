import type { Request, Response, Router } from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { supabaseAdmin } from '../src/config/supabase.js';
import { createAuthGuard } from '../src/middleware/auth.js';
import { API_OPERATIONS, type ApiOperation } from '../src/openapi/operations.js';
import { createProtectedApiRouter, createPublicApiRouter } from '../src/routes/api-v1.js';
import { createDocsRouter } from '../src/routes/docs.js';
import { APP_ROLES } from '../src/types/database.js';
import { createFakeWorld } from './helpers/osp60-fakes.js';
import { RECORD_ID } from './helpers/osp65-fakes.js';
import { COORD_DEVICE_ID, COORD_ID, createDirectory, guardDepsFor } from './helpers/osp66-fakes.js';
import {
  AUTH_BY_ROLE,
  FALL_THROUGH_404_MESSAGE,
  createContractWorld,
  specDocument,
  specOperation,
  type SpecDocument,
} from './helpers/osp96-contract.js';

// OSP-96: the document and the routes the app really registers cannot drift apart.

const realFromSpy = vi.spyOn(supabaseAdmin, 'from').mockImplementation(() => {
  throw new Error('Real Supabase access is forbidden in tests');
});
const realRpcSpy = vi.spyOn(supabaseAdmin, 'rpc').mockImplementation(() => {
  throw new Error('Real Supabase RPC is forbidden in tests');
});

afterAll(() => {
  expect(realFromSpy).not.toHaveBeenCalled();
  expect(realRpcSpy).not.toHaveBeenCalled();
  realFromSpy.mockRestore();
  realRpcSpy.mockRestore();
});

const doc = specDocument();

// --- Route enumeration (Express 5: route layers expose route.path and route.methods) ---------

interface Layer {
  route?: { path: string; methods: Record<string, boolean> };
  handle?: { stack?: Layer[] };
}
type RouterLike = { stack: Layer[] };

const stackOf = (router: unknown): Layer[] => (router as RouterLike).stack;

/** `METHOD /path` of the route layers directly on `stack` (not nested routers). */
function routeLayers(stack: Layer[], prefix = ''): string[] {
  return stack.flatMap((layer) =>
    layer.route
      ? Object.keys(layer.route.methods)
          .filter((method) => method !== '_all')
          .map((method) => `${method.toUpperCase()} ${prefix}${layer.route!.path}`)
      : [],
  );
}

/** Route layers of `stack` and of every router nested in it (raw paths, mount prefixes unknown). */
function nestedRouteLayers(stack: Layer[]): string[] {
  return stack.flatMap((layer) =>
    layer.route ? routeLayers([layer]) : layer.handle?.stack ? nestedRouteLayers(layer.handle.stack) : [],
  );
}

const toOpenApiPath = (endpoint: string) => endpoint.replace(/:(\w+)/g, '{$1}');

function routers() {
  const auth = createAuthGuard(guardDepsFor(createDirectory()));
  const sessionStore = createFakeWorld().store;
  return {
    app: createApp({ authGuardDeps: guardDepsFor(createDirectory()), sessionStore }),
    publicRouter: createPublicApiRouter(auth, sessionStore),
    // Only the route table is read; no request reaches the default stores.
    protectedRouter: createProtectedApiRouter({ sessionStore }),
    docsRouter: createDocsRouter(),
  };
}

/** API endpoints the app registers, in OpenAPI form (`GET /api/v1/victims/{id}`). */
function registeredEndpoints(r = routers()): string[] {
  return [
    ...routeLayers(stackOf(r.app.router)),
    ...routeLayers(stackOf(r.publicRouter)),
    ...routeLayers(stackOf(r.protectedRouter), '/api/v1'),
  ].map(toOpenApiPath);
}

function documentedEndpoints(d: SpecDocument): string[] {
  return Object.entries(d.paths).flatMap(([path, methods]) =>
    Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`),
  );
}

/** What the drift check reports; both lists empty means routes and document agree. */
function diffEndpoints(registered: string[], documented: string[]) {
  return {
    undocumented: registered.filter((e) => !documented.includes(e)).sort(),
    unrouted: documented.filter((e) => !registered.includes(e)).sort(),
  };
}

describe('OSP-96 routes vs document: drift check', () => {
  it('the registered API routes equal the documented operations (17, no duplicates)', () => {
    const registered = registeredEndpoints();
    expect(new Set(registered).size).toBe(registered.length);
    expect(registered).toHaveLength(17);
    expect(diffEndpoints(registered, documentedEndpoints(doc))).toEqual({ undocumented: [], unrouted: [] });
  });

  it('the app mounts no routes besides /health, the docs router and the two API routers', () => {
    const r = routers();
    const expected = [
      ...routeLayers(stackOf(r.app.router)),
      ...routeLayers(stackOf(r.docsRouter)),
      ...routeLayers(stackOf(r.publicRouter)),
      ...routeLayers(stackOf(r.protectedRouter)),
    ].sort();
    expect(nestedRouteLayers(stackOf(r.app.router)).sort()).toEqual(expected);
    expect(routeLayers(stackOf(r.app.router))).toEqual(['GET /health']);
  });

  it('sanity: an undocumented route and an unrouted operation are both reported', () => {
    const mutated = specDocument();
    delete mutated.paths['/api/v1/auth/me'];
    mutated.paths['/api/v1/ghost'] = { get: { operationId: 'ghost', responses: {} } };
    const registered = [...registeredEndpoints(), 'DELETE /api/v1/victims/{id}'];

    expect(diffEndpoints(registered, documentedEndpoints(mutated))).toEqual({
      undocumented: ['DELETE /api/v1/victims/{id}', 'GET /api/v1/auth/me'],
      unrouted: ['GET /api/v1/ghost'],
    });
  });

  it('sanity: a route added through the protected router seam shows up in the app enumeration', () => {
    const extra = createApp({
      authGuardDeps: guardDepsFor(createDirectory()),
      registerProtectedRoutes: (router: Router) => {
        router.get('/undocumented', (_req: Request, res: Response) => {
          res.status(200).end();
        });
      },
    });
    expect(nestedRouteLayers(stackOf(extra.router))).toContain('GET /undocumented');
  });
});

// --- Runtime checks against the full app ----------------------------------------------------

/** Concrete URL of an operation; ids point at existing fake records. */
function urlOf(op: ApiOperation): string {
  const id = op.path.startsWith('/api/v1/victims') ? RECORD_ID : COORD_ID;
  return op.path.replace('{id}', id).replace('{deviceId}', COORD_DEVICE_ID);
}

function call(app: ReturnType<typeof createApp>, op: ApiOperation, headers: Record<string, string> = {}) {
  const req = request(app)[op.method](urlOf(op)).set(headers);
  return op.method === 'get' ? req : req.send({});
}

describe('OSP-96 routes vs document: every documented operation is routed', () => {
  it.each(API_OPERATIONS.map((op) => [op.operationId, op] as const))(
    '%s reaches a handler and answers a documented status',
    async (_id, op) => {
      const role = op.roles?.[0] ?? 'rescuer';
      const headers = op.auth === 'none' ? {} : AUTH_BY_ROLE[role];
      const res = await call(createContractWorld().app, op, headers);

      expect(res.body?.message).not.toBe(FALL_THROUGH_404_MESSAGE);
      expect(res.status).not.toBe(401);
      expect(res.body?.error_code).not.toBe('ROLE_FORBIDDEN');
      expect(Object.keys(specOperation(op, doc).responses)).toContain(String(res.status));
    },
  );

  it('sanity: an undocumented /api/v1 path with a valid token answers the 404 fall-through', async () => {
    const res = await request(createContractWorld().app)
      .get('/api/v1/not-documented')
      .set(AUTH_BY_ROLE.administrator);
    expect(res.status).toBe(404);
    expect(res.body.message).toBe(FALL_THROUGH_404_MESSAGE);
  });
});

describe('OSP-96 routes vs document: x-required-roles is enforced', () => {
  // Driven by the published document, not by API_OPERATIONS: what clients read is what runs.
  const cases = API_OPERATIONS.flatMap((op) => {
    const roles = specOperation(op, doc)['x-required-roles'];
    return roles ? APP_ROLES.filter((role) => !roles.includes(role)).map((role) => [op.operationId, role, op] as const) : [];
  });

  it('covers every role operation', () => {
    expect(new Set(cases.map(([id]) => id)).size).toBe(API_OPERATIONS.filter((op) => op.roles).length);
  });

  it.each(cases)('%s as %s -> 403 ROLE_FORBIDDEN', async (_id, role, op) => {
    const res = await call(createContractWorld().app, op, AUTH_BY_ROLE[role]);
    expect(res.status).toBe(403);
    expect(res.body.error_code).toBe('ROLE_FORBIDDEN');
  });
});

describe('OSP-96 routes vs document: bearerAuth is enforced', () => {
  it.each(API_OPERATIONS.filter((op) => op.auth !== 'none').map((op) => [op.operationId, op] as const))(
    '%s without a token -> 401 UNAUTHENTICATED with WWW-Authenticate: Bearer',
    async (_id, op) => {
      const res = await call(createContractWorld().app, op);
      expect(res.status).toBe(401);
      expect(res.body.error_code).toBe('UNAUTHENTICATED');
      expect(res.headers['www-authenticate']).toBe('Bearer');
    },
  );
});
