/**
 * Chat resolution through the global language registry (worker#487, PR B).
 *
 * Used only after the request org's own languages failed to match a token,
 * or for a saved `iso:<key>` pick, so turns without either pay no KV reads.
 *
 * - A token shaped like a registry key (`arb`, `ind-dcv`) is one strict read
 *   of that key.
 * - A name (`arabic`) is matched against one `list` of the registry and its
 *   metadata (eventually consistent, about 60 s behind a write).
 * - Either way the owner's language list is read, and the registry's answer
 *   is used only if that language still exists, is published and carries the
 *   key: a stale entry is ignored, never served.
 *
 * Reads throw on a KV failure; the caller degrades to request-org-only.
 */
import { languageRegistryKey } from '../../types/languages.js';
import type { RequestLogger } from '../../utils/logger.js';
import { listRegistry, readCodeStrict, readOrgLanguagesStrict } from './store.js';
import type { RegistryEntry } from './store.js';

/** A saved registry pick: `iso:arb`. Slugs cannot contain `:`, so the forms never collide. */
export const REGISTRY_PICK_PREFIX = 'iso:';

/** ISO 639-3 codes are three letters; `dcv` is the only variant. */
const KEY_SHAPE = /^[a-z]{3}(?:-dcv)?$/;

/** A published language another org owns, ready to serve. */
export interface RegistryLanguage {
  key: string;
  org: string;
  language: string;
  label?: string;
  document: string;
}

/** One choice in a pick list (from list metadata; verified once picked). */
export interface RegistryCandidate {
  key: string;
  org: string;
  language: string;
  label?: string;
}

export type RegistryLookup =
  | { kind: 'resolved'; match: RegistryLanguage }
  | { kind: 'choices'; candidates: RegistryCandidate[] }
  | { kind: 'none' };

export function isRegistryKeyShape(token: string): boolean {
  return KEY_SHAPE.test(token.toLowerCase());
}

export function registryPick(key: string): string {
  return `${REGISTRY_PICK_PREFIX}${key}`;
}

/** The registry key of a saved `iso:<key>` pick, or undefined for a bare slug. */
export function parseRegistryPick(saved: string | undefined): string | undefined {
  if (!saved?.startsWith(REGISTRY_PICK_PREFIX)) return undefined;
  const key = saved.slice(REGISTRY_PICK_PREFIX.length);
  return isRegistryKeyShape(key) ? key : undefined;
}

/** The owner's published language behind an entry, or null when the entry is stale. */
async function verifyOwner(
  kv: KVNamespace,
  key: string,
  entry: RegistryEntry,
  logger: RequestLogger
): Promise<RegistryLanguage | null> {
  const list = await readOrgLanguagesStrict(kv, entry.org);
  const lang = list.languages.find((l) => l.name === entry.language);
  if (!lang || lang.published !== true || languageRegistryKey(lang) !== key) {
    logger.warn('language_registry_stale_entry', {
      key,
      owner_org: entry.org,
      owner_language: entry.language,
      reason: !lang ? 'missing' : lang.published !== true ? 'unpublished' : 'code_changed',
    });
    return null;
  }
  return {
    key,
    org: entry.org,
    language: lang.name,
    ...(lang.label ? { label: lang.label } : {}),
    document: lang.document,
  };
}

/** The language a registry key points at, read strictly; null when unowned or stale. */
export async function resolveRegistryKey(
  kv: KVNamespace,
  key: string,
  logger: RequestLogger
): Promise<RegistryLanguage | null> {
  const record = await readCodeStrict(kv, key);
  if (!record.entry) return null;
  return verifyOwner(kv, key, record.entry, logger);
}

/** Words a name token can match: the slug, the label, and each word in either. */
function nameForms(entry: RegistryEntry): string[] {
  const whole = [entry.language, entry.label ?? ''].map((s) => s.toLowerCase()).filter(Boolean);
  const words = whole.flatMap((s) => s.split(/[\s\-_()]+/)).filter(Boolean);
  return [...new Set([...whole, ...words])];
}

/**
 * Registry entries a name token matches: exact matches on the slug, the label
 * or one of their words if there are any, otherwise prefix matches. Sorted by
 * key so a pick list is stable.
 */
export function matchRegistryName(
  token: string,
  entries: Map<string, RegistryEntry>
): RegistryCandidate[] {
  const lower = token.toLowerCase();
  const all = [...entries].map(([key, entry]) => ({ key, entry, forms: nameForms(entry) }));
  const exact = all.filter((e) => e.forms.includes(lower));
  const hits =
    exact.length > 0 ? exact : all.filter((e) => e.forms.some((f) => f.startsWith(lower)));
  return hits
    .map(({ key, entry }) => ({
      key,
      org: entry.org,
      language: entry.language,
      ...(entry.label ? { label: entry.label } : {}),
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Resolve an `@token` the request org did not match. A key-shaped token
 * (`@arb`, `@ind-dcv`) is a code and is resolved by that key only: it never
 * falls through to name matching, so it can never select (and save) a
 * language with a different code than the one typed.
 */
export async function resolveRegistryToken(
  kv: KVNamespace,
  token: string,
  logger: RequestLogger
): Promise<RegistryLookup> {
  const lower = token.toLowerCase();
  if (isRegistryKeyShape(lower)) {
    const match = await resolveRegistryKey(kv, lower, logger);
    return match ? { kind: 'resolved', match } : { kind: 'none' };
  }
  const candidates = matchRegistryName(lower, await listRegistry(kv, logger));
  if (candidates.length > 1) return { kind: 'choices', candidates };
  const only = candidates[0];
  if (!only) return { kind: 'none' };
  // One name match: confirm it with a strict read before serving it.
  const match = await resolveRegistryKey(kv, only.key, logger);
  return match ? { kind: 'resolved', match } : { kind: 'none' };
}

/** worker#542: a pick list's size as a coarse bucket for the logs. */
export function pickListBucket(count: number): '2' | '3-5' | '6+' {
  if (count <= 2) return '2';
  return count <= 5 ? '3-5' : '6+';
}
