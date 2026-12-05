import request from 'supertest';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { supabaseAdmin } from '../src/config/supabase.js';
import { buildOpenApiDocument } from '../src/openapi/document.js';
import { FALL_THROUGH_404_MESSAGE } from './helpers/osp96-contract.js';

// OSP-96: /docs (Swagger UI) and /openapi.json. Served outside production only, without a
// token, with a docs-specific CSP; production answers the normal 404 contract.

const realFromSpy = vi.spyOn(supabaseAdmin, 'from').mockImplementation(() => {
  throw new Error('Real Supabase access is forbidden in tests');
});
const realRpcSpy = vi.spyOn(supabaseAdmin, 'rpc').mockImplementation(() => {
  throw new Error('Real Supabase RPC is forbidden in tests');
});

const originalNodeEnv = env.NODE_ENV;
const originalTrustProxy = env.TRUST_PROXY;

afterEach(() => {
  env.NODE_ENV = originalNodeEnv;
  env.TRUST_PROXY = originalTrustProxy;
});

afterAll(() => {
  expect(realFromSpy).not.toHaveBeenCalled();
  expect(realRpcSpy).not.toHaveBeenCalled();
  realFromSpy.mockRestore();
  realRpcSpy.mockRestore();
});

/** `trust proxy` is read when the app is created, so env must be set before this call. */
function productionApp() {
  env.NODE_ENV = 'production';
  env.TRUST_PROXY = 1;
  return createApp();
}

describe('OSP-96 docs outside production', () => {
  it('GET /docs redirects (301) to /docs/', async () => {
    const res = await request(createApp()).get('/docs');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('/docs/');
  });

  it('GET /docs/ serves the Swagger UI page without a token', async () => {
    const res = await request(createApp()).get('/docs/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toContain('swagger-ui');
    expect(res.text).toContain('<title>CONNECT Backend API</title>');
  });

  it('serves the UI assets below /docs/; the init script loads /openapi.json', async () => {
    const app = createApp();
    const init = await request(app).get('/docs/swagger-ui-init.js');
    expect(init.status).toBe(200);
    expect(init.text).toContain('/openapi.json');

    const css = await request(app).get('/docs/swagger-ui.css');
    expect(css.status).toBe(200);
    expect(css.headers['content-type']).toMatch(/text\/css/);
  });

  it('GET /openapi.json returns the generated document without a token', async () => {
    const res = await request(createApp()).get('/openapi.json');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toEqual(JSON.parse(JSON.stringify(buildOpenApiDocument())));
  });

  it('HEAD /openapi.json answers 200', async () => {
    const res = await request(createApp()).head('/openapi.json');
    expect(res.status).toBe(200);
  });

  it('the docs get their own CSP: scripts from self only, no upgrade-insecure-requests', async () => {
    const res = await request(createApp()).get('/docs/');
    const csp = res.headers['content-security-policy'] ?? '';
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain('upgrade-insecure-requests');
    expect(csp).not.toContain('unsafe-eval');
    // Inline scripts stay blocked; only inline styles are allowed (Swagger UI needs them).
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
  });

  it('API routes keep the default (app-wide) CSP', async () => {
    const res = await request(createApp()).get('/api/v1/health');
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toContain('upgrade-insecure-requests');
  });

  it('an unknown file under /docs/ falls through to the 404 contract', async () => {
    const res = await request(createApp()).get('/docs/does-not-exist.js');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error_code: 'NOT_FOUND', message: FALL_THROUGH_404_MESSAGE });
  });

  it.each(['/api/v1/docs', '/api/v1/openapi.json'])(
    '%s is an ordinary guarded API path (401 without a token)',
    async (path) => {
      const res = await request(createApp()).get(path);
      expect(res.status).toBe(401);
      expect(res.body.error_code).toBe('UNAUTHENTICATED');
    },
  );
});

describe('OSP-96 docs in production', () => {
  it.each(['/docs', '/docs/', '/docs/swagger-ui-init.js', '/docs/swagger-ui.css', '/openapi.json'])(
    'GET %s over HTTPS -> 404 NOT_FOUND contract',
    async (path) => {
      const res = await request(productionApp()).get(path).set('X-Forwarded-Proto', 'https');
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error_code: 'NOT_FOUND', message: FALL_THROUGH_404_MESSAGE });
    },
  );

  it('the API still works over HTTPS in production (the docs gate only skips the docs)', async () => {
    const res = await request(productionApp()).get('/api/v1/health').set('X-Forwarded-Proto', 'https');
    expect(res.status).toBe(200);
  });

  it('GET /docs/ over plain HTTP -> 426 HTTPS_REQUIRED', async () => {
    const res = await request(productionApp()).get('/docs/');
    expect(res.status).toBe(426);
    expect(res.body.error_code).toBe('HTTPS_REQUIRED');
  });

  it('the gate reads NODE_ENV per request: the same app serves docs again outside production', async () => {
    const app = productionApp();
    expect((await request(app).get('/openapi.json').set('X-Forwarded-Proto', 'https')).status).toBe(404);
    env.NODE_ENV = 'development';
    expect((await request(app).get('/openapi.json')).status).toBe(200);
  });
});
