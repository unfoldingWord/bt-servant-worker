/**
 * worker#487: global language registry writes, the publish block, transfer and
 * the check report, against an in-memory KV that can fail on demand.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
import { deleteLanguage } from '../../src/index.js';

/** In-memory KV with list() and per-key get/put failure injection. */
class TestKV {
  readonly store = new Map<string, string>();
  failGet = new Set<string>();
  failPut = new Set<string>();
  /** key -> number of puts still allowed before every later put fails */
  failPutAfter = new Map<string, number>();
  /** key -> number of upcoming puts that answer 429 (KV's one-write-per-second limit) */
  rateLimited = new Map<string, number>();

  async get(key: string): Promise<unknown> {
    if (this.failGet.has(key)) throw new Error(`get ${key} failed`);
    const v = this.store.get(key);
    return v === undefined ? null : JSON.parse(v);
  }
  async put(key: string, value: string): Promise<void> {
    if (this.failPut.has(key)) throw new Error(`put ${key} failed`);
    const limited = this.rateLimited.get(key) ?? 0;
    if (limited > 0) {
      this.rateLimited.set(key, limited - 1);
      throw new Error('KV PUT failed: 429 Too Many Requests');
    }
    const allowed = this.failPutAfter.get(key);
    if (allowed !== undefined) {
      if (allowed <= 0) throw new Error(`put ${key} failed`);
      this.failPutAfter.set(key, allowed - 1);
    }
    this.store.set(key, value);
  }
  async list(): Promise<{ keys: { name: string }[]; list_complete: true }> {
    return { keys: [...this.store.keys()].map((name) => ({ name })), list_complete: true };
  }
  asKV(): KVNamespace {
    return this as unknown as KVNamespace;
  }
  pending(): Record<string, { org: string; language: string }[]> {
    const raw = this.store.get(LANGUAGE_REGISTRY_KV_KEY);
    return raw ? (JSON.parse(raw).pending ?? {}) : {};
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
async function save(org: string, after: Language, now?: Date) {
  const orgLanguages = kv.languages(org);
  const idx = orgLanguages.languages.findIndex((l) => l.name === after.name);
  const before = idx >= 0 ? orgLanguages.languages[idx] : undefined;
  if (idx >= 0) orgLanguages.languages.splice(idx, 1, after);
  else orgLanguages.languages.push(after);
  return persistLanguageSave({
    kv: kv.asKV(),
    org,
    orgLanguages,
    before,
    after,
    logger,
    ...(now ? { now } : {}),
  });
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

  it('takes over a stale claim once the grace period has passed, and logs it', async () => {
    await save('jordan', arabic());
    // The owner's copy was unpublished without the registry hearing about it.
    kv.seed('jordan', arabic({ published: false }));
    const later = new Date(Date.now() + 3 * 60 * 1000);
    expect(await save('other', arabic(), later)).toEqual({ ok: true });
    expect(kv.registry().arb?.org).toBe('other');
    expect(logger.warn).toHaveBeenCalledWith(
      'language_registry_stale_claim',
      expect.objectContaining({ key: 'arb', stale_org: 'jordan' })
    );
  });

  it('a fresh claim blocks even when the owner list does not show it yet', async () => {
    await save('jordan', arabic());
    // The owner's list write is in flight, or KV has not propagated it here.
    kv.seed('jordan', arabic({ published: false }));
    const result = await save('other', arabic());
    expect(result.ok).toBe(false);
    expect(kv.registry().arb?.org).toBe('jordan');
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
    for (const bad of [
      { nope: true },
      { version: 1, entries: [] },
      { version: 1, entries: { arb: { org: 'x' } } },
      { version: 1, entries: { apc: { org: 'x', language: 'y', code: 'arb' } } },
    ]) {
      kv.store.set(LANGUAGE_REGISTRY_KV_KEY, JSON.stringify(bad));
      await expect(save('jordan', arabic())).rejects.toBeInstanceOf(RegistryUnavailableError);
    }
  });

  it('a malformed language list is an error', async () => {
    await save('jordan', arabic());
    kv.store.set('jordan:languages', JSON.stringify({ languages: [{ document: 'no name' }] }));
    await expect(save('other', arabic())).rejects.toBeInstanceOf(RegistryUnavailableError);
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
});

describe('transferRegistryKey: failures and resume', () => {
  const run = (toOrg: string, toLanguage: string) =>
    transferRegistryKey({ kv: kv.asKV(), key: 'arb', toOrg, toLanguage, logger });

  it('resumes when pointing the registry fails (old owner still holds the key)', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    kv.failPutAfter.set(LANGUAGE_REGISTRY_KV_KEY, 1); // intent ok, point fails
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
    expect(steps).toEqual(['record_intent', 'publish_target', 'point_registry']);
    expect(kv.registry().arb?.org).toBe('jordan');
    expect(kv.languages('jordan').languages[0]?.published).toBe(true);
    kv.failPutAfter.clear();
    expect(await run('other', 'msa')).toMatchObject({ ok: true });
    expect(kv.registry().arb?.org).toBe('other');
    expect(kv.languages('jordan').languages[0]?.published).toBe(false);
  });
});

describe('transferRegistryKey: resume through pending', () => {
  const run = (toOrg: string, toLanguage: string) =>
    transferRegistryKey({ kv: kv.asKV(), key: 'arb', toOrg, toLanguage, logger });

  it('resumes through pending when unpublishing the old copy fails, then clears it', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    kv.failPut.add('jordan:languages');
    await expect(run('other', 'msa')).rejects.toThrow();
    expect(kv.registry().arb?.org).toBe('other');
    expect(kv.pending().arb).toEqual(
      expect.arrayContaining([{ org: 'jordan', language: 'arabic' }])
    );
    kv.failPut.clear();
    expect(await run('other', 'msa')).toMatchObject({
      ok: true,
      previous: { org: 'jordan', language: 'arabic' },
    });
    expect(kv.languages('jordan').languages[0]?.published).toBe(false);
    expect(kv.pending().arb).toBeUndefined();
  });

  it('a failed point, then a transfer to a different target, unpublishes the first target', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    kv.failPutAfter.set(LANGUAGE_REGISTRY_KV_KEY, 1); // intent ok, point fails
    await expect(run('other', 'msa')).rejects.toThrow();
    expect(kv.languages('other').languages[0]?.published).toBe(true); // published, untracked by entries
    kv.failPutAfter.clear();
    kv.seed('third', arabic({ name: 'arb-t', published: false }));
    expect(await run('third', 'arb-t')).toMatchObject({ ok: true });
    expect(kv.languages('other').languages[0]?.published).toBe(false);
    expect(kv.languages('jordan').languages[0]?.published).toBe(false);
  });

  it('does every read before any write', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    kv.failGet.add('jordan:languages');
    await expect(run('other', 'msa')).rejects.toBeInstanceOf(RegistryUnavailableError);
    expect(kv.languages('other').languages[0]?.published).toBe(false);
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

describe('pending transfer cleanup survives saves and later transfers', () => {
  const run = (toOrg: string, toLanguage: string) =>
    transferRegistryKey({ kv: kv.asKV(), key: 'arb', toOrg, toLanguage, logger });

  async function failedCleanupAtoB() {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    kv.failPut.add('jordan:languages');
    await expect(run('other', 'msa')).rejects.toThrow();
    kv.failPut.clear();
  }

  it('a label edit on the new owner keeps pending, so a re-run still cleans up', async () => {
    await failedCleanupAtoB();
    await save('other', arabic({ name: 'msa', label: 'MSA' }));
    expect(kv.registry().arb?.label).toBe('MSA');
    expect(kv.pending().arb).toBeDefined();
    await run('other', 'msa');
    expect(kv.languages('jordan').languages[0]?.published).toBe(false);
  });

  it('unpublishing the new owner (releasing the key) keeps pending', async () => {
    await failedCleanupAtoB();
    await save('other', arabic({ name: 'msa', published: false }));
    expect(kv.registry().arb).toBeUndefined();
    expect(kv.pending().arb).toEqual(
      expect.arrayContaining([{ org: 'jordan', language: 'arabic' }])
    );
    kv.seed('third', arabic({ name: 'arb-t', published: false }));
    await run('third', 'arb-t');
    expect(kv.languages('jordan').languages[0]?.published).toBe(false);
  });

  it('a second transfer unpublishes both earlier owners', async () => {
    await failedCleanupAtoB();
    kv.seed('third', arabic({ name: 'arb-t', published: false }));
    await run('third', 'arb-t');
    expect(kv.languages('jordan').languages[0]?.published).toBe(false);
    expect(kv.languages('other').languages[0]?.published).toBe(false);
    expect(kv.registry().arb).toMatchObject({ org: 'third', language: 'arb-t' });
  });

  it('transferring back never unpublishes the target', async () => {
    await failedCleanupAtoB();
    expect(await run('jordan', 'arabic')).toMatchObject({ ok: true });
    expect(kv.languages('jordan').languages[0]?.published).toBe(true);
    expect(kv.languages('other').languages[0]?.published).toBe(false);
  });
});

describe('publishing while a transfer is unfinished', () => {
  it('refuses another org until the transfer is re-run', async () => {
    kv.seed('other', arabic({ name: 'msa', published: false }));
    kv.failPutAfter.set(LANGUAGE_REGISTRY_KV_KEY, 1); // intent ok, point fails
    const run = () =>
      transferRegistryKey({ kv: kv.asKV(), key: 'arb', toOrg: 'other', toLanguage: 'msa', logger });
    await expect(run()).rejects.toThrow();
    kv.failPutAfter.clear();
    expect(kv.registry().arb).toBeUndefined(); // unowned key, target already published

    const blocked = await save('third', arabic());
    expect(blocked).toMatchObject({
      ok: false,
      conflict: { code: 'language_transfer_unfinished', owner_org: 'other' },
    });

    expect(await run()).toMatchObject({ ok: true });
    expect(kv.pending().arb).toBeUndefined();
    expect((await save('third', arabic())).ok).toBe(false); // now plainly owned by other
  });

  it('lets the registered owner keep saving', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    kv.failPut.add('jordan:languages');
    await expect(
      transferRegistryKey({ kv: kv.asKV(), key: 'arb', toOrg: 'other', toLanguage: 'msa', logger })
    ).rejects.toThrow();
    kv.failPut.clear();
    expect(await save('other', arabic({ name: 'msa', label: 'MSA' }))).toEqual({ ok: true });
  });
});

describe('claim freshness on publish', () => {
  it('republishing against an old claim of its own refreshes updatedAt', async () => {
    const old = new Date(Date.now() - 10 * 60 * 1000);
    await save('jordan', arabic(), old);
    // Left over: the registry still names it, but the list shows a draft.
    kv.seed('jordan', arabic({ published: false }));
    await save('jordan', arabic());
    const updated = Date.parse((kv.registry().arb as { updatedAt: string }).updatedAt);
    expect(updated).toBeGreaterThan(old.getTime());
  });

  it('rejects entries with a bad updatedAt or variant, and a bad pending list', async () => {
    const entry = { org: 'x', language: 'y', code: 'arb', updatedAt: new Date().toISOString() };
    for (const bad of [
      { version: 1, entries: { arb: { ...entry, updatedAt: 'never' } } },
      { version: 1, entries: { arb: { ...entry, variant: 'xyz' } } },
      { version: 1, entries: {}, pending: { arb: { org: 'x' } } },
      { version: 1, entries: {}, pending: { arb: [{ org: 'x' }] } },
    ]) {
      kv.store.set(LANGUAGE_REGISTRY_KV_KEY, JSON.stringify(bad));
      await expect(save('jordan', arabic())).rejects.toBeInstanceOf(RegistryUnavailableError);
    }
  });
});

describe('checkRegistry', () => {
  it('reports stale entries, missing entries and other owners', async () => {
    await save('jordan', arabic(), new Date(Date.now() - 10 * 60 * 1000)); // past its grace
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

describe('checkRegistry: unfinished transfers', () => {
  it('reports pending cleanup even when nothing else looks wrong', async () => {
    kv.seed('other', arabic({ name: 'msa', published: false }));
    kv.failPut.add('other:languages'); // intent recorded, target publish fails
    await expect(
      transferRegistryKey({ kv: kv.asKV(), key: 'arb', toOrg: 'other', toLanguage: 'msa', logger })
    ).rejects.toThrow();
    kv.failPut.clear();
    const { problems } = await checkRegistry(kv.asKV());
    expect(problems).toEqual([
      {
        problem: 'unfinished_transfer',
        key: 'arb',
        owners: [{ org: 'other', language: 'msa' }],
      },
    ]);
  });
});

describe('full-review fixes', () => {
  it('a failed clear of pending fails the transfer at clear_pending, and a re-run clears it', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    kv.failPutAfter.set(LANGUAGE_REGISTRY_KV_KEY, 2); // intent and point ok, clear fails
    const steps: string[] = [];
    const run = () =>
      transferRegistryKey({
        kv: kv.asKV(),
        key: 'arb',
        toOrg: 'other',
        toLanguage: 'msa',
        logger,
        onStep: (s) => steps.push(s),
      });
    await expect(run()).rejects.toThrow();
    expect(steps.at(-1)).toBe('clear_pending');
    expect(kv.pending().arb).toBeDefined();
    kv.failPutAfter.clear();
    expect(await run()).toMatchObject({ ok: true });
    expect(kv.pending().arb).toBeUndefined();
  });

  it('a stored language with a malformed published or code fails closed', async () => {
    await save('jordan', arabic());
    for (const bad of [{ published: 'true' }, { code: 7 }, { variant: 'x' }, { document: null }]) {
      kv.store.set('jordan:languages', JSON.stringify({ languages: [{ ...arabic(), ...bad }] }));
      await expect(save('other', arabic(), new Date(Date.now() + 600_000))).rejects.toBeInstanceOf(
        RegistryUnavailableError
      );
    }
    expect(kv.registry().arb?.org).toBe('jordan');
  });

  it('accepts a stored label of null (the validator has always allowed it)', async () => {
    kv.store.set('jordan:languages', JSON.stringify({ languages: [{ ...arabic(), label: null }] }));
    expect(await save('jordan', arabic({ name: 'other-lang', code: 'apc' }))).toEqual({ ok: true });
  });
});

describe('transferRegistryKey: saves made during the transfer survive', () => {
  /** Run a transfer jordan:arabic -> other:msa, calling `during` after its first reads. */
  const runWith = (during: () => void) =>
    transferRegistryKey({
      kv: kv.asKV(),
      key: 'arb',
      toOrg: 'other',
      toLanguage: 'msa',
      logger,
      onStep: (s) => {
        if (s === 'record_intent') during();
      },
    });

  it('keeps documents and languages written after the first read, changing only published', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    const result = await runWith(() => {
      kv.seed('jordan', arabic({ document: 'newer' }), { name: 'swahili', document: 's' });
      kv.seed('other', arabic({ name: 'msa', document: 'newer', published: false }));
    });
    expect(result).toMatchObject({ ok: true });
    expect(kv.languages('jordan').languages).toEqual([
      arabic({ document: 'newer', published: false }),
      { name: 'swahili', document: 's' },
    ]);
    expect(kv.languages('other').languages).toEqual([
      arabic({ name: 'msa', document: 'newer', published: true }),
    ]);
  });

  it('stops when the target is deleted after the first read; a re-run answers 404', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    await expect(runWith(() => kv.seed('other'))).rejects.toBeInstanceOf(RegistryUnavailableError);
    expect(kv.registry().arb?.org).toBe('jordan');
    expect(kv.languages('jordan').languages[0]?.published).toBe(true);
    expect(await runWith(() => undefined)).toMatchObject({ ok: false, status: 404 });
  });
});

describe('checkRegistry: claims in their grace period', () => {
  it('does not flag a fresh claim as stale while its list write may be in flight', async () => {
    await save('jordan', arabic());
    kv.seed('jordan', arabic({ published: false })); // list not visible yet
    expect((await checkRegistry(kv.asKV())).problems).toEqual([]);
  });
});

describe('same-org transfer whose target is recoded mid-way (George round 2)', () => {
  it('stops with target_changed before naming a recoded target the owner, and does not republish it', async () => {
    await save('jordan', arabic(), new Date(Date.now() - 10 * 60 * 1000));
    const list = kv.languages('jordan');
    list.languages.push(arabic({ name: 'arabic-2', published: false }));
    kv.store.set('jordan:languages', JSON.stringify(list));
    const error = await transferRegistryKey({
      kv: kv.asKV(),
      key: 'arb',
      toOrg: 'jordan',
      toLanguage: 'arabic-2',
      logger,
      onStep: (step) => {
        if (step !== 'point_registry') return;
        const l = kv.languages('jordan');
        l.languages = l.languages.map((x) =>
          x.name === 'arabic-2' ? { ...x, code: 'apc', published: false } : x
        );
        kv.store.set('jordan:languages', JSON.stringify(l));
      },
    }).catch((e: unknown) => e);
    expect((error as RegistryUnavailableError).detail).toBe('target_changed');
    expect(kv.registry().arb).toMatchObject({ org: 'jordan', language: 'arabic' });
    const target = kv.languages('jordan').languages.find((l) => l.name === 'arabic-2');
    expect(target).toMatchObject({ code: 'apc', published: false });
  });

  it('a target deleted mid-transfer fails with detail target_changed', async () => {
    kv.seed('other', arabic({ name: 'msa', published: false }));
    const error = await transferRegistryKey({
      kv: kv.asKV(),
      key: 'arb',
      toOrg: 'other',
      toLanguage: 'msa',
      logger,
      onStep: (step) => {
        if (step === 'record_intent') kv.seed('other');
      },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RegistryUnavailableError);
    expect((error as RegistryUnavailableError).detail).toBe('target_changed');
  });
});

describe('a 429 retry re-reads the org list (George round 3)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('an edit that caused the 429 survives the transfer retry', async () => {
    kv.seed('other', arabic({ name: 'msa', published: false }), { name: 'notes', document: 'v1' });
    // The first put of the list answers 429; an admin save lands during the wait.
    kv.rateLimited.set('other:languages', 1);
    const pending = transferRegistryKey({
      kv: kv.asKV(),
      key: 'arb',
      toOrg: 'other',
      toLanguage: 'msa',
      logger,
    });
    await vi.advanceTimersByTimeAsync(10);
    const l = kv.languages('other');
    l.languages = l.languages.map((x) => (x.name === 'notes' ? { ...x, document: 'v2' } : x));
    kv.store.set('other:languages', JSON.stringify(l));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toMatchObject({ ok: true });
    const list = kv.languages('other').languages;
    expect(list.find((x) => x.name === 'notes')?.document).toBe('v2');
    expect(list.find((x) => x.name === 'msa')?.published).toBe(true);
  });

  it('a save keeps another language added to the org after its read', async () => {
    kv.seed('jordan', { name: 'notes', document: 'v1' });
    const orgLanguages = kv.languages('jordan');
    orgLanguages.languages.push(arabic());
    // Another admin adds a language between this request's read and its write.
    const l = kv.languages('jordan');
    l.languages.push({ name: 'added', document: 'meanwhile' });
    kv.store.set('jordan:languages', JSON.stringify(l));
    await persistLanguageSave({
      kv: kv.asKV(),
      org: 'jordan',
      orgLanguages,
      before: undefined,
      after: arabic(),
      logger,
    });
    const names = kv.languages('jordan').languages.map((x) => x.name);
    expect(names).toEqual(expect.arrayContaining(['notes', 'added', 'arabic']));
  });
});

describe('language delete re-reads on every write attempt (George round 4)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('a sibling edited during a 429 wait survives the delete, and the key is released', async () => {
    await save('jordan', arabic());
    const list = kv.languages('jordan');
    list.languages.push({ name: 'sibling', document: 'v1' });
    kv.store.set('jordan:languages', JSON.stringify(list));
    kv.rateLimited.set('jordan:languages', 1);
    const pending = deleteLanguage(kv.asKV(), 'jordan', 'arabic', logger);
    await vi.advanceTimersByTimeAsync(10);
    const l = kv.languages('jordan');
    l.languages = l.languages.map((x) => (x.name === 'sibling' ? { ...x, document: 'v2' } : x));
    kv.store.set('jordan:languages', JSON.stringify(l));
    await vi.advanceTimersByTimeAsync(5000);
    expect((await pending).status).toBe(200);
    expect(kv.languages('jordan').languages).toEqual([{ name: 'sibling', document: 'v2' }]);
    expect(kv.registry().arb).toBeUndefined();
  });
});

describe('a save applies only its own changes to the fresh row (George round 5)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** Start a document-only save of `msa`, let `meanwhile` run during its 429 wait. */
  async function docSaveAcross429(meanwhile: (row: Language) => Language) {
    kv.seed('other', arabic({ name: 'msa', published: false, document: 'v1' }));
    const orgLanguages = kv.languages('other');
    const before = orgLanguages.languages[0];
    const after = { ...before!, document: 'v2' };
    orgLanguages.languages.splice(0, 1, after);
    kv.rateLimited.set('other:languages', 1);
    const pending = persistLanguageSave({
      kv: kv.asKV(),
      org: 'other',
      orgLanguages,
      before,
      after,
      logger,
    });
    await vi.advanceTimersByTimeAsync(10);
    const l = kv.languages('other');
    l.languages = l.languages.map((x) => (x.name === 'msa' ? meanwhile(x) : x));
    kv.store.set('other:languages', JSON.stringify(l));
    await vi.advanceTimersByTimeAsync(5000);
    return pending;
  }

  it('keeps a publish made during the save (e.g. by a transfer) and the new document', async () => {
    expect(await docSaveAcross429((x) => ({ ...x, published: true }))).toEqual({ ok: true });
    expect(kv.languages('other').languages[0]).toMatchObject({ document: 'v2', published: true });
  });

  it('keeps a code change made during the save and the new document', async () => {
    expect(await docSaveAcross429((x) => ({ ...x, code: 'apc' }))).toEqual({ ok: true });
    expect(kv.languages('other').languages[0]).toMatchObject({ document: 'v2', code: 'apc' });
  });
});

describe('a publish whose row changes during the save', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('a publish whose row was recoded meanwhile fails and gives its claim back', async () => {
    kv.seed('other', arabic({ name: 'msa', published: false }));
    const orgLanguages = kv.languages('other');
    const before = orgLanguages.languages[0];
    const after = { ...before!, published: true };
    orgLanguages.languages.splice(0, 1, after);
    kv.rateLimited.set('other:languages', 1);
    const pending = persistLanguageSave({
      kv: kv.asKV(),
      org: 'other',
      orgLanguages,
      before,
      after,
      logger,
    });
    const settled = pending.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10);
    const l = kv.languages('other');
    l.languages = l.languages.map((x) => (x.name === 'msa' ? { ...x, code: 'apc' } : x));
    kv.store.set('other:languages', JSON.stringify(l));
    await vi.advanceTimersByTimeAsync(5000);
    expect(((await settled) as RegistryUnavailableError).detail).toBe('language_changed');
    expect(kv.registry().arb).toBeUndefined();
    expect(kv.languages('other').languages[0]).toMatchObject({ code: 'apc', published: false });
  });
});

describe('pointRegistry refuses an unpublished target', () => {
  it('stops with target_changed when the target is unpublished before the point write', async () => {
    await save('jordan', arabic(), new Date(Date.now() - 10 * 60 * 1000));
    kv.seed('other', arabic({ name: 'msa', published: false }));
    const error = await transferRegistryKey({
      kv: kv.asKV(),
      key: 'arb',
      toOrg: 'other',
      toLanguage: 'msa',
      logger,
      onStep: (step) => {
        if (step === 'point_registry') kv.seed('other', arabic({ name: 'msa', published: false }));
      },
    }).catch((e: unknown) => e);
    expect((error as RegistryUnavailableError).detail).toBe('target_changed');
    expect(kv.registry().arb).toMatchObject({ org: 'jordan' });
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

describe('KV one-write-per-second limit (429)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('retries a rate-limited registry write and logs the retry', async () => {
    kv.rateLimited.set(LANGUAGE_REGISTRY_KV_KEY, 2);
    const pending = save('jordan', arabic());
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toEqual({ ok: true });
    expect(kv.registry().arb?.org).toBe('jordan');
    expect(logger.warn).toHaveBeenCalledWith(
      'kv_write_rate_limited_retry',
      expect.objectContaining({ key: LANGUAGE_REGISTRY_KV_KEY, attempt: 2 })
    );
  });

  it('a transfer survives back-to-back registry writes being rate limited', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    kv.rateLimited.set(LANGUAGE_REGISTRY_KV_KEY, 1);
    const pending = transferRegistryKey({
      kv: kv.asKV(),
      key: 'arb',
      toOrg: 'other',
      toLanguage: 'msa',
      logger,
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toMatchObject({ ok: true });
    expect(kv.registry().arb?.org).toBe('other');
  });

  it('gives up after three retries', async () => {
    kv.rateLimited.set(LANGUAGE_REGISTRY_KV_KEY, 4);
    const pending = save('jordan', arabic());
    const settled = pending.catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(((await settled) as Error).message).toContain('429');
  });

  it('does not retry other errors', async () => {
    kv.failPut.add(LANGUAGE_REGISTRY_KV_KEY);
    await expect(save('jordan', arabic())).rejects.toThrow('put __language_registry__ failed');
    expect(logger.warn).not.toHaveBeenCalledWith('kv_write_rate_limited_retry', expect.anything());
  });
});
