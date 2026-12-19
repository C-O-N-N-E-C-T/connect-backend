import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// OSP-95: static checks of the Docker artefacts. The real build/run proof is manual
// (README > Docker, docs/osp-95-deployment.md).
const root = path.resolve(import.meta.dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
const dockerfile = read('Dockerfile');
const dockerignore = read('.dockerignore');
const compose = read('docker-compose.yml');

const runtimeStage = dockerfile.slice(dockerfile.indexOf('AS runtime'));

describe('OSP-95: backend Dockerfile', () => {
  it('runs the compiled server as the non-root node user in production mode', () => {
    expect(runtimeStage).toMatch(/^USER node$/m);
    expect(runtimeStage).toMatch(/^ENV NODE_ENV=production/m);
    expect(runtimeStage).toContain('CMD ["node", "dist/index.js"]');
  });

  it('installs only production dependencies in the runtime image', () => {
    expect(dockerfile).toMatch(/npm ci --omit=dev/);
    expect(runtimeStage).not.toMatch(/COPY \.\s/);
  });

  it('health check probes /api/v1/health as the TLS edge would (passes requireHttps)', () => {
    const healthcheck = dockerfile
      .split('\n')
      .filter((l) => /HEALTHCHECK|CMD \["node", "-e"/.test(l))
      .join('\n');
    expect(healthcheck).toContain('/api/v1/health');
    expect(healthcheck).toContain("'X-Forwarded-Proto': 'https'");
  });

  it('never copies env files into the image', () => {
    expect(dockerfile).not.toMatch(/COPY[^\n]*\.env/);
  });
});

describe('OSP-95: .dockerignore', () => {
  const lines = dockerignore
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));

  it('is an allowlist that excludes env files', () => {
    expect(lines[0]).toBe('*');
    expect(lines).toEqual(expect.arrayContaining(['**/.env', '**/.env.*']));
    expect(lines.some((l) => l.startsWith('!') && l.includes('.env'))).toBe(false);
  });
});

describe('OSP-95: docker-compose.yml', () => {
  const prodBlock = compose.slice(compose.indexOf('  backend-prod:'), compose.indexOf('  web:'));

  it('reaches the Supabase stack through the host gateway', () => {
    expect(compose).toContain('host.docker.internal:host-gateway');
    expect(compose).toContain('SUPABASE_URL: http://host.docker.internal:54321');
  });

  it('has a production-mode backend matching Render (NODE_ENV=production, TRUST_PROXY=1)', () => {
    expect(prodBlock).toContain('profiles: ["prod-check"]');
    expect(prodBlock).toContain('NODE_ENV: production');
    expect(prodBlock).toContain('TRUST_PROXY: "1"');
  });

  it('keeps secrets out of the file (keys only via the gitignored .env.docker)', () => {
    expect(compose).toContain('path: .env.docker');
    expect(compose).not.toMatch(/SERVICE_ROLE_KEY\s*:/);
    expect(compose).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/);
  });
});
