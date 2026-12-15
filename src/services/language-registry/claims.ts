/**
 * Registry writes for the language admin routes (worker#487).
 *
 * Write order keeps the worst leftover harmless:
 * - Save: claim the new key first, then write the org's list, then release an
 *   old key the language no longer holds. If the list write fails, the new
 *   claim is released again. A leftover is always an entry pointing at a draft
 *   or at nothing (a "stale" entry), never a published language that is
 *   missing from the registry.
 * - Delete: write the org's list first, then release the key.
 *
 * Stale entries heal themselves: a publish that finds the key held by an entry
 * whose target is no longer a published language with that key takes it over
 * and logs `language_registry_stale_claim`.
 *
 * KV has no transactions, so two publishes within KV's propagation window can
 * still race (last write wins). The super-admin check report makes that
 * visible instead of silent.
 */
import type { Language, OrgLanguages } from '../../types/languages.js';
import type { RequestLogger } from '../../utils/logger.js';
import { languageCodeName } from '../../utils/language-codes.js';
import {
  entryFor,
  entryIsFresh,
  entryIsLive,
  heldKey,
  LanguageRegistry,
  pointsAt,
  readOrgLanguagesStrict,
  readRegistryStrict,
  RegistryEntry,
  RegistryUnavailableError,
  patchOrgLanguages,
  writeRegistry,
} from './store.js';

/**
 * The 409 body when another language already holds the key
 * (`language_code_owned`), or a transfer of the key is unfinished
 * (`language_transfer_unfinished`; owner fields name the last owner it touched).
 */
export interface CodeOwnedConflict {
  code: 'language_code_owned' | 'language_transfer_unfinished';
  error: string;
  owner_org: string;
  owner_language: string;
}

export type SaveOutcome = { ok: true } | { ok: false; conflict: CodeOwnedConflict };

interface SaveInput {
  kv: KVNamespace;
  org: string;
  /** The org's list with the save already applied */
  orgLanguages: OrgLanguages;
  /** The language as stored before this save (undefined when new) */
  before: Language | undefined;
  /** The language as this save stores it */
  after: Language;
  logger: RequestLogger;
  now?: Date;
}

function conflictFor(key: string, owner: { org: string; language: Language }): CodeOwnedConflict {
  const name = owner.language.label ?? languageCodeName(owner.language.code ?? '') ?? key;
  return {
    code: 'language_code_owned',
    error: `${name} (${key}) is already published by ${owner.org}. Ask a super admin to transfer it if this org should own it.`,
    owner_org: owner.org,
    owner_language: owner.language.name,
  };
}

/** The owner's language as the 409 names it (from the registry when the list lags). */
function shownOwner(entry: RegistryEntry, owner: OrgLanguages): Language {
  const label = entry.label ?? owner.languages.find((l) => l.name === entry.language)?.label;
  return { name: entry.language, document: '', code: entry.code, ...(label ? { label } : {}) };
}

/** Another language in the SAME org that already holds `key`. */
function sameOrgHolder(input: SaveInput, key: string): Language | undefined {
  return input.orgLanguages.languages.find(
    (l) => l.name !== input.after.name && heldKey(l) === key
  );
}

/**
 * The conflict blocking a claim on `key`, or null. Reads the current owner's
 * list to tell a live claim from a stale one.
 */
async function findConflict(
  input: SaveInput,
  key: string,
  entry: RegistryEntry | undefined
): Promise<CodeOwnedConflict | null> {
  const sibling = sameOrgHolder(input, key);
  if (sibling) return conflictFor(key, { org: input.org, language: sibling });
  if (!entry || pointsAt(entry, input.org, input.after.name)) return null;
  const owner =
    entry.org === input.org
      ? input.orgLanguages
      : await readOrgLanguagesStrict(input.kv, entry.org);
  if (entryIsLive(key, entry, owner) || entryIsFresh(entry, input.now ?? new Date())) {
    return conflictFor(key, { org: entry.org, language: shownOwner(entry, owner) });
  }
  input.logger.warn('language_registry_stale_claim', {
    key,
    stale_org: entry.org,
    stale_language: entry.language,
    new_org: input.org,
    new_language: input.after.name,
  });
  return null;
}

/**
 * While a transfer of `key` has cleanup left (`registry.pending`), only the
 * language the registry names may save as a holder of the key. Anyone else's
 * publish would add a copy the transfer does not know about, so it is refused
 * until a super admin re-runs the transfer.
 */
function unfinishedTransfer(
  input: SaveInput,
  key: string,
  registry: LanguageRegistry
): CodeOwnedConflict | null {
  const pending = registry.pending.get(key);
  if (!pending || pending.length === 0) return null;
  if (pointsAt(registry.entries.get(key), input.org, input.after.name)) return null;
  const last = pending.at(-1)!;
  return {
    code: 'language_transfer_unfinished',
    error: `A transfer of ${key} is unfinished. Ask a super admin to run the transfer again before publishing it.`,
    owner_org: last.org,
    owner_language: last.language,
  };
}

/**
 * True when the stored entry already says exactly what this save would write.
 * A publish (the language did not hold the key before this save) always
 * rewrites, so the claim's `updatedAt` is fresh and the grace period covers
 * the list write that follows.
 */
function entryCurrent(entry: RegistryEntry | undefined, input: SaveInput, key: string): boolean {
  if (heldKey(input.before) !== key) return false;
  return pointsAt(entry, input.org, input.after.name) && entry?.label === input.after.label;
}

/**
 * Claim `key` for the saved language. Returns whether this call newly took
 * the key (so a failed list write knows to give it back), or the conflict.
 */
async function claimKey(
  input: SaveInput,
  registry: LanguageRegistry,
  key: string
): Promise<{ claimed: boolean } | { conflict: CodeOwnedConflict }> {
  const entry = registry.entries.get(key);
  const conflict =
    unfinishedTransfer(input, key, registry) ?? (await findConflict(input, key, entry));
  if (conflict) return { conflict };
  if (entryCurrent(entry, input, key)) return { claimed: false };
  const wasOurs = pointsAt(entry, input.org, input.after.name);
  const now = input.now ?? new Date();
  registry.entries.set(key, entryFor(input.org, input.after, now));
  await writeRegistry(input.kv, registry, input.logger);
  return { claimed: !wasOurs };
}

/**
 * Remove `key` if it still points at `org`'s `language`. Re-reads the registry
 * first. Failures are logged, not thrown: a leftover entry is stale and heals
 * on the next publish of that key.
 */
export async function releaseKey(
  kv: KVNamespace,
  key: string,
  org: string,
  language: string,
  logger: RequestLogger
): Promise<void> {
  try {
    const registry = await readRegistryStrict(kv);
    if (!pointsAt(registry.entries.get(key), org, language)) return;
    registry.entries.delete(key);
    await writeRegistry(kv, registry, logger);
    logger.log('language_registry_released', { key, org, language });
  } catch (error) {
    logger.warn('language_registry_release_failed', {
      key,
      org,
      language,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * The fresh row with only this save's changes applied: `document` always;
 * `label`, `published`, `code` and `variant` only where this save changed
 * them (they differ from `before`). Cleared fields are dropped.
 */
function applySave(fresh: Language, input: SaveInput): Language {
  const a = input.after;
  const b: Partial<Language> = input.before ?? {};
  const merged = {
    ...fresh,
    document: a.document,
    ...(a.label !== b.label ? { label: a.label } : {}),
    ...(a.published !== b.published ? { published: a.published } : {}),
    ...(a.code !== b.code ? { code: a.code } : {}),
    ...(a.variant !== b.variant ? { variant: a.variant } : {}),
  };
  return Object.fromEntries(
    Object.entries(merged).filter(([, value]) => value !== undefined)
  ) as unknown as Language;
}

/** True when this save changed `published`, `code` or `variant` (what holds a registry key). */
function changesHolding(input: SaveInput): boolean {
  const a = input.after;
  const b: Partial<Language> = input.before ?? {};
  return a.published !== b.published || a.code !== b.code || a.variant !== b.variant;
}

/** The save cannot be applied to the list as it is now; nothing is written. */
function changedDuringSave(input: SaveInput): RegistryUnavailableError {
  return new RegistryUnavailableError(
    `Language '${input.after.name}' of ${input.org} changed during the save`,
    'language_changed'
  );
}

/**
 * Apply the save to a FRESH read of the org's list (every attempt, including
 * 429 retries). Siblings saved meanwhile are kept, and so are fields of this
 * language another writer changed meanwhile that this save did not change (a
 * transfer's `published`, say). If the language was deleted or created
 * meanwhile, or the result would hold a different registry key than the one
 * this save settled, nothing is written and the save fails (the caller rolls
 * back its claim).
 */
function putSavedLanguage(
  input: SaveInput,
  newKey: string | null
): (list: OrgLanguages) => boolean {
  return (list) => {
    const idx = list.languages.findIndex((l) => l.name === input.after.name);
    if (idx >= 0 !== (input.before !== undefined)) throw changedDuringSave(input);
    if (idx < 0) {
      list.languages.push(input.after);
      return true;
    }
    const [fresh] = list.languages.slice(idx, idx + 1);
    const row = applySave(fresh!, input);
    // Only a save that changed what holds a key settled one; check it still matches.
    if (changesHolding(input) && heldKey(row) !== newKey) throw changedDuringSave(input);
    list.languages.splice(idx, 1, row);
    return true;
  };
}

/** Write the org's list; on failure give back a key this save newly claimed, then rethrow. */
async function writeListOrRollback(input: SaveInput, newKey: string | null, claimed: boolean) {
  try {
    await patchOrgLanguages(input.kv, input.org, putSavedLanguage(input, newKey), input.logger);
  } catch (error) {
    input.logger.error('language_save_list_write_failed', error, {
      org: input.org,
      language: input.after.name,
      rollback_key: claimed ? newKey : null,
    });
    if (claimed && newKey) {
      await releaseKey(input.kv, newKey, input.org, input.after.name, input.logger);
    }
    throw error;
  }
}

/**
 * Persist a language save with its registry changes. Throws
 * RegistryUnavailableError (route: 503) when a registry or owner read fails,
 * and rethrows KV write errors (route: 500).
 */
export async function persistLanguageSave(input: SaveInput): Promise<SaveOutcome> {
  const oldKey = heldKey(input.before);
  const newKey = heldKey(input.after);
  let claimed = false;
  if (newKey) {
    const registry = await readRegistryStrict(input.kv);
    const result = await claimKey(input, registry, newKey);
    if ('conflict' in result) return { ok: false, conflict: result.conflict };
    claimed = result.claimed;
  }
  await writeListOrRollback(input, newKey, claimed);
  if (oldKey && oldKey !== newKey) {
    await releaseKey(input.kv, oldKey, input.org, input.after.name, input.logger);
  }
  if (claimed) {
    input.logger.log('language_registry_claimed', {
      key: newKey,
      org: input.org,
      language: input.after.name,
    });
  }
  return { ok: true };
}

/** After a delete's list write: release the key the removed language held, if any. */
export async function releaseDeletedLanguage(
  kv: KVNamespace,
  org: string,
  removed: Language | undefined,
  logger: RequestLogger
): Promise<void> {
  const key = heldKey(removed);
  if (key && removed) await releaseKey(kv, key, org, removed.name, logger);
}
