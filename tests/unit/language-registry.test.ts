/**
 * worker#487: global language registry writes, the publish block, transfer and
 * the check report, against an in-memory KV that can fail on demand.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { Language, OrgLanguages } from '../../src/types/languages.js';
import {
  persistLanguageSave,
  releaseDeletedLanguage,
} from '../../src/services/language-registry/claims.js';
import {
  LANGUAGE_REGISTRY_KV_KEY,
  RegistryUnavailableError,
} from '../../src/services/language-registry/store.js';
import {
  checkRegistry,
  isRegistryKey,
  transferRegistryKey,
} from '../../src/services/language-registry/transfer-check.js';
import { createMockLogger } from '../helpers/mock-logger.js';

/** In-memory KV with list() and per-key get/put failure injection. */
class TestKV {
  readonly store = new Map<string, string>();
  failGet = new Set<string>();
  failPut = new Set<string>();

  async get(key: string): Promise<unknown> {
    if (this.failGet.has(key)) throw new Error(`get ${key} failed`);
    const v = this.store.get(key);
    return v === undefined ? null : JSON.parse(v);
  }
  async put(key: string, value: string): Promise<void> {
    if (this.failPut.has(key)) throw new Error(`put ${key} failed`);
    this.store.set(key, value);
  }
  async list(): Promise<{ keys: { name: string }[]; list_complete: true }> {
    return { keys: [...this.store.keys()].map((name) => ({ name })), list_complete: true };
  }
  asKV(): KVNamespace {
    return this as unknown as KVNamespace;
  }
  registry(): Record<string, { org: string; language: string; label?: string }> {
    const raw = this.store.get(LANGUAGE_REGISTRY_KV_KEY);
    return raw ? JSON.parse(raw).entries : {};
  }
  languages(org: string): OrgLanguages {
    return JSON.parse(this.store.get(`${org}:languages`) ?? '{"languages":[]}');
  }
  seed(org: string, ...languages: Language[]): void {
    this.store.set(`${org}:languages`, JSON.stringify({ languages }));
  }
}

const arabic = (extra: Partial<Language> = {}): Language => ({
  name: 'arabic',
  document: 'd',
  code: 'arb',
  published: true,
  ...extra,
});

let kv: TestKV;
let logger: ReturnType<typeof createMockLogger>;

beforeEach(() => {
  kv = new TestKV();
  logger = createMockLogger();
});

/** Apply a save of `after` to `org`, the way the PUT route does. */
async function save(org: string, after: Language) {
  const orgLanguages = kv.languages(org);
  const idx = orgLanguages.languages.findIndex((l) => l.name === after.name);
  const before = idx >= 0 ? orgLanguages.languages[idx] : undefined;
  if (idx >= 0) orgLanguages.languages.splice(idx, 1, after);
  else orgLanguages.languages.push(after);
  return persistLanguageSave({ kv: kv.asKV(), org, orgLanguages, before, after, logger });
}

describe('persistLanguageSave: registry writes', () => {
  it('publishing a coded language claims its key', async () => {
    expect(await save('jordan', arabic())).toEqual({ ok: true });
    expect(kv.registry().arb).toMatchObject({ org: 'jordan', language: 'arabic', code: 'arb' });
    expect(kv.languages('jordan').languages[0]?.code).toBe('arb');
  });

  it('a draft or a language without a code never touches the registry', async () => {
    kv.failGet.add(LANGUAGE_REGISTRY_KV_KEY); // would throw if read
    expect(await save('jordan', arabic({ published: false }))).toEqual({ ok: true });
    expect(await save('jordan', { name: 'plain', document: 'd', published: true })).toEqual({
      ok: true,
    });
    expect(kv.store.has(LANGUAGE_REGISTRY_KV_KEY)).toBe(false);
  });

  it('re-saving keeps the claim, and a label edit updates the copy', async () => {
    await save('jordan', arabic());
    await save('jordan', arabic({ document: 'new' }));
    expect(kv.registry().arb?.org).toBe('jordan');
    await save('jordan', arabic({ label: 'Standard Arabic' }));
    expect(kv.registry().arb?.label).toBe('Standard Arabic');
  });

  it('unpublishing releases the key', async () => {
    await save('jordan', arabic());
    await save('jordan', arabic({ published: false }));
    expect(kv.registry().arb).toBeUndefined();
  });

  it('changing the code swaps keys', async () => {
    await save('jordan', arabic());
    await save('jordan', arabic({ code: 'apc' }));
    expect(kv.registry().arb).toBeUndefined();
    expect(kv.registry().apc?.language).toBe('arabic');
  });

  it('a variant is its own key', async () => {
    await save('a', { name: 'indo', document: 'd', code: 'ind', published: true });
    await save('b', {
      name: 'indo-dcv',
      document: 'd',
      code: 'ind',
      variant: 'dcv',
      published: true,
    });
    expect(Object.keys(kv.registry()).sort()).toEqual(['ind', 'ind-dcv']);
  });
});

describe('persistLanguageSave: the publish block (409)', () => {
  it('refuses another org publishing a held key, and writes nothing', async () => {
    await save('jordan', arabic({ label: 'Standard Arabic' }));
    const result = await save('other', arabic());
    expect(result).toEqual({
      ok: false,
      conflict: {
        code: 'language_code_owned',
        error:
          'Standard Arabic (arb) is already published by jordan. Ask a super admin to transfer it if this org should own it.',
        owner_org: 'jordan',
        owner_language: 'arabic',
      },
    });
    expect(kv.store.has('other:languages')).toBe(false);
    expect(kv.registry().arb?.org).toBe('jordan');
  });

  it('refuses a second language in the same org with the same key', async () => {
    await save('jordan', arabic());
    const result = await save('jordan', arabic({ name: 'arabic-2' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.conflict.owner_language).toBe('arabic');
  });

  it('allows a draft with a held code (the block is on publish only)', async () => {
    await save('jordan', arabic());
    expect(await save('other', arabic({ published: false }))).toEqual({ ok: true });
  });

  it('takes over a stale claim and logs it', async () => {
    await save('jordan', arabic());
    // The owner's copy was unpublished without the registry hearing about it.
    kv.seed('jordan', arabic({ published: false }));
    expect(await save('other', arabic())).toEqual({ ok: true });
    expect(kv.registry().arb?.org).toBe('other');
    expect(logger.warn).toHaveBeenCalledWith(
      'language_registry_stale_claim',
      expect.objectContaining({ key: 'arb', stale_org: 'jordan' })
    );
  });
});

describe('persistLanguageSave: failures', () => {
  it('a registry read error throws and writes nothing (never treated as empty)', async () => {
    await save('jordan', arabic());
    const before = kv.store.get(LANGUAGE_REGISTRY_KV_KEY);
    kv.failGet.add(LANGUAGE_REGISTRY_KV_KEY);
    await expect(save('other', arabic({ code: 'apc' }))).rejects.toBeInstanceOf(
      RegistryUnavailableError
    );
    expect(kv.store.get(LANGUAGE_REGISTRY_KV_KEY)).toBe(before);
    expect(kv.store.has('other:languages')).toBe(false);
  });

  it('a malformed registry is an error, not an empty registry', async () => {
    kv.store.set(LANGUAGE_REGISTRY_KV_KEY, JSON.stringify({ nope: true }));
    await expect(save('jordan', arabic())).rejects.toBeInstanceOf(RegistryUnavailableError);
  });

  it("an unreadable owner's list is an error (cannot tell live from stale)", async () => {
    await save('jordan', arabic());
    kv.failGet.add('jordan:languages');
    await expect(save('other', arabic())).rejects.toBeInstanceOf(RegistryUnavailableError);
  });

  it('a failed list write gives back the new claim', async () => {
    kv.failPut.add('jordan:languages');
    await expect(save('jordan', arabic())).rejects.toThrow('put jordan:languages failed');
    expect(kv.registry().arb).toBeUndefined();
  });
});

describe('releaseDeletedLanguage', () => {
  it('releases the key a deleted language held, and only if it points at it', async () => {
    await save('jordan', arabic());
    await releaseDeletedLanguage(kv.asKV(), 'other', arabic(), logger);
    expect(kv.registry().arb?.org).toBe('jordan');
    await releaseDeletedLanguage(kv.asKV(), 'jordan', arabic(), logger);
    expect(kv.registry().arb).toBeUndefined();
  });

  it('logs, not throws, when the release fails', async () => {
    await save('jordan', arabic());
    kv.failPut.add(LANGUAGE_REGISTRY_KV_KEY);
    await releaseDeletedLanguage(kv.asKV(), 'jordan', arabic(), logger);
    expect(logger.warn).toHaveBeenCalledWith(
      'language_registry_release_failed',
      expect.objectContaining({ key: 'arb' })
    );
  });
});

describe('transferRegistryKey', () => {
  const run = (toOrg: string, toLanguage: string) =>
    transferRegistryKey({ kv: kv.asKV(), key: 'arb', toOrg, toLanguage, logger });

  it('publishes the target, unpublishes the old owner (kept as a draft), moves the key', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    const result = await run('other', 'msa');
    expect(result).toMatchObject({ ok: true, previous: { org: 'jordan', language: 'arabic' } });
    expect(kv.languages('other').languages[0]?.published).toBe(true);
    expect(kv.languages('jordan').languages[0]).toMatchObject({ name: 'arabic', published: false });
    expect(kv.registry().arb).toMatchObject({ org: 'other', language: 'msa' });
  });

  it('resumes after a failure part-way', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    kv.failPut.add(LANGUAGE_REGISTRY_KV_KEY);
    const steps: string[] = [];
    await expect(
      transferRegistryKey({
        kv: kv.asKV(),
        key: 'arb',
        toOrg: 'other',
        toLanguage: 'msa',
        logger,
        onStep: (s) => steps.push(s),
      })
    ).rejects.toThrow();
    expect(steps).toEqual(['publish_target', 'unpublish_previous', 'point_registry']);
    expect(kv.registry().arb?.org).toBe('jordan'); // still names the old owner
    kv.failPut.clear();
    expect(await run('other', 'msa')).toMatchObject({ ok: true });
    expect(kv.registry().arb?.org).toBe('other');
  });

  it('refuses a target without that code, or a missing target', async () => {
    kv.seed('other', { name: 'msa', document: 'd', code: 'apc' });
    expect(await run('other', 'msa')).toMatchObject({ ok: false, status: 400 });
    expect(await run('other', 'nope')).toMatchObject({ ok: false, status: 404 });
  });

  it('claims a key nobody holds', async () => {
    kv.seed('other', arabic({ name: 'msa', published: false }));
    expect(await run('other', 'msa')).toMatchObject({ ok: true, previous: null });
  });
});

describe('checkRegistry', () => {
  it('reports stale entries, missing entries and other owners', async () => {
    await save('jordan', arabic());
    await save('jordan', { name: 'levantine', document: 'd', code: 'apc', published: true });
    kv.seed(
      'jordan',
      arabic({ published: false }), // registry still says arb -> stale
      { name: 'levantine', document: 'd', code: 'apc', published: true }
    );
    kv.seed('other', { name: 'lev', document: 'd', code: 'apc', published: true }); // race leftover
    kv.seed('third', { name: 'swahili', document: 'd', code: 'swh', published: true }); // never registered
    const { problems, scannedOrgs } = await checkRegistry(kv.asKV());
    expect(scannedOrgs).toBe(3);
    expect(problems).toEqual(
      expect.arrayContaining([
        { problem: 'stale_entry', key: 'arb', org: 'jordan', language: 'arabic' },
        expect.objectContaining({ problem: 'other_owner', key: 'apc', org: 'other' }),
        { problem: 'missing_entry', key: 'swh', org: 'third', language: 'swahili' },
      ])
    );
    expect(problems).toHaveLength(3);
  });
});

describe('isRegistryKey', () => {
  it('accepts codes and code-dcv only', () => {
    expect(isRegistryKey('arb')).toBe(true);
    expect(isRegistryKey('ind-dcv')).toBe(true);
    expect(isRegistryKey('ara')).toBe(false);
    expect(isRegistryKey('ind-xyz')).toBe(false);
    expect(isRegistryKey('ind-dcv-x')).toBe(false);
  });
});
