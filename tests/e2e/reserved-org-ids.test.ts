/**
 * Org ids starting with `__` are reserved for worker-internal keys (see
 * src/utils/reserved-org.ts). The admin org routes, the language-code
 * transfer target and the "does this org exist" check all refuse them.
 *
 * Skipped on Windows (SQLite/workerd incompatibility). Runs in CI on Linux.
 */
import { env, SELF } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import { orgHasConfig } from '../../src/services/partner-keys/org-exists';

const AUTH = { Authorization: 'Bearer test-api-key' };
const JSON_HEADERS = { ...AUTH, 'Content-Type': 'application/json' };
const ADMIN = 'https://worker/api/v1/admin';
const RESERVED = ['__global__', '__language_registry__', '__language_registry__:aaa', '__other__'];
const orgUrl = (org: string, path: string) => `${ADMIN}/orgs/${encodeURIComponent(org)}/${path}`;

afterEach(async () => {
  for (const org of RESERVED) {
    await env.PROMPT_OVERRIDES.delete(org);
    await env.PROMPT_OVERRIDES.delete(`${org}:languages`);
  }
});

describe('admin org routes refuse reserved org ids', () => {
  it.each(RESERVED)('PUT prompt-overrides for %s is refused and writes nothing', async (org) => {
    const res = await SELF.fetch(orgUrl(org, 'prompt-overrides'), {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ identity: 'x' }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Org ids starting with "__" are reserved' });
    expect(await env.PROMPT_OVERRIDES.get(org)).toBeNull();
  });

  it.each(RESERVED)('GET and DELETE prompt-overrides for %s are refused', async (org) => {
    await env.PROMPT_OVERRIDES.put(org, '{"kept":true}');
    const get = await SELF.fetch(orgUrl(org, 'prompt-overrides'), { headers: AUTH });
    const del = await SELF.fetch(orgUrl(org, 'prompt-overrides'), {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(get.status).toBe(400);
    expect(del.status).toBe(400);
    expect(await env.PROMPT_OVERRIDES.get(org)).toBe('{"kept":true}');
  });

  it('PUT of a language under a reserved org id is refused', async () => {
    const org = '__other__';
    const res = await SELF.fetch(orgUrl(org, 'languages/ghotuo'), {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ document: '# x' }),
    });
    expect(res.status).toBe(400);
    expect(await env.PROMPT_OVERRIDES.get(`${org}:languages`)).toBeNull();
  });

  it('an ordinary org id is unaffected', async () => {
    const res = await SELF.fetch(orgUrl('test-org-reserved-ok', 'prompt-overrides'), {
      headers: AUTH,
    });
    expect(res.status).toBe(200);
  });
});

describe('language-code transfer refuses a reserved target org', () => {
  it.each(['__other__', '__language_registry__:aaa'])('to_org %s is a 400', async (toOrg) => {
    const res = await SELF.fetch(`${ADMIN}/language-registry/aaa/transfer`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ to_org: toOrg, to_language: 'ghotuo' }),
    });
    expect(res.status).toBe(400);
  });
});

describe('orgHasConfig never treats a reserved id as an org', () => {
  it('is false for a reserved id even when keys under its prefix exist', async () => {
    await env.PROMPT_OVERRIDES.put('__other__:aaa', '{}');
    await env.PROMPT_OVERRIDES.put('__other__', '{}');
    try {
      expect(await orgHasConfig(env, '__other__')).toBe(false);
    } finally {
      await env.PROMPT_OVERRIDES.delete('__other__:aaa');
    }
  });

  it('still finds an ordinary org by its sub-keys', async () => {
    await env.PROMPT_OVERRIDES.put('test-org-reserved-cfg:languages', '{"languages":[]}');
    try {
      expect(await orgHasConfig(env, 'test-org-reserved-cfg')).toBe(true);
    } finally {
      await env.PROMPT_OVERRIDES.delete('test-org-reserved-cfg:languages');
    }
  });
});
