import { writeFileSync } from 'node:fs';
import { buildOpenApiDocument } from '../openapi/document.js';

/**
 * OSP-96: writes the OpenAPI document without starting the server (no env or Supabase needed),
 * e.g. for client code generation or for a contract diff in review.
 *
 *   npm run openapi:export -- openapi.json     # write to a file
 *   npm run -s openapi:export > openapi.json   # or to stdout
 */
const json = `${JSON.stringify(buildOpenApiDocument(), null, 2)}\n`;
const outFile = process.argv[2];

if (outFile) {
  writeFileSync(outFile, json);
  console.error(`[connect-backend] OpenAPI document written to ${outFile}`);
} else {
  process.stdout.write(json);
}
