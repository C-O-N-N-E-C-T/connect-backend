import { Router, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import swaggerUi, { type SwaggerUiOptions } from 'swagger-ui-express';
import { env } from '../config/env.js';
import { getOpenApiDocument } from '../openapi/document.js';

/**
 * OSP-96: interactive API documentation.
 *
 * | Path                 | Serves                                                  |
 * |----------------------|---------------------------------------------------------|
 * | GET /openapi.json    | the OpenAPI 3.0 document (built on first request)       |
 * | GET /docs            | 301 to /docs/ (Swagger UI loads its assets relatively)  |
 * | GET /docs/           | Swagger UI page; its assets are served below /docs/     |
 *
 * Access policy: NOT served in production. The gate reads `env.NODE_ENV` on every request and
 * leaves this router (`next('router')`), so production answers the app's normal
 * 404 NOT_FOUND. An administrator-only variant is not possible: a browser sends no
 * `Authorization` header for the page or its assets, and the API has no cookie session.
 * Mounted on the app root before /api/v1, so the docs never pass through the auth guard and
 * /api/v1/docs stays an ordinary guarded (401) path.
 */

export const DOCS_PATH = '/docs';
export const OPENAPI_JSON_PATH = '/openapi.json';

function docsEnabled(_req: Request, _res: Response, next: NextFunction): void {
  if (env.NODE_ENV === 'production') {
    next('router');
    return;
  }
  next();
}

/**
 * Replaces the app-wide CSP for the docs only. Swagger UI needs inline styles (never inline
 * scripts: its init code is the separate /docs/swagger-ui-init.js). `upgrade-insecure-requests`
 * is dropped because it would rewrite the asset URLs to https:// on http://localhost.
 */
const docsCsp = helmet.contentSecurityPolicy({
  useDefaults: true,
  directives: {
    'script-src': ["'self'"],
    'style-src': ["'self'", "'unsafe-inline'"],
    'img-src': ["'self'", 'data:'],
    'connect-src': ["'self'"],
    'upgrade-insecure-requests': null,
  },
});

const uiOptions: SwaggerUiOptions = {
  customSiteTitle: 'CONNECT Backend API',
  // The page fetches the document from OPENAPI_JSON_PATH instead of inlining it; no external
  // validator badge (it would call validator.swagger.io).
  swaggerOptions: { url: OPENAPI_JSON_PATH, validatorUrl: null },
};

export function createDocsRouter(): Router {
  // strict: `/docs` and `/docs/` are different routes, so the redirect cannot loop.
  const router = Router({ caseSensitive: true, strict: true });

  router.use([DOCS_PATH, OPENAPI_JSON_PATH], docsEnabled);

  router.get(OPENAPI_JSON_PATH, (_req: Request, res: Response) => {
    res.status(200).json(getOpenApiDocument());
  });

  router.get(DOCS_PATH, (_req: Request, res: Response) => {
    res.redirect(301, `${DOCS_PATH}/`);
  });

  // Assets (swagger-ui.css, swagger-ui-bundle.js, swagger-ui-init.js, ...) below /docs/;
  // unknown files fall through to the app's 404.
  router.use(DOCS_PATH, docsCsp, swaggerUi.serveFiles(undefined, uiOptions));
  router.get(`${DOCS_PATH}/`, swaggerUi.setup(undefined, uiOptions));

  return router;
}
