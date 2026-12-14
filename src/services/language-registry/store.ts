/**
 * Global language registry storage (worker#487).
 *
 * One KV key in PROMPT_OVERRIDES, `__language_registry__`, maps a registry key
 * ("arb", or "ind-dcv" with a variant) to the one org language that owns it.
 * Org language lists live at `${org}:languages`, which always contain a colon,
 * so the registry key can never collide with an org's key.
 *
 * Reads on the WRITE path are strict: a KV error or a malformed value throws
 * `RegistryUnavailableError` and the route answers 503. Treating a failed read
 * as "empty" and writing it back would wipe every org's entries (the class of
 * bug behind worker#432). A missing key is not an error: it means no entries yet.
 */
import type { Language, OrgLanguages } from '../../types/languages.js';
import { languageRegistryKey } from '../../types/languages.js';

export const LANGUAGE_REGISTRY_KV_KEY = '__language_registry__';

export interface RegistryEntry {
  /** Owning org */
  org: string;
  /** That org's language slug */
  language: string;
  code: string;
  variant?: 'dcv';
  /** Copied from the language, for display and (later) `@name` lists */
  label?: string;
  updatedAt: string;
}

/** In memory, entries are a Map; on disk, a plain object. */
export interface LanguageRegistry {
  entries: Map<string, RegistryEntry>;
}

interface StoredRegistry {
  version: 1;
  entries: Record<string, RegistryEntry>;
}

/** A read the write path cannot safely continue without. */
export class RegistryUnavailableError extends Error {
  constructor(
    message: string,
    readonly detail: string
  ) {
    super(message);
    this.name = 'RegistryUnavailableError';
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Read and parse a KV JSON value; throws RegistryUnavailableError on any failure. */
async function readJsonStrict(kv: KVNamespace, key: string): Promise<unknown> {
  try {
    return await kv.get(key, 'json');
  } catch (error) {
    throw new RegistryUnavailableError(`Failed to read ${key}`, describe(error));
  }
}

function isStoredRegistry(value: unknown): value is StoredRegistry {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Partial<StoredRegistry>;
  return v.version === 1 && typeof v.entries === 'object' && v.entries !== null;
}

/** The registry, or an empty one when the key does not exist yet. */
export async function readRegistryStrict(kv: KVNamespace): Promise<LanguageRegistry> {
  const raw = await readJsonStrict(kv, LANGUAGE_REGISTRY_KV_KEY);
  if (raw === null) return { entries: new Map() };
  if (!isStoredRegistry(raw)) {
    throw new RegistryUnavailableError('Language registry is malformed', 'unexpected shape');
  }
  return { entries: new Map(Object.entries(raw.entries)) };
}

export async function writeRegistry(kv: KVNamespace, registry: LanguageRegistry): Promise<void> {
  const stored: StoredRegistry = { version: 1, entries: Object.fromEntries(registry.entries) };
  await kv.put(LANGUAGE_REGISTRY_KV_KEY, JSON.stringify(stored));
}

/** An org's languages, or an empty list when the org has none. */
export async function readOrgLanguagesStrict(kv: KVNamespace, org: string): Promise<OrgLanguages> {
  const raw = await readJsonStrict(kv, `${org}:languages`);
  if (raw === null) return { languages: [] };
  const value = raw as Partial<OrgLanguages>;
  if (!Array.isArray(value.languages)) {
    throw new RegistryUnavailableError(`Languages of ${org} are malformed`, 'unexpected shape');
  }
  return raw as OrgLanguages;
}

export async function writeOrgLanguages(
  kv: KVNamespace,
  org: string,
  orgLanguages: OrgLanguages
): Promise<void> {
  await kv.put(`${org}:languages`, JSON.stringify(orgLanguages));
}

/** The registry key a language holds: only a PUBLISHED language with a code holds one. */
export function heldKey(language: Language | undefined): string | null {
  if (!language || language.published !== true) return null;
  return languageRegistryKey(language);
}

/** True when `entry` still names a published language that holds `key`. */
export function entryIsLive(key: string, entry: RegistryEntry, owner: OrgLanguages): boolean {
  const language = owner.languages.find((l) => l.name === entry.language);
  return heldKey(language) === key;
}

/** The entry recording that `org`'s `language` holds its key. */
export function entryFor(org: string, language: Language, now: Date): RegistryEntry {
  return {
    org,
    language: language.name,
    code: language.code!,
    ...(language.variant ? { variant: language.variant } : {}),
    ...(language.label ? { label: language.label } : {}),
    updatedAt: now.toISOString(),
  };
}

/** True when `entry` points at `org`'s `language`. */
export function pointsAt(entry: RegistryEntry | undefined, org: string, language: string): boolean {
  return entry !== undefined && entry.org === org && entry.language === language;
}
