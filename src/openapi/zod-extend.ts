import { extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

/**
 * OSP-96: adds `.openapi()` to every Zod schema (a prototype patch, so schemas created before
 * this import get it too). Side effect only: import this module before calling `.openapi()` or
 * `OpenAPIRegistry.register()`. Runtime validation (`parse` / `safeParse`) is unaffected.
 */
extendZodWithOpenApi(z);
