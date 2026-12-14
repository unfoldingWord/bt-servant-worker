/**
 * worker#487: language `code` / `variant` fields — validation, the ISO list,
 * and carry-through on saves (the `mergeExistingLanguage` trap: a
 * document-only save must never drop the code).
 */
import { describe, it, expect } from 'vitest';
import { upsertLanguage } from '../../src/index.js';
import {
  languageRegistryKey,
  resolveLanguageIdentity,
  validateLanguage,
} from '../../src/types/languages.js';
import {
  isIndividualLanguageCode,
  languageCodeName,
  listLanguageCodes,
} from '../../src/utils/language-codes.js';

describe('ISO 639-3 list (individual languages only)', () => {
  it('accepts individual languages', () => {
    expect(isIndividualLanguageCode('arb')).toBe(true);
    expect(isIndividualLanguageCode('apc')).toBe(true);
    expect(isIndividualLanguageCode('swh')).toBe(true);
    expect(languageCodeName('arb')).toBe('Standard Arabic');
  });

  it('rejects macrolanguages, special codes and junk', () => {
    expect(isIndividualLanguageCode('ara')).toBe(false); // macrolanguage
    expect(isIndividualLanguageCode('swa')).toBe(false); // macrolanguage
    expect(isIndividualLanguageCode('und')).toBe(false); // special
    expect(isIndividualLanguageCode('ar')).toBe(false);
    expect(isIndividualLanguageCode('ARB')).toBe(false);
  });

  it('lists every code with its name and the source date', () => {
    const { sourceDate, codes } = listLanguageCodes();
    expect(sourceDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(codes.length).toBeGreaterThan(7000);
    expect(codes).toContainEqual({ code: 'arb', name: 'Standard Arabic' });
  });
});

describe('validateLanguage: code and variant', () => {
  const base = { name: 'arabic', document: '# doc' };

  it('accepts a valid code, a variant, and null to clear', () => {
    expect(validateLanguage({ ...base, code: 'arb' })).toBeNull();
    expect(validateLanguage({ ...base, code: 'ind', variant: 'dcv' })).toBeNull();
    expect(validateLanguage({ ...base, code: null, variant: null })).toBeNull();
  });

  it('rejects a macrolanguage code, a non-string code and an unknown variant', () => {
    expect(validateLanguage({ ...base, code: 'ara' })).toContain('not an individual ISO 639-3');
    expect(validateLanguage({ ...base, code: 7 })).toContain('must be a string');
    expect(validateLanguage({ ...base, code: 'arb', variant: 'xyz' })).toContain('"dcv"');
  });
});

describe('resolveLanguageIdentity', () => {
  const stored = { name: 'indo', document: 'd', code: 'ind', variant: 'dcv' as const };

  it('keeps the stored code and variant when the body omits them', () => {
    expect(resolveLanguageIdentity(stored, { document: 'new' })).toEqual({
      ok: true,
      identity: { code: 'ind', variant: 'dcv' },
    });
  });

  it('clears with null, and clearing the code clears the variant', () => {
    expect(resolveLanguageIdentity(stored, { variant: null })).toEqual({
      ok: true,
      identity: { code: 'ind' },
    });
    expect(resolveLanguageIdentity(stored, { code: null })).toEqual({ ok: true, identity: {} });
  });

  it('refuses a variant without a code', () => {
    const result = resolveLanguageIdentity(undefined, { variant: 'dcv' });
    expect(result.ok).toBe(false);
  });

  it('builds registry keys', () => {
    expect(languageRegistryKey({ code: 'arb' })).toBe('arb');
    expect(languageRegistryKey({ code: 'ind', variant: 'dcv' })).toBe('ind-dcv');
    expect(languageRegistryKey({})).toBeNull();
  });
});

describe('upsertLanguage carries code and variant', () => {
  it('a document-only save keeps the stored code', () => {
    const orgLanguages = {
      languages: [{ name: 'arabic', document: 'old', code: 'arb', published: true }],
    };
    const result = upsertLanguage(orgLanguages, { name: 'arabic', document: 'new' }, 'o');
    expect(result.ok && result.savedLanguage).toEqual({
      name: 'arabic',
      document: 'new',
      code: 'arb',
      published: true,
    });
  });

  it('a new language stores its code and drops null fields', () => {
    const orgLanguages = { languages: [] };
    const input = { name: 'arabic', document: 'd', code: 'arb', variant: null };
    const result = upsertLanguage(orgLanguages, input as never, 'o');
    expect(result.ok && result.savedLanguage).toEqual({
      name: 'arabic',
      document: 'd',
      code: 'arb',
    });
  });

  it('refuses a variant with no code', () => {
    const result = upsertLanguage(
      { languages: [] },
      {
        name: 'x',
        document: 'd',
        variant: 'dcv',
      } as never,
      'o'
    );
    expect(result.ok).toBe(false);
  });
});
