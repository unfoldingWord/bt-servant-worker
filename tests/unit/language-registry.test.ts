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
  REGISTRY_KEY_PREFIX,
  registryKvKey,
  RegistryUnavailableError,
} from '../../src/services/language-registry/store.js';
import {
  checkRegistry,
  isRegistryKey,
  transferRegistryKey,
} from '../../src/services/language-registry/transfer-check.js';
import { createMockLogger } from '../helpers/mock-logger.js';
import { deleteLanguage } from '../../src/index.js';
import { migrateLegacyRegistry } from '../../src/services/language-registry/migrate.js';
import {
  listRegistry,
  RegistryNotMigratedError,
} from '../../src/services/language-registry/store.js';

/** The KV key that holds registry key "arb". */
const ARB = registryKvKey('arb');

/** In-memory KV with list(), metadata and per-key get/write failure injection. */
class TestKV {
  readonly store = new Map<string, string>();
  readonly metadata = new Map<string, unknown>();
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
  /** Runs before a write of a key, once (cleared before it runs); for interleaving tests. */
  beforeWrite: ((key: string) => Promise<void>) | null = null;

  async put(key: string, value: string, options?: { metadata?: unknown }): Promise<void> {
    await this.runBeforeWrite(key);
    this.gateWrite(key, 'put');
    this.store.set(key, value);
    if (options?.metadata !== undefined) this.metadata.set(key, options.metadata);
    else this.metadata.delete(key);
  }
  async delete(key: string): Promise<void> {
    await this.runBeforeWrite(key);
    this.gateWrite(key, 'delete');
    this.store.delete(key);
    this.metadata.delete(key);
  }
  private async runBeforeWrite(key: string): Promise<void> {
    const hook = this.beforeWrite;
    if (!hook) return;
    this.beforeWrite = null;
    await hook(key);
  }
  /** A put and a delete count as one write each for failure injection and 429s. */
  private gateWrite(key: string, verb: string): void {
    if (this.failPut.has(key)) throw new Error(`${verb} ${key} failed`);
    const limited = this.rateLimited.get(key) ?? 0;
    if (limited > 0) {
      this.rateLimited.set(key, limited - 1);
      throw new Error('KV PUT failed: 429 Too Many Requests');
    }
    const allowed = this.failPutAfter.get(key);
    if (allowed !== undefined) {
      if (allowed <= 0) throw new Error(`${verb} ${key} failed`);
      this.failPutAfter.set(key, allowed - 1);
    }
  }
  async list(options: { prefix?: string } = {}): Promise<{
    keys: { name: string; metadata?: unknown }[];
    list_complete: true;
  }> {
    const names = [...this.store.keys()].filter((n) => n.startsWith(options.prefix ?? ''));
    return {
      keys: names.map((name) =>
        this.metadata.has(name) ? { name, metadata: this.metadata.get(name) } : { name }
      ),
      list_complete: true,
    };
  }
  asKV(): KVNamespace {
    return this as unknown as KVNamespace;
  }
  /** Stored per-key values, by registry key. */
  private codes(): [string, { entry?: unknown; pending?: unknown }][] {
    return [...this.store]
      .filter(([name]) => name.startsWith(REGISTRY_KEY_PREFIX))
      .map(([name, raw]) => [name.slice(REGISTRY_KEY_PREFIX.length), JSON.parse(raw)]);
  }
  /** Stored cleanup lists with their transfer tags. */
  rawPending(): Record<string, { org: string; language: string; transfer?: string }[]> {
    return Object.fromEntries(
      this.codes()
        .filter(([, v]) => v.pending !== undefined)
        .map(([key, v]) => [key, v.pending as { org: string; language: string }[]])
    );
  }
  /** Cleanup lists as plain owners, each copy once (tags dropped). */
  pending(): Record<string, { org: string; language: string }[]> {
    return Object.fromEntries(
      Object.entries(this.rawPending()).map(([key, owners]) => {
        const unique = new Map(owners.map((o) => [`${o.org}\n${o.language}`, o]));
        return [key, [...unique.values()].map(({ org, language }) => ({ org, language }))];
      })
    );
  }
  registry(): Record<string, { org: string; language: string; label?: string }> {
    return Object.fromEntries(
      this.codes()
        .filter(([, v]) => v.entry !== undefined)
        .map(([key, v]) => [key, v.entry as { org: string; language: string; label?: string }])
    );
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
    kv.failGet.add(ARB); // would throw if read
    kv.failGet.add(LANGUAGE_REGISTRY_KV_KEY); // the migration guard would throw if read
    expect(await save('jordan', arabic({ published: false }))).toEqual({ ok: true });
    expect(await save('jordan', { name: 'plain', document: 'd', published: true })).toEqual({
      ok: true,
    });
    expect([...kv.store.keys()].some((k) => k.startsWith(LANGUAGE_REGISTRY_KV_KEY))).toBe(false);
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
    const before = kv.store.get(ARB);
    kv.failGet.add(registryKvKey('apc'));
    await expect(save('other', arabic({ code: 'apc' }))).rejects.toBeInstanceOf(
      RegistryUnavailableError
    );
    expect(kv.store.get(ARB)).toBe(before);
    expect(kv.store.has(registryKvKey('apc'))).toBe(false);
    expect(kv.store.has('other:languages')).toBe(false);
  });

  it('a malformed registry is an error, not an empty registry', async () => {
    const entry = { org: 'x', language: 'y', code: 'arb', updatedAt: new Date().toISOString() };
    for (const bad of [
      { nope: true },
      { version: 1, entries: {} },
      { version: 2, entry: { org: 'x' } },
      { version: 2, entry: { ...entry, code: 'apc' } }, // stored under the wrong key
      { version: 2, entry, pending: { org: 'x' } },
    ]) {
      kv.store.set(ARB, JSON.stringify(bad));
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
    kv.failPut.add(ARB);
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
    kv.failPutAfter.set(ARB, 1); // intent ok, point fails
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
    kv.failPutAfter.set(ARB, 1); // intent ok, point fails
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
    kv.failPutAfter.set(ARB, 1); // intent ok, point fails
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
      { version: 2, entry: { ...entry, updatedAt: 'never' } },
      { version: 2, entry: { ...entry, variant: 'xyz' } },
      { version: 2, pending: { org: 'x' } },
      { version: 2, pending: [{ org: 'x' }] },
    ]) {
      kv.store.set(ARB, JSON.stringify(bad));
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
    kv.failPutAfter.set(ARB, 2); // intent and point ok, clear fails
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
    kv.rateLimited.set(ARB, 2);
    const pending = save('jordan', arabic());
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toEqual({ ok: true });
    expect(kv.registry().arb?.org).toBe('jordan');
    expect(logger.warn).toHaveBeenCalledWith(
      'kv_write_rate_limited_retry',
      expect.objectContaining({ key: ARB, attempt: 2 })
    );
  });

  it('a transfer survives back-to-back registry writes being rate limited', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    kv.rateLimited.set(ARB, 1);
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
    kv.rateLimited.set(ARB, 4);
    const pending = save('jordan', arabic());
    const settled = pending.catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(((await settled) as Error).message).toContain('429');
  });

  it('does not retry other errors', async () => {
    kv.failPut.add(ARB);
    await expect(save('jordan', arabic())).rejects.toThrow('put __language_registry__:arb failed');
    expect(logger.warn).not.toHaveBeenCalledWith('kv_write_rate_limited_retry', expect.anything());
  });
});

// ─── One KV value per code (#487, option 3) ────────────────────────────────────

describe('one value per code: a write to one code never undoes another', () => {
  it("a transfer's clear_pending keeps a claim of another code made meanwhile", async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    let step = '';
    kv.beforeWrite = null;
    const pending = transferRegistryKey({
      kv: kv.asKV(),
      key: 'arb',
      toOrg: 'other',
      toLanguage: 'msa',
      logger,
      onStep: (s) => {
        step = s;
        // Just before clear_pending writes, another admin publishes a different code.
        if (s === 'clear_pending') {
          kv.beforeWrite = async () => {
            expect(await save('third', arabic({ name: 'levantine', code: 'apc' }))).toEqual({
              ok: true,
            });
          };
        }
      },
    });
    expect(await pending).toMatchObject({ ok: true });
    expect(step).toBe('clear_pending');
    expect(kv.registry().apc).toMatchObject({ org: 'third', language: 'levantine' });
    expect(kv.registry().arb).toMatchObject({ org: 'other', language: 'msa' });
    expect(kv.pending().arb).toBeUndefined();
  });

  it('a release of one code keeps a claim of another code made meanwhile', async () => {
    await save('jordan', arabic());
    kv.beforeWrite = async () => {
      expect(await save('third', arabic({ name: 'levantine', code: 'apc' }))).toEqual({ ok: true });
    };
    await releaseDeletedLanguage(kv.asKV(), 'jordan', arabic(), logger);
    expect(kv.registry().arb).toBeUndefined();
    expect(kv.registry().apc).toMatchObject({ org: 'third' });
  });
});

describe('one value per code: storage shape', () => {
  it('a claim writes only its own key, with the entry as metadata', async () => {
    await save('jordan', arabic({ label: 'Arabic' }));
    const names = [...kv.store.keys()].filter((k) => k.startsWith(LANGUAGE_REGISTRY_KV_KEY));
    expect(names).toEqual([ARB]);
    expect(kv.metadata.get(ARB)).toEqual(JSON.parse(kv.store.get(ARB)!).entry);
    expect(kv.metadata.get(ARB)).toMatchObject({
      org: 'jordan',
      language: 'arabic',
      label: 'Arabic',
    });
  });

  it('a release deletes the key when nothing is left, and keeps pending-only values without metadata', async () => {
    await save('jordan', arabic());
    await save('jordan', arabic({ published: false }));
    expect(kv.store.has(ARB)).toBe(false);

    // A pending-only value (entry released, cleanup left) survives a release, without metadata.
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    kv.failPutAfter.set(ARB, 2); // intent and point ok, clear fails
    await expect(
      transferRegistryKey({ kv: kv.asKV(), key: 'arb', toOrg: 'other', toLanguage: 'msa', logger })
    ).rejects.toThrow();
    kv.failPutAfter.clear();
    await releaseDeletedLanguage(kv.asKV(), 'other', arabic({ name: 'msa' }), logger);
    expect(kv.registry().arb).toBeUndefined();
    expect(kv.pending().arb?.length).toBeGreaterThan(0);
    expect(kv.metadata.has(ARB)).toBe(false);
  });
});

describe('one value per code: listing and the check report', () => {
  it('listRegistry builds entries from metadata alone, skipping pending-only keys', async () => {
    await save('jordan', arabic());
    await save('third', arabic({ name: 'levantine', code: 'apc' }));
    kv.store.set(
      registryKvKey('ajp'),
      JSON.stringify({ version: 2, pending: [{ org: 'x', language: 'y' }] })
    );
    kv.failGet.add(ARB); // listing never reads values
    kv.failGet.add(registryKvKey('apc'));
    const entries = await listRegistry(kv.asKV(), logger);
    expect([...entries.keys()].sort()).toEqual(['apc', 'arb']);
    expect(entries.get('arb')).toMatchObject({ org: 'jordan', language: 'arabic' });
  });

  it('listRegistry logs and skips metadata that does not match its key', async () => {
    await save('jordan', arabic());
    kv.metadata.set(ARB, { org: 'jordan', language: 'arabic', code: 'apc', updatedAt: 'x' });
    expect((await listRegistry(kv.asKV(), logger)).size).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(
      'language_registry_bad_metadata',
      expect.objectContaining({ kv_key: ARB })
    );
  });

  it('the check report reads every key strictly and flags the legacy value', async () => {
    await save('jordan', arabic());
    expect((await checkRegistry(kv.asKV())).legacyPresent).toBe(false);
    kv.store.set(LANGUAGE_REGISTRY_KV_KEY, JSON.stringify({ version: 1, entries: {} }));
    expect((await checkRegistry(kv.asKV())).legacyPresent).toBe(true);
    kv.store.delete(LANGUAGE_REGISTRY_KV_KEY);
    kv.failGet.add(ARB);
    await expect(checkRegistry(kv.asKV())).rejects.toBeInstanceOf(RegistryUnavailableError);
  });
});

const now = new Date().toISOString();
const legacyEntry = (org: string, language: string, code: string) => ({
  org,
  language,
  code,
  updatedAt: now,
});
const seedLegacy = (value: unknown) =>
  kv.store.set(LANGUAGE_REGISTRY_KV_KEY, JSON.stringify(value));

describe('legacy single-value registry: the write guard', () => {
  it('refuses coded saves, deletes and transfers while the legacy value exists', async () => {
    kv.seed('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    seedLegacy({ version: 1, entries: { arb: legacyEntry('jordan', 'arabic', 'arb') } });
    await expect(save('other', arabic({ name: 'msa' }))).rejects.toBeInstanceOf(
      RegistryNotMigratedError
    );
    expect(kv.languages('other').languages[0]?.published).toBe(false);
    await expect(
      transferRegistryKey({ kv: kv.asKV(), key: 'arb', toOrg: 'other', toLanguage: 'msa', logger })
    ).rejects.toBeInstanceOf(RegistryNotMigratedError);
    const deleted = await deleteLanguage(kv.asKV(), 'jordan', 'arabic', logger);
    expect(deleted.status).toBe(503);
    expect(deleted.body).toMatchObject({ code: 'language_registry_not_migrated' });
    expect(kv.languages('jordan').languages).toHaveLength(1);
    // A save that holds no key is not blocked.
    expect(await save('other', { name: 'plain', document: 'd' })).toEqual({ ok: true });
  });
});

describe('legacy single-value registry: migration', () => {
  it('splits entries and pending into per-code keys, then deletes the legacy value', async () => {
    seedLegacy({
      version: 1,
      entries: {
        arb: legacyEntry('jordan', 'arabic', 'arb'),
        apc: legacyEntry('third', 'levantine', 'apc'),
      },
      pending: { arb: [{ org: 'old', language: 'arabic' }], ajp: [{ org: 'x', language: 'y' }] },
    });
    const result = await migrateLegacyRegistry(kv.asKV(), logger);
    expect(result).toEqual({ legacyFound: true, keys: 3, conflicts: [] });
    expect(kv.store.has(LANGUAGE_REGISTRY_KV_KEY)).toBe(false);
    expect(kv.registry()).toMatchObject({
      arb: { org: 'jordan', language: 'arabic' },
      apc: { org: 'third', language: 'levantine' },
    });
    expect(kv.pending()).toEqual({
      arb: [{ org: 'old', language: 'arabic' }],
      ajp: [{ org: 'x', language: 'y' }],
    });
    expect(kv.metadata.get(ARB)).toMatchObject({ org: 'jordan' });
    expect(kv.metadata.has(registryKvKey('ajp'))).toBe(false);
  });

  it('is idempotent, and a run with nothing to migrate changes nothing', async () => {
    seedLegacy({ version: 1, entries: { arb: legacyEntry('jordan', 'arabic', 'arb') } });
    await migrateLegacyRegistry(kv.asKV(), logger);
    const after = new Map(kv.store);
    expect(await migrateLegacyRegistry(kv.asKV(), logger)).toEqual({
      legacyFound: false,
      keys: 0,
      conflicts: [],
    });
    expect(new Map(kv.store)).toEqual(after);
  });
});

describe('legacy single-value registry: migration retries', () => {
  it('a re-run after a partial failure finishes, and keeps what moved', async () => {
    seedLegacy({
      version: 1,
      entries: {
        apc: legacyEntry('third', 'levantine', 'apc'),
        arb: legacyEntry('jordan', 'arabic', 'arb'),
      },
    });
    kv.failPut.add(ARB);
    await expect(migrateLegacyRegistry(kv.asKV(), logger)).rejects.toThrow();
    expect(kv.store.has(LANGUAGE_REGISTRY_KV_KEY)).toBe(true); // never deleted before every key is written
    kv.failPut.clear();
    expect(await migrateLegacyRegistry(kv.asKV(), logger)).toMatchObject({
      keys: 2,
      conflicts: [],
    });
    expect(Object.keys(kv.registry()).sort()).toEqual(['apc', 'arb']);
    expect(kv.store.has(LANGUAGE_REGISTRY_KV_KEY)).toBe(false);
  });
});

describe('legacy single-value registry: migration conflicts', () => {
  it('keeps an existing per-code owner, reports the conflict, and unions pending', async () => {
    await save('other', arabic({ name: 'msa' })); // per-code owner written first
    kv.store.set(
      ARB,
      JSON.stringify({ ...JSON.parse(kv.store.get(ARB)!), pending: [{ org: 'a', language: 'b' }] })
    );
    seedLegacy({
      version: 1,
      entries: { arb: legacyEntry('jordan', 'arabic', 'arb') },
      pending: { arb: [{ org: 'c', language: 'd' }] },
    });
    const result = await migrateLegacyRegistry(kv.asKV(), logger);
    expect(result.conflicts).toEqual([
      {
        key: 'arb',
        kept: { org: 'other', language: 'msa' },
        legacy: { org: 'jordan', language: 'arabic' },
      },
    ]);
    expect(kv.registry().arb).toMatchObject({ org: 'other', language: 'msa' });
    expect(kv.pending().arb).toEqual([
      { org: 'a', language: 'b' },
      { org: 'c', language: 'd' },
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      'language_registry_migration_conflict',
      expect.objectContaining({ key: 'arb', kept_org: 'other', legacy_org: 'jordan' })
    );
  });

  it('a malformed legacy value stops the migration and deletes nothing', async () => {
    seedLegacy({ version: 1, entries: { arb: { org: 'x' } } });
    await expect(migrateLegacyRegistry(kv.asKV(), logger)).rejects.toBeInstanceOf(
      RegistryUnavailableError
    );
    expect(kv.store.has(LANGUAGE_REGISTRY_KV_KEY)).toBe(true);
  });
});

/** Edit the stored value of registry key "arb" in place (simulates another writer). */
function rewriteArb(change: (v: Record<string, unknown>) => void): void {
  const value = JSON.parse(kv.store.get(ARB)!);
  change(value);
  kv.store.set(ARB, JSON.stringify(value));
}

describe('transfer steps against a fresh read of their key (Codex review)', () => {
  const run = (onStep: (s: string) => void) =>
    transferRegistryKey({
      kv: kv.asKV(),
      key: 'arb',
      toOrg: 'other',
      toLanguage: 'msa',
      logger,
      onStep,
    });
  it("clear_pending keeps another transfer's intent recorded meanwhile", async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    const outcome = await run((s) => {
      if (s !== 'clear_pending') return;
      rewriteArb((v) => {
        v.pending = [...(v.pending as unknown[]), { org: 'fourth', language: 'arabic-4' }];
      });
    });
    expect(outcome).toMatchObject({ ok: true });
    expect(kv.pending().arb).toEqual([{ org: 'fourth', language: 'arabic-4' }]);
  });

  it('previous_owner and the cleanup follow an owner change seen by record_intent', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    kv.seed('fourth', arabic());
    const outcome = await run((s) => {
      if (s !== 'record_intent') return;
      rewriteArb((v) => {
        v.entry = { ...(v.entry as object), org: 'fourth' };
      });
    });
    expect(outcome).toMatchObject({ ok: true, previous: { org: 'fourth', language: 'arabic' } });
    expect(kv.languages('fourth').languages[0]?.published).toBe(false);
    expect(kv.languages('jordan').languages[0]?.published).toBe(false);
    expect(kv.registry().arb).toMatchObject({ org: 'other', language: 'msa' });
    expect(kv.pending().arb).toBeUndefined();
  });
});

describe('transfer cleanup is tagged per transfer (Codex review, round 2)', () => {
  it("clear_pending keeps a later transfer's cleanup even when it names the same copies", async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    const later = [
      { org: 'other', language: 'msa', transfer: 't2' },
      { org: 'jordan', language: 'arabic', transfer: 't2' },
    ];
    const outcome = await transferRegistryKey({
      kv: kv.asKV(),
      key: 'arb',
      toOrg: 'other',
      toLanguage: 'msa',
      transferId: 't1',
      logger,
      onStep: (s) => {
        // A second transfer (back to jordan) recorded its intent after this one's step 1.
        if (s === 'clear_pending')
          rewriteArb((v) => void (v.pending = [...(v.pending as []), ...later]));
      },
    });
    expect(outcome).toMatchObject({ ok: true });
    expect(kv.rawPending().arb).toEqual(later);
    // Its cleanup still blocks other orgs' publishes until that transfer is re-run.
    expect(await save('third', arabic({ name: 'arabic-3' }))).toMatchObject({
      ok: false,
      conflict: { code: 'language_transfer_unfinished' },
    });
  });

  it('a re-run clears the cleanup it took on, whoever recorded it', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    rewriteArb(
      (v) =>
        void (v.pending = [
          { org: 'old', language: 'arabic', transfer: 't0' },
          { org: 'older', language: 'arabic' },
        ])
    );
    expect(
      await transferRegistryKey({
        kv: kv.asKV(),
        key: 'arb',
        toOrg: 'other',
        toLanguage: 'msa',
        logger,
      })
    ).toMatchObject({ ok: true });
    expect(kv.pending().arb).toBeUndefined();
  });
});

describe('previous_owner (Codex review, round 2)', () => {
  it('previous_owner is the current owner, not the last cleanup copy', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa' }));
    kv.seed('third', arabic({ name: 'arabic-3', published: false }));
    // An earlier transfer jordan → other published other's copy but never pointed the registry.
    rewriteArb(
      (v) =>
        void (v.pending = [
          { org: 'jordan', language: 'arabic' },
          { org: 'other', language: 'msa' },
        ])
    );
    const outcome = await transferRegistryKey({
      kv: kv.asKV(),
      key: 'arb',
      toOrg: 'third',
      toLanguage: 'arabic-3',
      logger,
    });
    expect(outcome).toMatchObject({ ok: true, previous: { org: 'jordan', language: 'arabic' } });
    expect(kv.languages('other').languages[0]?.published).toBe(false);
    expect(kv.languages('jordan').languages[0]?.published).toBe(false);
  });
});

describe('a transfer superseded by a later one stops (Codex review, round 3)', () => {
  /** Another transfer took this one's cleanup on and finished: new owner, no cleanup left. */
  const finishedElsewhere = () =>
    rewriteArb((v) => {
      v.entry = { ...(v.entry as object), org: 'third', language: 'arabic-3' };
      delete v.pending;
    });
  const run = (at: string) =>
    transferRegistryKey({
      kv: kv.asKV(),
      key: 'arb',
      toOrg: 'other',
      toLanguage: 'msa',
      logger,
      onStep: (s) => {
        if (s === at) finishedElsewhere();
      },
    });

  beforeEach(async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
  });

  it('before publishing: publishes nothing', async () => {
    await expect(run('publish_target')).rejects.toMatchObject({ detail: 'transfer_superseded' });
    expect(kv.languages('other').languages[0]?.published).toBe(false);
    expect(kv.registry().arb).toMatchObject({ org: 'third' });
  });

  it('after publishing: records its cleanup again instead of pointing', async () => {
    await expect(run('point_registry')).rejects.toMatchObject({ detail: 'transfer_superseded' });
    expect(kv.languages('other').languages[0]?.published).toBe(true);
    expect(kv.registry().arb).toMatchObject({ org: 'third' }); // not pointed
    expect(kv.pending().arb).toContainEqual({ org: 'other', language: 'msa' });
    // The published copy is tracked: other orgs are blocked until a re-run cleans it up.
    expect(await save('fourth', arabic({ name: 'arabic-4' }))).toMatchObject({
      ok: false,
      conflict: { code: 'language_transfer_unfinished' },
    });
  });
});

describe('migration keeps tagged cleanup entries (Codex review, round 3)', () => {
  it('appends a missing legacy copy even when the per-key list has tagged duplicates', async () => {
    const tagged = [
      { org: 'x', language: 'a', transfer: 't1' },
      { org: 'x', language: 'a', transfer: 't2' },
    ];
    kv.store.set(ARB, JSON.stringify({ version: 2, pending: tagged }));
    kv.store.set(
      LANGUAGE_REGISTRY_KV_KEY,
      JSON.stringify({ version: 1, entries: {}, pending: { arb: [{ org: 'y', language: 'b' }] } })
    );
    await migrateLegacyRegistry(kv.asKV(), logger);
    expect(kv.rawPending().arb).toEqual([...tagged, { org: 'y', language: 'b' }]);
  });
});

describe('a transfer superseded after pointing stops before cleanup (Codex verification pass)', () => {
  it('never unpublishes the new owner of a later transfer', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    const outcome = transferRegistryKey({
      kv: kv.asKV(),
      key: 'arb',
      toOrg: 'other',
      toLanguage: 'msa',
      logger,
      onStep: (s) => {
        // A later transfer back to jordan took this one's cleanup on and finished.
        if (s !== 'unpublish_previous') return;
        rewriteArb((v) => {
          v.entry = { ...(v.entry as object), org: 'jordan', language: 'arabic' };
          delete v.pending;
        });
      },
    });
    await expect(outcome).rejects.toMatchObject({ detail: 'transfer_superseded' });
    expect(kv.languages('jordan').languages[0]?.published).toBe(true);
    expect(kv.registry().arb).toMatchObject({ org: 'jordan' });
  });
});

describe('a transfer whose key was re-pointed by a later one stops before cleanup (final Codex pass)', () => {
  it('never unpublishes the owner a later transfer pointed at, even while its tag is still recorded', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    const outcome = transferRegistryKey({
      kv: kv.asKV(),
      key: 'arb',
      toOrg: 'other',
      toLanguage: 'msa',
      logger,
      onStep: (s) => {
        // A later transfer back to jordan pointed the key but has not cleared pending yet.
        if (s !== 'unpublish_previous') return;
        rewriteArb((v) => {
          v.entry = { ...(v.entry as object), org: 'jordan', language: 'arabic' };
        });
      },
    });
    await expect(outcome).rejects.toMatchObject({ detail: 'transfer_superseded' });
    expect(kv.languages('jordan').languages[0]?.published).toBe(true);
    expect(kv.pending().arb).toContainEqual({ org: 'other', language: 'msa' });
  });
});

describe('clear_pending keeps cleanup once another transfer re-pointed the key', () => {
  it('stops with transfer_superseded and clears nothing', async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
    const outcome = transferRegistryKey({
      kv: kv.asKV(),
      key: 'arb',
      toOrg: 'other',
      toLanguage: 'msa',
      logger,
      onStep: (s) => {
        if (s !== 'clear_pending') return;
        rewriteArb((v) => {
          v.entry = { ...(v.entry as object), org: 'jordan', language: 'arabic' };
        });
      },
    });
    await expect(outcome).rejects.toMatchObject({ detail: 'transfer_superseded' });
    expect(kv.pending().arb).toEqual(
      expect.arrayContaining([
        { org: 'jordan', language: 'arabic' },
        { org: 'other', language: 'msa' },
      ])
    );
  });
});

describe('a later transfer that recorded intent takes this one over (George review, bench round 2)', () => {
  /** A later transfer t2 back to jordan absorbed t1's cleanup and (optionally) pointed the key. */
  const laterTransfer = (point: boolean) =>
    rewriteArb((v) => {
      v.pending = [
        ...(v.pending as []),
        { org: 'other', language: 'msa', transfer: 't2' },
        { org: 'jordan', language: 'arabic', transfer: 't2' },
      ];
      if (point) v.entry = { ...(v.entry as object), org: 'jordan', language: 'arabic' };
    });
  const run = (at: string, point: boolean) =>
    transferRegistryKey({
      kv: kv.asKV(),
      key: 'arb',
      toOrg: 'other',
      toLanguage: 'msa',
      transferId: 't1',
      logger,
      onStep: (s) => {
        if (s === at) laterTransfer(point);
      },
    });

  beforeEach(async () => {
    await save('jordan', arabic());
    kv.seed('other', arabic({ name: 'msa', published: false }));
  });

  it('at point_registry: never steals the key back, and leaves the later owner published', async () => {
    await expect(run('point_registry', true)).rejects.toMatchObject({
      detail: 'transfer_superseded',
    });
    expect(kv.registry().arb).toMatchObject({ org: 'jordan', language: 'arabic' });
    expect(kv.languages('jordan').languages[0]?.published).toBe(true);
    expect(kv.rawPending().arb).toContainEqual({
      org: 'jordan',
      language: 'arabic',
      transfer: 't2',
    });
  });

  it('at publish_target: publishes nothing', async () => {
    await expect(run('publish_target', false)).rejects.toMatchObject({
      detail: 'transfer_superseded',
    });
    expect(kv.languages('other').languages[0]?.published).toBe(false);
    expect(kv.registry().arb).toMatchObject({ org: 'jordan' });
  });
});
