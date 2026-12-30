/**
 * worker#487 PR B: chat resolution through the global language registry
 * (src/services/language-registry/resolve.ts), the classifier helper that
 * strips a registry-resolved token, and the pick-list prompt line.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  isRegistryKeyShape,
  matchRegistryName,
  parseRegistryPick,
  pickListBucket,
  registryPick,
  resolveRegistryKey,
  resolveRegistryToken,
} from '../../src/services/language-registry/resolve.js';
import type { RegistryEntry } from '../../src/services/language-registry/store.js';
import { classifyTriggers, dropUnmatchedTrigger } from '../../src/services/classifier/index.js';
import { buildSystemPrompt } from '../../src/services/claude/system-prompt.js';
import type { RequestLogger } from '../../src/utils/logger.js';
import { DEFAULT_PROMPT_VALUES } from '../../src/types/prompt-overrides.js';
import { buildToolCatalog } from '../../src/services/mcp/catalog.js';

/** The KV calls the resolver makes: get(json) and list(prefix) with metadata. */
class MemKV {
  readonly values = new Map<string, string>();
  readonly metadata = new Map<string, unknown>();
  failGet = false;
  async get(key: string): Promise<unknown> {
    if (this.failGet) throw new Error(`get ${key} failed`);
    const v = this.values.get(key);
    return v === undefined ? null : JSON.parse(v);
  }
  async list(opts: { prefix: string }) {
    const keys = [...this.values.keys()]
      .filter((k) => k.startsWith(opts.prefix))
      .sort()
      .map((name) => ({ name, metadata: this.metadata.get(name) }));
    return { keys, list_complete: true, cursor: '' };
  }
  asKV(): KVNamespace {
    return this as unknown as KVNamespace;
  }
}

const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as RequestLogger;

function entry(org: string, language: string, code: string, label?: string): RegistryEntry {
  return { org, language, code, ...(label ? { label } : {}), updatedAt: '2026-12-25T00:00:00Z' };
}

/** Seed a registry key (value + metadata) and the owner's published language. */
function own(kv: MemKV, key: string, e: RegistryEntry, lang: Record<string, unknown> = {}) {
  kv.values.set(`__language_registry__:${key}`, JSON.stringify({ version: 2, entry: e }));
  kv.metadata.set(`__language_registry__:${key}`, e);
  const listKey = `${e.org}:languages`;
  const list = kv.values.has(listKey)
    ? (JSON.parse(kv.values.get(listKey) as string) as { languages: unknown[] })
    : { languages: [] };
  list.languages.push({
    name: e.language,
    ...(e.label ? { label: e.label } : {}),
    document: `DOC ${e.org}/${e.language}`,
    published: true,
    code: e.code,
    ...(e.variant ? { variant: e.variant } : {}),
    ...lang,
  });
  kv.values.set(listKey, JSON.stringify(list));
}

describe('registry key shape and saved picks', () => {
  it('accepts three-letter codes, with or without -dcv, case-insensitively', () => {
    expect(['arb', 'ind-dcv', 'ARB'].map(isRegistryKeyShape)).toEqual([true, true, true]);
    expect(['ar', 'arab', 'ind-xyz', 'arabic', ''].map(isRegistryKeyShape)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it('round-trips iso:<key>, and leaves bare slugs alone', () => {
    expect(registryPick('arb')).toBe('iso:arb');
    expect(parseRegistryPick('iso:ind-dcv')).toBe('ind-dcv');
    expect(parseRegistryPick('arabic')).toBeUndefined();
    expect(parseRegistryPick('iso:arabic')).toBeUndefined();
    expect(parseRegistryPick(undefined)).toBeUndefined();
  });
});

describe('matchRegistryName', () => {
  const entries = new Map<string, RegistryEntry>([
    ['arb', entry('jordan', 'arabic', 'arb', 'Standard Arabic')],
    ['apc', entry('levant', 'levantine', 'apc', 'Levantine Arabic')],
    ['swh', entry('kenya', 'swahili', 'swh', 'Kiswahili')],
  ]);

  it('matches a word of the label exactly, across orgs, sorted by key', () => {
    expect(matchRegistryName('arabic', entries).map((c) => c.key)).toEqual(['apc', 'arb']);
  });

  it('prefers exact matches over prefixes', () => {
    expect(matchRegistryName('swahili', entries).map((c) => c.key)).toEqual(['swh']);
  });

  it('falls back to a prefix of the slug or a label word', () => {
    expect(matchRegistryName('levan', entries).map((c) => c.key)).toEqual(['apc']);
    expect(matchRegistryName('kisw', entries).map((c) => c.key)).toEqual(['swh']);
  });

  it('returns nothing for an unrelated name', () => {
    expect(matchRegistryName('french', entries)).toEqual([]);
  });
});

describe('resolveRegistryToken: codes and names', () => {
  it('resolves a code to the owner’s published document', async () => {
    const kv = new MemKV();
    own(kv, 'arb', entry('jordan', 'arabic', 'arb', 'Standard Arabic'));
    expect(await resolveRegistryToken(kv.asKV(), 'ARB', logger)).toEqual({
      kind: 'resolved',
      match: {
        key: 'arb',
        org: 'jordan',
        language: 'arabic',
        label: 'Standard Arabic',
        document: 'DOC jordan/arabic',
      },
    });
  });

  it('resolves a variant key', async () => {
    const kv = new MemKV();
    own(kv, 'ind-dcv', { ...entry('indo', 'indo-dcv', 'ind'), variant: 'dcv' });
    const out = await resolveRegistryToken(kv.asKV(), 'ind-dcv', logger);
    expect(out).toMatchObject({ kind: 'resolved', match: { key: 'ind-dcv', org: 'indo' } });
  });

  it('resolves a name with one match, and lists several', async () => {
    const kv = new MemKV();
    own(kv, 'arb', entry('jordan', 'arabic', 'arb', 'Standard Arabic'));
    own(kv, 'swh', entry('kenya', 'swahili', 'swh', 'Kiswahili'));
    expect(await resolveRegistryToken(kv.asKV(), 'swahili', logger)).toMatchObject({
      kind: 'resolved',
      match: { key: 'swh' },
    });
    own(kv, 'apc', entry('levant', 'levantine', 'apc', 'Levantine Arabic'));
    expect(await resolveRegistryToken(kv.asKV(), 'arabic', logger)).toEqual({
      kind: 'choices',
      candidates: [
        { key: 'apc', org: 'levant', language: 'levantine', label: 'Levantine Arabic' },
        { key: 'arb', org: 'jordan', language: 'arabic', label: 'Standard Arabic' },
      ],
    });
  });
});

describe('resolveRegistryToken: fallbacks', () => {
  it('resolves a key-shaped token by key only, never as a name (Codex review)', async () => {
    const kv = new MemKV();
    // `@ewe` is shaped like a code; no one owns `ewe`, but a language labelled Ewe has code gej.
    own(kv, 'gej', entry('ghana', 'gen-ewe', 'gej', 'Ewe'));
    expect(await resolveRegistryToken(kv.asKV(), 'ewe', logger)).toEqual({ kind: 'none' });
    expect(await resolveRegistryToken(kv.asKV(), 'zzz', logger)).toEqual({ kind: 'none' });
    // The same language is still found by a name that is not code-shaped.
    expect(await resolveRegistryToken(kv.asKV(), 'gen-ewe', logger)).toMatchObject({
      kind: 'resolved',
      match: { key: 'gej' },
    });
  });
});

describe('resolveRegistryKey: stale entries and failures', () => {
  it.each([
    ['unpublished', { published: false }],
    ['code_changed', { code: 'apc' }],
  ])('ignores a stale entry (%s)', async (reason, change) => {
    const kv = new MemKV();
    own(kv, 'arb', entry('jordan', 'arabic', 'arb'), change);
    expect(await resolveRegistryKey(kv.asKV(), 'arb', logger)).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      'language_registry_stale_entry',
      expect.objectContaining({ key: 'arb', reason })
    );
  });

  it('ignores an entry whose owner language is gone', async () => {
    const kv = new MemKV();
    own(kv, 'arb', entry('jordan', 'arabic', 'arb'));
    kv.values.set('jordan:languages', JSON.stringify({ languages: [] }));
    expect(await resolveRegistryKey(kv.asKV(), 'arb', logger)).toBeNull();
  });

  it('confirms a single name match with a strict read before serving it', async () => {
    const kv = new MemKV();
    own(kv, 'swh', entry('kenya', 'swahili', 'swh', 'Kiswahili'));
    // The list still shows the entry (eventually consistent), but the key itself is gone.
    kv.values.delete('__language_registry__:swh');
    kv.values.set('__language_registry__:swh', JSON.stringify({ version: 2, pending: [] }));
    expect(await resolveRegistryToken(kv.asKV(), 'swahili', logger)).toEqual({ kind: 'none' });
  });

  it('throws on a KV failure so the caller can fall back', async () => {
    const kv = new MemKV();
    own(kv, 'arb', entry('jordan', 'arabic', 'arb'));
    kv.failGet = true;
    await expect(resolveRegistryToken(kv.asKV(), 'arb', logger)).rejects.toThrow();
  });
});

describe('dropUnmatchedTrigger', () => {
  const ctx = { availableModes: [], availableLanguages: [{ name: 'english' }] };

  it('strips the resolved token like a classifier match, keeping the rest', () => {
    const c = classifyTriggers('@team @arb please help', ctx);
    expect(c.strippedMessage).toBe('@team @arb please help');
    const out = dropUnmatchedTrigger(c, 1);
    expect(out.strippedMessage).toBe('@team please help');
    expect(out.unmatchedTriggers.map((t) => t.rawToken)).toEqual(['team']);
  });

  it('leaves an empty message for a token-only turn', () => {
    const c = classifyTriggers('@arb', ctx);
    expect(dropUnmatchedTrigger(c, 0).strippedMessage).toBe('');
  });

  it('keeps a matched token stripped and an unmatched mode token in place', () => {
    const c = classifyTriggers('@english #nomode @arb hi', ctx);
    const out = dropUnmatchedTrigger(c, 1);
    expect(out.strippedMessage).toBe('#nomode hi');
    expect(out.languageName).toBe('english');
  });

  it('returns the result unchanged for an out-of-range index', () => {
    const c = classifyTriggers('@arb hi', ctx);
    expect(dropUnmatchedTrigger(c, 3)).toBe(c);
    expect(dropUnmatchedTrigger(c, -1)).toBe(c);
  });
});

describe('the pick list in the system prompt', () => {
  it('lists every registry choice with its code and owner, and asks the user to pick', () => {
    const prompt = buildSystemPrompt(
      buildToolCatalog([], []),
      { response_language: 'en', first_interaction: false },
      [],
      DEFAULT_PROMPT_VALUES,
      {
        unmatchedTriggers: [
          {
            kind: 'language',
            rawToken: 'arabic',
            availableOptions: [{ name: 'english' }],
            registryCandidates: [
              { key: 'apc', org: 'levant', language: 'levantine', label: 'Levantine Arabic' },
              { key: 'arb', org: 'jordan', language: 'arabic' },
            ],
          },
        ],
      }
    );
    expect(prompt).toContain('"@arabic" matches several published languages');
    expect(prompt).toContain('`@apc` Levantine Arabic (levant)');
    expect(prompt).toContain('`@arb` arabic (jordan)');
    expect(prompt).toContain('No language was switched');
    expect(prompt).not.toContain('Unrecognized @language: "arabic"');
  });
});

describe('pickListBucket (worker#542)', () => {
  it('buckets a pick list by size', () => {
    expect([2, 3, 5, 6, 40].map(pickListBucket)).toEqual(['2', '3-5', '3-5', '6+', '6+']);
  });
});
