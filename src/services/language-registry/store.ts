/**
 * Global language registry storage (worker#487).
 *
 * One KV key in PROMPT_OVERRIDES, `__language_registry__`, maps a registry key
 * ("arb", or "ind-dcv" with a variant) to the one org language that owns it.
 * Org prompt overrides are stored in the same namespace under the bare org
 * id, so `__language_registry__` is a reserved org id: a middleware on
 * `/api/v1/admin/orgs/:org/*` refuses it before any route touches KV.
 *
 * Reads on the WRITE path are strict: a KV error or a malformed value throws
 * `RegistryUnavailableError` and the route answers 503. Treating a failed read
 * as "empty" and writing it back would wipe every org's entries (the class of
 * bug behind worker#432). A missing key is not an error: it means no entries yet.
 */
import type { Language, OrgLanguages } from '../../types/languages.js';
import { languageRegistryKey } from '../../types/languages.js';
import type { RequestLogger } from '../../utils/logger.js';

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

export interface RegistryOwner {
  org: string;
  language: string;
}

/** In memory, Maps; on disk, plain objects. */
export interface LanguageRegistry {
  entries: Map<string, RegistryEntry>;
  /**
   * Unfinished transfer cleanup per key: every copy a transfer touched, which
   * a later transfer of that key must leave unpublished (except its target).
   * Kept apart from `entries`, so a save, unpublish or delete of the owner
   * never drops it. A transfer writes it BEFORE publishing its target and
   * clears it once every copy is unpublished.
   */
  pending: Map<string, RegistryOwner[]>;
}

interface StoredRegistry {
  version: 1;
  entries: Record<string, RegistryEntry>;
  pending?: Record<string, RegistryOwner[]>;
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

function isOwnerList(value: unknown): value is RegistryOwner[] {
  return Array.isArray(value) && value.every(isOwner);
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
  return isOwner(value) && hasValidIdentity(key, value as unknown as Record<string, unknown>);
}

function isValidPending(value: unknown): boolean {
  if (value === undefined) return true;
  return isPlainObject(value) && Object.values(value).every(isOwnerList);
}

function isStoredRegistry(value: unknown): value is StoredRegistry {
  if (!isPlainObject(value) || value.version !== 1 || !isPlainObject(value.entries)) return false;
  const entriesOk = Object.entries(value.entries).every(([key, e]) => isValidEntry(key, e));
  return entriesOk && isValidPending(value.pending);
}

/** The registry, or an empty one when the key does not exist yet. */
export async function readRegistryStrict(kv: KVNamespace): Promise<LanguageRegistry> {
  const raw = await readJsonStrict(kv, LANGUAGE_REGISTRY_KV_KEY);
  if (raw === null) return { entries: new Map(), pending: new Map() };
  if (!isStoredRegistry(raw)) {
    throw new RegistryUnavailableError('Language registry is malformed', 'unexpected shape');
  }
  return {
    entries: new Map(Object.entries(raw.entries)),
    pending: new Map(Object.entries(raw.pending ?? {})),
  };
}

/** KV allows one write per second to a key; a faster one fails with 429. */
export const KV_RATE_LIMIT_RETRY_MS = 1100;
const KV_RATE_LIMIT_RETRIES = 3;

function isRateLimited(error: unknown): boolean {
  return /\b429\b|too many requests/i.test(describe(error));
}

/**
 * `kv.put` of the value `makeValue` builds, retried (after just over a second,
 * up to 3 times) when KV answers 429 for writing the same key too often.
 * `makeValue` runs again for EVERY attempt, so a caller that re-reads inside
 * it never re-sends a body from before the write that caused the 429. It may
 * return null to skip the write. Each retry is logged; any other error, or a
 * 429 after the last retry, is thrown.
 */
async function putWithRetry(
  kv: KVNamespace,
  key: string,
  makeValue: () => Promise<string | null>,
  logger: RequestLogger
): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const value = await makeValue();
    if (value === null) return false;
    try {
      await kv.put(key, value);
      return true;
    } catch (error) {
      if (!isRateLimited(error) || attempt >= KV_RATE_LIMIT_RETRIES) throw error;
      logger.warn('kv_write_rate_limited_retry', {
        key,
        attempt: attempt + 1,
        error: describe(error),
      });
      await new Promise((resolve) => setTimeout(resolve, KV_RATE_LIMIT_RETRY_MS));
    }
  }
}

export async function writeRegistry(
  kv: KVNamespace,
  registry: LanguageRegistry,
  logger: RequestLogger
): Promise<void> {
  const pending = [...registry.pending].filter(([, owners]) => owners.length > 0);
  const stored: StoredRegistry = {
    version: 1,
    entries: Object.fromEntries(registry.entries),
    ...(pending.length > 0 ? { pending: Object.fromEntries(pending) } : {}),
  };
  const body = JSON.stringify(stored);
  // The registry blob is the accepted last-write-wins case (#487 decision 1).
  await putWithRetry(kv, LANGUAGE_REGISTRY_KV_KEY, async () => body, logger);
}

const optional = (v: unknown, type: 'string' | 'boolean') => v === undefined || typeof v === type;

/**
 * A stored language whose fields have the types ownership decisions read: a
 * malformed `published` or `code` must fail closed, not read as "draft" and
 * let another org take the key.
 */
function isStoredLanguage(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const { name, document, label, published, code, variant } = value;
  if (typeof name !== 'string' || typeof document !== 'string') return false;
  // label: the language validator has always accepted null, so stored data may hold it.
  if (!(label === null || optional(label, 'string')) || !optional(published, 'boolean'))
    return false;
  return optional(code, 'string') && (variant === undefined || variant === 'dcv');
}

/** An org's languages, or an empty list when the org has none. */
export async function readOrgLanguagesStrict(kv: KVNamespace, org: string): Promise<OrgLanguages> {
  const raw = await readJsonStrict(kv, `${org}:languages`);
  if (raw === null) return { languages: [] };
  const value = raw as Partial<OrgLanguages>;
  const valid = Array.isArray(value.languages) && value.languages.every(isStoredLanguage);
  if (!valid) {
    throw new RegistryUnavailableError(`Languages of ${org} are malformed`, 'unexpected shape');
  }
  return raw as OrgLanguages;
}

export async function writeOrgLanguages(
  kv: KVNamespace,
  org: string,
  orgLanguages: OrgLanguages,
  logger: RequestLogger
): Promise<void> {
  const body = JSON.stringify(orgLanguages);
  await putWithRetry(kv, `${org}:languages`, async () => body, logger);
}

/**
 * Change an org's language list without writing back a stale copy: every
 * attempt, including each 429 retry, re-reads the list strictly and applies
 * `patch` to that fresh copy. `patch` returns false to skip the write (nothing
 * to change) and may throw to stop. Returns the list as written, or null when
 * nothing was written. An org list holds every language of the org, so a
 * write built from an older read would undo any admin save made since.
 */
export async function patchOrgLanguages(
  kv: KVNamespace,
  org: string,
  patch: (list: OrgLanguages) => boolean,
  logger: RequestLogger
): Promise<OrgLanguages | null> {
  let written: OrgLanguages | null = null;
  const makeValue = async () => {
    const list = await readOrgLanguagesStrict(kv, org);
    if (!patch(list)) return null;
    written = list;
    return JSON.stringify(list);
  };
  const wrote = await putWithRetry(kv, `${org}:languages`, makeValue, logger);
  return wrote ? written : null;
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
