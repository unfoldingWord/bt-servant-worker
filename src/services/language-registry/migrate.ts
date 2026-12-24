/**
 * One-time split of the legacy single-value registry (`__language_registry__`)
 * into one value per key (worker#487, option 3). Only staging ever had the
 * legacy value; the route that runs this refuses other environments.
 *
 * Idempotent: each key is merged through `patchCode` (a fresh strict read per
 * attempt), and the legacy value is deleted only after every key was written.
 * A re-run after a partial failure merges again and changes nothing already
 * moved; a run with no legacy value does nothing.
 *
 * Merge rules per key:
 * - no per-key entry yet: the legacy entry is copied;
 * - a per-key entry for the SAME org language: kept (the newer write wins);
 * - a per-key entry for ANOTHER org language: kept, and reported as a
 *   conflict, so a super admin can transfer the key if the legacy owner should
 *   have it. Nothing is overwritten.
 * - legacy cleanup copies the per-key list does not name yet are appended;
 *   existing (possibly tagged) entries are kept as they are, so no copy a
 *   transfer must unpublish is lost.
 */
import type { RequestLogger } from '../../utils/logger.js';
import {
  CodeRecord,
  LANGUAGE_REGISTRY_KV_KEY,
  patchCode,
  pointsAt,
  readLegacyRegistryStrict,
  RegistryEntry,
  RegistryOwner,
} from './store.js';

export interface MigrationConflict {
  key: string;
  kept: RegistryOwner;
  legacy: RegistryOwner;
}

export interface MigrationResult {
  legacyFound: boolean;
  /** Registry keys the legacy value held (entries or pending). */
  keys: number;
  conflicts: MigrationConflict[];
}

const ownerOf = (e: RegistryEntry): RegistryOwner => ({ org: e.org, language: e.language });

/** Legacy cleanup copies the per-key list does not name yet (existing entries are never touched). */
function missingOwners(existing: RegistryOwner[], legacy: RegistryOwner[]): RegistryOwner[] {
  const seen = new Set(existing.map((o) => `${o.org}\n${o.language}`));
  return legacy.filter((o) => {
    const id = `${o.org}\n${o.language}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** Merge one legacy key into its per-key record; true when the record changed. */
function mergeKey(
  record: CodeRecord,
  legacyEntry: RegistryEntry | undefined,
  legacyPending: RegistryOwner[],
  onConflict: (kept: RegistryEntry, legacy: RegistryEntry) => void
): boolean {
  let changed = false;
  if (legacyEntry && !record.entry) {
    record.entry = legacyEntry;
    changed = true;
  } else if (
    legacyEntry &&
    record.entry &&
    !pointsAt(record.entry, legacyEntry.org, legacyEntry.language)
  ) {
    onConflict(record.entry, legacyEntry);
  }
  const missing = missingOwners(record.pending, legacyPending);
  if (missing.length > 0) {
    record.pending = [...record.pending, ...missing];
    changed = true;
  }
  return changed;
}

export async function migrateLegacyRegistry(
  kv: KVNamespace,
  logger: RequestLogger
): Promise<MigrationResult> {
  const legacy = await readLegacyRegistryStrict(kv);
  if (!legacy) return { legacyFound: false, keys: 0, conflicts: [] };
  const keys = [...new Set([...legacy.entries.keys(), ...legacy.pending.keys()])].sort();
  const conflicts: MigrationConflict[] = [];
  for (const key of keys) {
    let conflict: MigrationConflict | null = null;
    await patchCode(
      kv,
      key,
      (record) => {
        conflict = null; // a 429 retry re-reads; report only the final attempt's view
        return mergeKey(record, legacy.entries.get(key), legacy.pending.get(key) ?? [], (k, l) => {
          conflict = { key, kept: ownerOf(k), legacy: ownerOf(l) };
        });
      },
      logger
    );
    if (conflict) conflicts.push(conflict);
  }
  await kv.delete(LANGUAGE_REGISTRY_KV_KEY);
  logger.log('language_registry_migrated', {
    keys: keys.length,
    conflicts: conflicts.length,
  });
  for (const c of conflicts) {
    logger.warn('language_registry_migration_conflict', {
      key: c.key,
      kept_org: c.kept.org,
      kept_language: c.kept.language,
      legacy_org: c.legacy.org,
      legacy_language: c.legacy.language,
    });
  }
  return { legacyFound: true, keys: keys.length, conflicts };
}
