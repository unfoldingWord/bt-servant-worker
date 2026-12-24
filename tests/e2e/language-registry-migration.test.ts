/**
 * E2E: the #487 move to one KV value per code, through the real worker
 * (routes, auth, middleware): the staging-only migration route and the write
 * guard while the legacy single-value registry exists.
 *
 * e2e KV storage is shared across files (isolatedStorage: false), and a
 * legacy registry value would block every other file's coded saves. So these
 * tests give the worker its own in-memory PROMPT_OVERRIDES through an
 * overridden env, as admin-key.test.ts does for keys.
 *
 * Skipped on Windows (SQLite/workerd incompatibility). Runs in CI on Linux.
 */
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import worker from '../../src/index';
import type { Env } from '../../src/config/types';

const AUTH = { Authorization: 'Bearer test-api-key' };
const JSON_HEADERS = { ...AUTH, 'Content-Type': 'application/json' };
const ADMIN = 'https://worker/api/v1/admin';
const LEGACY = '__language_registry__';

/** A Map-backed KV with the calls the registry uses: get (text/json), put (metadata), delete, list. */
class MemoryKV {
  readonly values = new Map<string, string>();
  readonly metadata = new Map<string, unknown>();
  async get(key: string, type?: string | { type?: string }): Promise<unknown> {
    const value = this.values.get(key);
    if (value === undefined) return null;
    const json = type === 'json' || (typeof type === 'object' && type?.type === 'json');
    return json ? JSON.parse(value) : value;
  }
  async put(key: string, value: string, options?: { metadata?: unknown }): Promise<void> {
    this.values.set(key, value);
    if (options?.metadata !== undefined) this.metadata.set(key, options.metadata);
    else this.metadata.delete(key);
  }
  async delete(key: string): Promise<void> {
    this.values.delete(key);
    this.metadata.delete(key);
  }
  async list(options: { prefix?: string } = {}) {
    const names = [...this.values.keys()].filter((n) => n.startsWith(options.prefix ?? '')).sort();
    return {
      keys: names.map((name) =>
        this.metadata.has(name) ? { name, metadata: this.metadata.get(name) } : { name }
      ),
      list_complete: true,
      cacheStatus: null,
    };
  }
}

let kv: MemoryKV;

beforeEach(() => {
  kv = new MemoryKV();
});

async function call(
  path: string,
  init: RequestInit = {},
  overrides: Partial<Env> = {}
): Promise<Response> {
  const ctx = createExecutionContext();
  const handler = worker as unknown as {
    fetch: (req: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;
  };
  const scoped = { ...env, PROMPT_OVERRIDES: kv as unknown as KVNamespace, ...overrides };
  const res = await handler.fetch(new Request(`${ADMIN}${path}`, init), scoped, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const publish = (org: string, name: string, code: string) =>
  call(`/orgs/${org}/languages/${name}`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ document: `# ${name}`, code, published: true }),
  });

function seedLegacy(): void {
  const updatedAt = new Date().toISOString();
  kv.values.set(
    LEGACY,
    JSON.stringify({
      version: 1,
      entries: { arb: { org: 'jordan', language: 'arabic', code: 'arb', updatedAt } },
      pending: { apc: [{ org: 'old', language: 'levantine' }] },
    })
  );
  kv.values.set(
    'jordan:languages',
    JSON.stringify({ languages: [{ name: 'arabic', document: '#', code: 'arb', published: true }] })
  );
}

describe('registry migration route', () => {
  it('refuses to run outside staging and test, and touches nothing', async () => {
    seedLegacy();
    for (const ENVIRONMENT of ['production', 'development']) {
      const res = await call(
        '/language-registry/migrate',
        { method: 'POST', headers: AUTH },
        { ENVIRONMENT }
      );
      expect(res.status, ENVIRONMENT).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'migration_not_allowed' });
    }
    expect(kv.values.has(LEGACY)).toBe(true);
    expect(kv.values.has(`${LEGACY}:arb`)).toBe(false);
  });

  it('runs on staging: splits the legacy value, then says nothing is left', async () => {
    seedLegacy();
    const staging = { ENVIRONMENT: 'staging' };
    const res = await call(
      '/language-registry/migrate',
      { method: 'POST', headers: AUTH },
      staging
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ legacy_found: true, keys: 2, conflicts: [] });
    expect(kv.values.has(LEGACY)).toBe(false);
    expect(kv.metadata.get(`${LEGACY}:arb`)).toMatchObject({ org: 'jordan', language: 'arabic' });

    const again = await call(
      '/language-registry/migrate',
      { method: 'POST', headers: AUTH },
      staging
    );
    expect(await again.json()).toMatchObject({
      legacy_found: false,
      message: 'Nothing to migrate',
    });
  });

  it('needs the admin key like every admin route', async () => {
    const res = await call('/language-registry/migrate', {
      method: 'POST',
      headers: { Authorization: 'Bearer not-a-key' },
    });
    expect(res.status).toBe(403);
  });
});

describe('registry writes while the legacy value exists', () => {
  it('refuse coded publishes, deletes and transfers with 503 language_registry_not_migrated', async () => {
    seedLegacy();
    const blocked = await publish('other', 'msa', 'arb');
    expect(blocked.status).toBe(503);
    expect(await blocked.json()).toMatchObject({ code: 'language_registry_not_migrated' });
    expect(kv.values.has('other:languages')).toBe(false);

    const del = await call('/orgs/jordan/languages/arabic', { method: 'DELETE', headers: AUTH });
    expect(del.status).toBe(503);
    expect(await del.json()).toMatchObject({ code: 'language_registry_not_migrated' });

    const transfer = await call('/language-registry/arb/transfer', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ to_org: 'jordan', to_language: 'arabic' }),
    });
    expect(transfer.status).toBe(503);
    expect(await transfer.json()).toMatchObject({ code: 'language_registry_not_migrated' });

    const report = await call('/language-registry?check=true', { headers: AUTH });
    expect(await report.json()).toMatchObject({ legacy_registry_present: true });
  });

  it('work again after the migration, against the per-code keys', async () => {
    seedLegacy();
    await call(
      '/language-registry/migrate',
      { method: 'POST', headers: AUTH },
      { ENVIRONMENT: 'staging' }
    );
    const blocked = await publish('other', 'msa', 'arb');
    expect(blocked.status).toBe(409); // jordan owns arb, now from its own key
    expect(await blocked.json()).toMatchObject({
      code: 'language_code_owned',
      owner_org: 'jordan',
    });
    expect((await publish('other', 'ghotuo', 'aaa')).status).toBe(200);

    const list = await call('/language-registry?check=true', { headers: AUTH });
    const body = (await list.json()) as {
      entries: { key: string; org: string }[];
      legacy_registry_present: boolean;
    };
    expect(body.entries.map((e) => e.key)).toEqual(['aaa', 'arb']);
    expect(body.legacy_registry_present).toBe(false);
  });
});

/**
 * codeWrite clears a key's listed owner by writing the record again without
 * metadata (a released code with cleanup still pending). That relies on a put
 * without metadata replacing the old metadata rather than keeping it, which
 * the unit fakes only assume. This checks it against the workerd KV the e2e
 * suite runs on. The key is unique to this test and removed afterwards.
 */
describe('KV metadata on a rewrite (the runtime the registry listing relies on)', () => {
  it('drops metadata when a key is written again without it', async () => {
    const kv = env.PROMPT_OVERRIDES;
    const key = `__language_registry__:e2e-metadata-${crypto.randomUUID()}`;
    try {
      await kv.put(key, '{"version":2}', { metadata: { org: 'jordan', language: 'arabic' } });
      expect((await kv.getWithMetadata(key)).metadata).toEqual({
        org: 'jordan',
        language: 'arabic',
      });
      await kv.put(key, '{"version":2,"pending":[]}');
      const { metadata } = await kv.getWithMetadata(key);
      expect(metadata).toBeNull();
      const { keys } = await kv.list({ prefix: key });
      expect(keys).toHaveLength(1);
      expect(keys[0]?.metadata).toBeUndefined();
    } finally {
      await kv.delete(key);
    }
  });
});
