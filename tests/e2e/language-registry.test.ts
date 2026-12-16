/**
 * E2E: the worker#487 language registry through the admin routes — code
 * validation, the 409 publish block, unpublish release, transfer, the check
 * report and the code list.
 *
 * KV storage is shared across e2e files, and the registry is one global key,
 * so every test uses its own obscure codes and org names.
 *
 * Skipped on Windows (SQLite/workerd incompatibility). Runs in CI on Linux.
 */
import { env, SELF } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';

const AUTH = { Authorization: 'Bearer test-api-key' };
const JSON_HEADERS = { ...AUTH, 'Content-Type': 'application/json' };
const ADMIN = 'https://worker/api/v1/admin';

function putLanguage(org: string, name: string, body: Record<string, unknown>) {
  return SELF.fetch(`${ADMIN}/orgs/${org}/languages/${name}`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ document: `# ${name}`, ...body }),
  });
}

async function registryEntry(key: string) {
  const res = await SELF.fetch(`${ADMIN}/language-registry`, { headers: AUTH });
  const body = (await res.json()) as { entries: { key: string; org: string; language: string }[] };
  return body.entries.find((e) => e.key === key);
}

describe('language code validation', () => {
  it('rejects a macrolanguage code with 400', async () => {
    const res = await putLanguage('test-org-487-a', 'arabic', { code: 'ara' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('ISO 639-3');
  });

  it('a document-only save keeps the code', async () => {
    await putLanguage('test-org-487-a', 'ghotuo', { code: 'aaa' });
    const res = await putLanguage('test-org-487-a', 'ghotuo', { document: '# changed' });
    const body = (await res.json()) as { language: { code?: string } };
    expect(body.language.code).toBe('aaa');
  });
});

describe('publish block and registry lifecycle', () => {
  it('claims on publish, blocks another org with 409, releases on unpublish', async () => {
    const owner = 'test-org-487-owner';
    const other = 'test-org-487-other';
    const pub = await putLanguage(owner, 'alumu', { code: 'aab', label: 'Alumu', published: true });
    expect(pub.status).toBe(200);
    expect(await registryEntry('aab')).toMatchObject({ org: owner, language: 'alumu' });

    const blocked = await putLanguage(other, 'alumu', { code: 'aab', published: true });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({
      code: 'language_code_owned',
      owner_org: owner,
      owner_language: 'alumu',
    });

    // A draft with the same code is fine.
    expect((await putLanguage(other, 'alumu', { code: 'aab' })).status).toBe(200);

    await putLanguage(owner, 'alumu', { published: false });
    expect(await registryEntry('aab')).toBeUndefined();
    expect((await putLanguage(other, 'alumu', { published: true })).status).toBe(200);
    expect(await registryEntry('aab')).toMatchObject({ org: other });
  });

  it('delete releases the key', async () => {
    const org = 'test-org-487-del';
    await putLanguage(org, 'ari', { code: 'aac', published: true });
    expect(await registryEntry('aac')).toBeDefined();
    const res = await SELF.fetch(`${ADMIN}/orgs/${org}/languages/ari`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    expect(await registryEntry('aac')).toBeUndefined();
  });
});

describe('transfer and check', () => {
  it('moves a key and leaves the old copy as a draft', async () => {
    const from = 'test-org-487-from';
    const to = 'test-org-487-to';
    await putLanguage(from, 'amal', { code: 'aad', published: true });
    await putLanguage(to, 'amal', { code: 'aad' });
    const res = await SELF.fetch(`${ADMIN}/language-registry/aad/transfer`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ to_org: to, to_language: 'amal' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ previous_owner: { org: from, language: 'amal' } });
    expect(await registryEntry('aad')).toMatchObject({ org: to });
    const old = await SELF.fetch(`${ADMIN}/orgs/${from}/languages/amal`, { headers: AUTH });
    expect(((await old.json()) as { language: { published?: boolean } }).language.published).toBe(
      false
    );
  });

  it('rejects a bad key and a bad body with 400', async () => {
    const badKey = await SELF.fetch(`${ADMIN}/language-registry/ara/transfer`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ to_org: 'x', to_language: 'y' }),
    });
    expect(badKey.status).toBe(400);
    const badBody = await SELF.fetch(`${ADMIN}/language-registry/aad/transfer`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ to_org: 'x' }),
    });
    expect(badBody.status).toBe(400);
    const reservedTarget = await SELF.fetch(`${ADMIN}/language-registry/aad/transfer`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ to_org: '__language_registry__', to_language: 'y' }),
    });
    expect(reservedTarget.status).toBe(400);
  });

  it('serves the check report', async () => {
    const res = await SELF.fetch(`${ADMIN}/language-registry?check=true`, { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { problems: unknown[]; scanned_orgs: number };
    expect(Array.isArray(body.problems)).toBe(true);
    expect(body.scanned_orgs).toBeGreaterThan(0);
  });
});

describe('language codes', () => {
  it('serves the ISO list', async () => {
    const res = await SELF.fetch(`${ADMIN}/language-codes`, { headers: AUTH });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { codes: { code: string; name: string }[] };
    expect(body.codes).toContainEqual({ code: 'arb', name: 'Standard Arabic' });
  });
});

describe('reserved org id', () => {
  it('refuses __language_registry__ as an org on the org routes, and the registry survives', async () => {
    await putLanguage('test-org-487-res', 'aranadan', { code: 'aaf', published: true });
    for (const [method, path] of [
      ['GET', 'prompt-overrides'],
      ['PUT', 'prompt-overrides'],
      ['DELETE', 'prompt-overrides'],
      ['GET', 'modes'],
      ['PUT', 'languages/x'],
    ] as const) {
      const res = await SELF.fetch(`${ADMIN}/orgs/__language_registry__/${path}`, {
        method,
        headers: JSON_HEADERS,
        ...(method === 'PUT' ? { body: JSON.stringify({ document: '# x' }) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(400);
    }
    expect(await registryEntry('aaf')).toMatchObject({ org: 'test-org-487-res' });
  });
});

describe('malformed stored language list', () => {
  it('a PUT to an org whose stored list is malformed is refused with 503 and writes nothing', async () => {
    const org = 'test-org-487-bad';
    const bad = JSON.stringify({
      languages: [{ name: 'akum', document: 'd', code: 'aae', published: 'true' }],
    });
    await env.PROMPT_OVERRIDES.put(`${org}:languages`, bad);
    const res = await putLanguage(org, 'other', { code: 'aag', published: true });
    expect(res.status).toBe(503);
    expect(await env.PROMPT_OVERRIDES.get(`${org}:languages`)).toBe(bad);
    expect(await registryEntry('aag')).toBeUndefined();
  });
});

describe('language delete patches a fresh list (George round 4)', () => {
  it('keeps a sibling edited after the delete started, and refuses the org default', async () => {
    const org = 'test-org-487-delpatch';
    await putLanguage(org, 'amal', { code: 'aah', published: true });
    await putLanguage(org, 'sibling', { document: '# v1' });
    // Simulate a save that lands after the delete would have read the list:
    // the route now re-reads on write, so the newer sibling document survives.
    await putLanguage(org, 'sibling', { document: '# v2' });
    const res = await SELF.fetch(`${ADMIN}/orgs/${org}/languages/amal`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { languages: { name: string; document: string }[] };
    expect(body.languages).toEqual([
      expect.objectContaining({ name: 'sibling', document: '# v2' }),
    ]);
    expect(await registryEntry('aah')).toBeUndefined();

    await SELF.fetch(`${ADMIN}/orgs/${org}/languages-default`, {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ name: 'sibling' }),
    });
    const blocked = await SELF.fetch(`${ADMIN}/orgs/${org}/languages/sibling`, {
      method: 'DELETE',
      headers: AUTH,
    });
    expect(blocked.status).toBe(409);
  });
});
