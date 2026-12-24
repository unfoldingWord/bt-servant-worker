/**
 * Global language registry storage (worker#487).
 *
 * One KV value per registry key ("arb", or "ind-dcv" with a variant) in
 * PROMPT_OVERRIDES, under `__language_registry__:<key>`. Each value holds the
 * one org language that owns the key and the key's unfinished-transfer
 * cleanup list, so a write to one key can never undo a write to another. The
 * owner is also stored as the value's KV metadata, so the registry can be
 * listed with one `list` call (eventually consistent, about 60 s).
 *
 * Org prompt overrides are stored in the same namespace under the bare org
 * id, so `__`-prefixed org ids are reserved: a middleware on
 * `/api/v1/admin/orgs/:org/*` refuses them before any route touches KV.
 *
 * The first version kept the whole registry in one value under
 * `__language_registry__` (no colon). Only staging ever had it; until
 * `migrateLegacyRegistry` has split it, registry writes are refused
 * (`RegistryNotMigratedError`) so no key lives in both places.
 *
 * Reads on the WRITE path are strict: a KV error or a malformed value throws
 * `RegistryUnavailableError` and the route answers 503. Treating a failed read
 * as "empty" and writing it back would wipe every org's entries (the class of
 * bug behind worker#432). A missing key is not an error: it means no entries yet.
 */
import type { Language, OrgLanguages } from '../../types/languages.js';
import { languageRegistryKey } from '../../types/languages.js';
import type { RequestLogger } from '../../utils/logger.js';

/** The legacy single-value registry key; see `migrateLegacyRegistry`. */
export const LANGUAGE_REGISTRY_KV_KEY = '__language_registry__';

/** Prefix of the per-key registry values. */
export const REGISTRY_KEY_PREFIX = `${LANGUAGE_REGISTRY_KV_KEY}:`;

/** The KV key that stores registry key `key` ("arb" → "__language_registry__:arb"). */
export function registryKvKey(key: string): string {
  return `${REGISTRY_KEY_PREFIX}${key}`;
}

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

/**
 * A copy an unfinished transfer must unpublish, tagged with the transfer that
 * recorded it, so a finishing transfer clears only the cleanup it took on and
 * never another transfer's. Untagged (migrated) entries count as tag "".
 */
export interface PendingOwner extends RegistryOwner {
  transfer?: string;
}

/** One registry key's stored state: its owner, and any unfinished transfer cleanup. */
export interface CodeRecord {
  entry?: RegistryEntry;
  /** Every copy an unfinished transfer touched (see LanguageRegistry.pending). */
  pending: PendingOwner[];
}

interface StoredCode {
  version: 2;
  entry?: RegistryEntry;
  pending?: PendingOwner[];
}

/** The legacy single value, read only by the migration. */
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

/** The legacy single-value registry still exists; writes wait for the migration. */
export class RegistryNotMigratedError extends RegistryUnavailableError {
  constructor() {
    super('The language registry has not been migrated to one value per code yet', 'not_migrated');
    this.name = 'RegistryNotMigratedError';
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

function isPendingList(value: unknown): value is PendingOwner[] {
  return (
    isOwnerList(value) &&
    value.every((o) => {
      const { transfer } = o as PendingOwner;
      return transfer === undefined || typeof transfer === 'string';
    })
  );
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

function isStoredCode(key: string, value: unknown): value is StoredCode {
  if (!isPlainObject(value) || value.version !== 2) return false;
  if (value.entry !== undefined && !isValidEntry(key, value.entry)) return false;
  return value.pending === undefined || isPendingList(value.pending);
}

/** The legacy single-value registry, or null once it is gone. Strict, like every write-path read. */
export async function readLegacyRegistryStrict(kv: KVNamespace): Promise<LanguageRegistry | null> {
  const raw = await readJsonStrict(kv, LANGUAGE_REGISTRY_KV_KEY);
  if (raw === null) return null;
  if (!isStoredRegistry(raw)) {
    throw new RegistryUnavailableError('Legacy language registry is malformed', 'unexpected shape');
  }
  return {
    entries: new Map(Object.entries(raw.entries)),
    pending: new Map(Object.entries(raw.pending ?? {})),
  };
}

/** One key's record, or an empty one when nothing holds the key. */
export async function readCodeStrict(kv: KVNamespace, key: string): Promise<CodeRecord> {
  const raw = await readJsonStrict(kv, registryKvKey(key));
  if (raw === null) return { pending: [] };
  if (!isStoredCode(key, raw)) {
    throw new RegistryUnavailableError(`Registry key ${key} is malformed`, 'unexpected shape');
  }
  return { ...(raw.entry ? { entry: raw.entry } : {}), pending: raw.pending ?? [] };
}

/**
 * Refuse registry writes while the legacy single value still exists, so a key
 * never has an owner in both places. One strict read; a failed read refuses too.
 */
export async function assertRegistryMigrated(kv: KVNamespace): Promise<void> {
  if ((await readJsonStrict(kv, LANGUAGE_REGISTRY_KV_KEY)) !== null) {
    throw new RegistryNotMigratedError();
  }
}

/** Every registry KV key name (`__language_registry__:<key>`), paged through `list`. */
async function listRegistryKeys(kv: KVNamespace): Promise<{ name: string; metadata?: unknown }[]> {
  const keys: { name: string; metadata?: unknown }[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: REGISTRY_KEY_PREFIX, ...(cursor ? { cursor } : {}) });
    keys.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}

/**
 * Every registry entry, from one paged `list` and its metadata (no per-key
 * reads). KV list is eventually consistent, so an entry can be up to about
 * 60 s behind a write: fine for display and chat lookup, never used to decide
 * ownership (the write path reads the one key strictly). Keys with only
 * transfer cleanup carry no metadata and are skipped; malformed metadata is
 * logged and skipped.
 */
export async function listRegistry(
  kv: KVNamespace,
  logger: RequestLogger
): Promise<Map<string, RegistryEntry>> {
  const entries = new Map<string, RegistryEntry>();
  for (const { name, metadata } of await listRegistryKeys(kv)) {
    if (metadata === undefined || metadata === null) continue;
    const key = name.slice(REGISTRY_KEY_PREFIX.length);
    if (isValidEntry(key, metadata)) entries.set(key, metadata);
    else logger.warn('language_registry_bad_metadata', { kv_key: name });
  }
  return entries;
}

/**
 * The whole registry, every key read strictly (N reads; the check report
 * only). A failed or malformed read throws: a partial report would hide problems.
 */
export async function listRegistryStrict(kv: KVNamespace): Promise<LanguageRegistry> {
  const registry: LanguageRegistry = { entries: new Map(), pending: new Map() };
  for (const { name } of await listRegistryKeys(kv)) {
    const key = name.slice(REGISTRY_KEY_PREFIX.length);
    const record = await readCodeStrict(kv, key);
    if (record.entry) registry.entries.set(key, record.entry);
    if (record.pending.length > 0) registry.pending.set(key, record.pending);
  }
  return registry;
}

/** KV allows one write per second to a key; a faster one fails with 429. */
export const KV_RATE_LIMIT_RETRY_MS = 1100;
const KV_RATE_LIMIT_RETRIES = 3;

function isRateLimited(error: unknown): boolean {
  return /\b429\b|too many requests/i.test(describe(error));
}

/** A write to one KV key: a put (with optional metadata) or a delete. */
type KvWrite = { value: string; metadata?: RegistryEntry } | { delete: true };

/**
 * The write `makeWrite` builds, retried (after just over a second, up to 3
 * times) when KV answers 429 for writing the same key too often. `makeWrite`
 * runs again for EVERY attempt, so a caller that re-reads inside it never
 * re-sends a body from before the write that caused the 429. It may return
 * null to skip the write. Each retry is logged; any other error, or a 429
 * after the last retry, is thrown.
 */
async function writeWithRetry(
  kv: KVNamespace,
  key: string,
  makeWrite: () => Promise<KvWrite | null>,
  logger: RequestLogger
): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const write = await makeWrite();
    if (write === null) return false;
    try {
      if ('delete' in write) await kv.delete(key);
      else if (write.metadata) await kv.put(key, write.value, { metadata: write.metadata });
      else await kv.put(key, write.value);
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

/** How a record is stored: deleted when it holds nothing, so `list` shows only live keys. */
function codeWrite(record: CodeRecord): KvWrite {
  if (!record.entry && record.pending.length === 0) return { delete: true };
  const stored: StoredCode = {
    version: 2,
    ...(record.entry ? { entry: record.entry } : {}),
    ...(record.pending.length > 0 ? { pending: record.pending } : {}),
  };
  return {
    value: JSON.stringify(stored),
    ...(record.entry ? { metadata: record.entry } : {}),
  };
}

/**
 * Change ONE registry key without writing back a stale copy: every attempt,
 * including each 429 retry, re-reads the key strictly and applies `patch` to
 * that fresh record. `patch` returns false to skip the write and may throw to
 * stop. A record left with no entry and no pending cleanup is deleted.
 * Returns the record as written, or null when nothing was written. Only this
 * key is written, so a change to one code can never undo a change to another;
 * two writers of the SAME key within KV's propagation window remain last
 * write wins (the 409 and the check report cover that).
 */
export async function patchCode(
  kv: KVNamespace,
  key: string,
  patch: (record: CodeRecord) => boolean | Promise<boolean>,
  logger: RequestLogger
): Promise<CodeRecord | null> {
  let written: CodeRecord | null = null;
  const makeWrite = async () => {
    const record = await readCodeStrict(kv, key);
    if (!(await patch(record))) return null;
    written = record;
    return codeWrite(record);
  };
  const wrote = await writeWithRetry(kv, registryKvKey(key), makeWrite, logger);
  return wrote ? written : null;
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
  const makeWrite = async () => {
    const list = await readOrgLanguagesStrict(kv, org);
    if (!patch(list)) return null;
    written = list;
    return { value: JSON.stringify(list) };
  };
  const wrote = await writeWithRetry(kv, `${org}:languages`, makeWrite, logger);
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
