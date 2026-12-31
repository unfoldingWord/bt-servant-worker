/**
 * worker#520: the real app on hono 5. The auth middleware is mounted on a
 * trailing-wildcard pattern (`/api/*`), and hono 5 changed how `*` matches.
 * These deep paths must still reach it: no bearer → 401, a wrong key → 403,
 * the engine key → past auth. tests/unit/hono-wildcard-routing.test.ts pins
 * the router rule itself.
 */
import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

const ENGINE = 'test-api-key';
const DEEP_PATHS = [
  'https://worker/api/v1/admin/orgs/hono5-org/modes/some-mode/share-code',
  'https://worker/api/v1/admin/orgs/hono5-org/modes/some-mode',
  'https://worker/api/v1/orgs/hono5-org/users/hono5-user/preferences',
  'https://worker/api/v1/audio/hono5-org/hono5-user/clip.opus',
];

describe('auth middleware still covers deep /api paths on hono 5 (worker#520)', () => {
  it.each(DEEP_PATHS)('%s: no bearer → 401, wrong key → 403', async (url) => {
    expect((await SELF.fetch(url)).status).toBe(401);
    const wrong = await SELF.fetch(url, { headers: { Authorization: 'Bearer wrong' } });
    expect(wrong.status).toBe(403);
  });

  it.each(DEEP_PATHS)('%s: the engine key gets past auth', async (url) => {
    const res = await SELF.fetch(url, { headers: { Authorization: `Bearer ${ENGINE}` } });
    expect([401, 403]).not.toContain(res.status);
  });
});
