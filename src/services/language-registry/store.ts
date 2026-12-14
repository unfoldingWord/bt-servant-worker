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
  /**
   * Set by a transfer: copies the key was taken from that must end up
   * unpublished. Kept through ordinary saves and added to by later transfers,
   * so a failed cleanup is always finished by the next transfer run.
   */
  transferred_from?: RegistryOwner[];
}

export interface RegistryOwner {
  org: string;
  language: string;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOwner(value: unknown): value is RegistryOwner {
  return (
    isPlainObject(value) && typeof value.org === 'string' && typeof value.language === 'string'
  );
}

function isValidTransferredFrom(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every(isOwner));
}

/** The identity and timestamp fields of an entry, checked against its key. */
function hasValidIdentity(key: string, value: Record<string, unknown>): boolean {
  const { code, variant, updatedAt } = value;
  if (typeof code !== 'string' || (variant !== undefined && variant !== 'dcv')) return false;
  if (typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))) return false;
  return languageRegistryKey({ code, ...(variant === 'dcv' ? { variant } : {}) }) === key;
}

/** An entry with its ownership fields, stored under the key its identity gives. */
function isValidEntry(key: string, value: unknown): value is RegistryEntry {
  if (!isOwner(value)) return false;
  const entry = value as unknown as Record<string, unknown>;
  return hasValidIdentity(key, entry) && isValidTransferredFrom(entry.transferred_from);
}

function isStoredRegistry(value: unknown): value is StoredRegistry {
  if (!isPlainObject(value) || value.version !== 1 || !isPlainObject(value.entries)) return false;
  return Object.entries(value.entries).every(([key, entry]) => isValidEntry(key, entry));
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
  const valid =
    Array.isArray(value.languages) &&
    value.languages.every((l) => isPlainObject(l) && typeof l.name === 'string');
  if (!valid) {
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

/**
 * A claim younger than this is treated as live whatever the owner's list
 * says: its publish may still be writing that list, or KV (eventually
 * consistent, about 60 s) may not show it here yet.
 */
export const CLAIM_GRACE_MS = 2 * 60 * 1000;

/** True when `entry` still names a published language that holds `key`. */
export function entryIsLive(key: string, entry: RegistryEntry, owner: OrgLanguages): boolean {
  const language = owner.languages.find((l) => l.name === entry.language);
  return heldKey(language) === key;
}

/** True when `entry` was written within the grace period. */
export function entryIsFresh(entry: RegistryEntry, now: Date): boolean {
  const written = Date.parse(entry.updatedAt);
  return Number.isFinite(written) && now.getTime() - written < CLAIM_GRACE_MS;
}

/**
 * The entry recording that `org`'s `language` holds its key. Pending
 * transfer cleanup (`transferred_from`) is carried over, minus the new owner.
 */
export function entryFor(
  org: string,
  language: Language,
  now: Date,
  pending: RegistryOwner[] = []
): RegistryEntry {
  const transferredFrom = pending.filter((o) => !(o.org === org && o.language === language.name));
  return {
    org,
    language: language.name,
    code: language.code!,
    ...(language.variant ? { variant: language.variant } : {}),
    ...(language.label ? { label: language.label } : {}),
    updatedAt: now.toISOString(),
    ...(transferredFrom.length > 0 ? { transferred_from: transferredFrom } : {}),
  };
}

/** True when `entry` points at `org`'s `language`. */
export function pointsAt(entry: RegistryEntry | undefined, org: string, language: string): boolean {
  return entry !== undefined && entry.org === org && entry.language === language;
}
