/**
 * worker#520: hono 5 changed how `*` matches. These are the worker's own
 * wildcard patterns (src/index.ts). The auth and org-scope middleware rely on a
 * trailing `/*` matching every deeper path, so a router change that narrowed
 * it would skip that middleware without any route failing. Checked identical
 * on hono 4.13.28 and 5.0.x.
 */
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

function buildApp(): { app: Hono; hits: string[] } {
  const app = new Hono();
  const hits: string[] = [];
  const mark = (name: string) => async (_c: unknown, next: () => Promise<void>) => {
    hits.push(name);
    await next();
  };
  app.use('/api/*', mark('api'));
  app.use('/api/v1/orgs/:org/users/:userId/*', mark('user'));
  app.use('/api/v1/admin/*', mark('admin'));
  app.use('/api/v1/admin/orgs/:org/*', mark('admin-org'));
  app.get('/api/v1/audio/*', (c) => c.text('audio'));
  app.get('/api/v1/voice-submissions/*', (c) => c.text('voice'));
  app.get('/public/ptxprint/*', (c) => c.text('ptx'));
  app.get('/api/v1/admin/orgs/:org/modes/:name', (c) => c.text('mode'));
  app.get('/api/v1/orgs/:org/users/:userId/history', (c) => c.text('history'));
  return { app, hits };
}

describe('hono wildcard routing the worker relies on (worker#520)', () => {
  it.each([
    ['/api/v1/admin/orgs/acme/modes/x', 200, ['api', 'admin', 'admin-org']],
    ['/api/v1/orgs/acme/users/u1/history', 200, ['api', 'user']],
    ['/api/v1/audio/acme/u1/clip.opus', 200, ['api']],
    ['/api/v1/voice-submissions/acme/c1/s1/a.ogg', 200, ['api']],
    ['/public/ptxprint/a/b/c.pdf', 200, []],
    ['/api/v1/admin', 404, ['api', 'admin']],
    ['/api/v1/admin/', 404, ['api', 'admin']],
  ] as const)('%s → %i, middleware %j', async (path, status, expected) => {
    const { app, hits } = buildApp();
    const res = await app.request(path);
    expect(res.status).toBe(status);
    expect(hits).toEqual(expected);
  });
});
