/**
 * Super-admin registry operations (worker#487): transfer a key to another
 * org's language, and the check report.
 *
 * Who may call these is decided by the portal BFF (super admins only), as for
 * MCP delete: every portal call reaches the worker with the one admin key.
 */
import type { RequestLogger } from '../../utils/logger.js';
import { isIndividualLanguageCode, isLanguageVariant } from '../../utils/language-codes.js';
import { languageRegistryKey } from '../../types/languages.js';
import type { Language, OrgLanguages } from '../../types/languages.js';
import {
  entryFor,
  heldKey,
  LanguageRegistry,
  pointsAt,
  readOrgLanguagesStrict,
  readRegistryStrict,
  RegistryEntry,
  writeOrgLanguages,
  writeRegistry,
} from './store.js';

/** True for "arb" or "ind-dcv": an individual code, optionally with a known variant. */
export function isRegistryKey(key: string): boolean {
  const [code, variant, ...rest] = key.split('-');
  if (rest.length > 0 || !code || !isIndividualLanguageCode(code)) return false;
  return variant === undefined || isLanguageVariant(variant);
}

export type TransferStep = 'publish_target' | 'unpublish_previous' | 'point_registry';

export type TransferOutcome =
  | { ok: true; entry: RegistryEntry; previous: { org: string; language: string } | null }
  | { ok: false; status: 400 | 404; error: string };

interface TransferInput {
  kv: KVNamespace;
  key: string;
  toOrg: string;
  toLanguage: string;
  logger: RequestLogger;
  /** Called before each write, so a failure can name the step that failed. */
  onStep?: (step: TransferStep) => void;
  now?: Date;
}

interface Owner {
  org: string;
  language: string;
}

/** Everything a transfer needs, read BEFORE any write. */
interface TransferState {
  toList: OrgLanguages;
  target: Language;
  registry: LanguageRegistry;
  /** The copy to unpublish: the current owner, or `transferred_from` on a re-run. */
  previous: Owner | null;
  previousList: OrgLanguages | null;
}

function notFound(input: TransferInput): TransferOutcome {
  return {
    ok: false,
    status: 404,
    error: `Language '${input.toLanguage}' not found in ${input.toOrg}`,
  };
}

/** Who the transfer takes the key from. A re-run finds them in `transferred_from`. */
function previousOwner(entry: RegistryEntry | undefined, input: TransferInput): Owner | null {
  if (!entry) return null;
  if (pointsAt(entry, input.toOrg, input.toLanguage)) return entry.transferred_from ?? null;
  return { org: entry.org, language: entry.language };
}

async function readTransferState(input: TransferInput): Promise<TransferState | TransferOutcome> {
  const toList = await readOrgLanguagesStrict(input.kv, input.toOrg);
  const target = toList.languages.find((l) => l.name === input.toLanguage);
  if (!target) return notFound(input);
  if (languageRegistryKey(target) !== input.key) {
    // prettier-ignore
    return { ok: false, status: 400, error: `Language '${input.toLanguage}' does not have code ${input.key}; set its code first` };
  }
  const registry = await readRegistryStrict(input.kv);
  const previous = previousOwner(registry.entries.get(input.key), input);
  const previousList = !previous
    ? null
    : previous.org === input.toOrg
      ? toList
      : await readOrgLanguagesStrict(input.kv, previous.org);
  return { toList, target, registry, previous, previousList };
}

/** Unpublish the previous owner's copy (it stays as a draft) if it still holds the key. */
async function unpublishPrevious(input: TransferInput, state: TransferState): Promise<void> {
  if (!state.previous || !state.previousList) return;
  const { org, language } = state.previous;
  const copy = state.previousList.languages.find((l) => l.name === language);
  if (!copy || heldKey(copy) !== input.key) return;
  input.onStep?.('unpublish_previous');
  copy.published = false;
  await writeOrgLanguages(input.kv, org, state.previousList);
}

/**
 * Move `key` to `toOrg`'s `toLanguage`. Every read happens before any write.
 * Then: publish the target, point the registry at it (recording
 * `transferred_from`), and unpublish the previous owner's copy.
 *
 * The registry always names a published language, so no step leaves a stale
 * entry for a normal publish to take over. Idempotent: each step checks
 * whether it is already done, and a re-run finds the previous owner through
 * `transferred_from`, so running it again after a failure finishes the job.
 */
export async function transferRegistryKey(input: TransferInput): Promise<TransferOutcome> {
  const state = await readTransferState(input);
  if ('ok' in state) return state;
  await publishTarget(input, state);
  const entry = await pointRegistry(input, state);
  await unpublishPrevious(input, state);
  const { previous } = state;
  // prettier-ignore
  input.logger.log('language_registry_transferred', { key: input.key, to_org: input.toOrg, to_language: input.toLanguage, from_org: previous?.org ?? null, from_language: previous?.language ?? null });
  return { ok: true, entry, previous };
}

/** Publish the target if it is still a draft. */
async function publishTarget(input: TransferInput, state: TransferState): Promise<void> {
  if (state.target.published === true) return;
  input.onStep?.('publish_target');
  state.target.published = true;
  await writeOrgLanguages(input.kv, input.toOrg, state.toList);
}

/** Point the key at the target, recording where it came from. */
async function pointRegistry(input: TransferInput, state: TransferState): Promise<RegistryEntry> {
  const current = state.registry.entries.get(input.key);
  if (current && pointsAt(current, input.toOrg, input.toLanguage)) return current;
  const entry: RegistryEntry = {
    ...entryFor(input.toOrg, state.target, input.now ?? new Date()),
    ...(state.previous ? { transferred_from: state.previous } : {}),
  };
  input.onStep?.('point_registry');
  state.registry.entries.set(input.key, entry);
  await writeRegistry(input.kv, state.registry);
  return entry;
}

// ─── Check report ─────────────────────────────────────────────────────────────

export type RegistryProblem =
  | { problem: 'stale_entry'; key: string; org: string; language: string }
  | { problem: 'missing_entry'; key: string; org: string; language: string }
  | {
      problem: 'other_owner';
      key: string;
      org: string;
      language: string;
      registry_org: string;
      registry_language: string;
    };

/** Every org that has a `${org}:languages` key. One admin-only scan. */
async function listLanguageOrgs(kv: KVNamespace): Promise<string[]> {
  const orgs: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ ...(cursor ? { cursor } : {}) });
    for (const k of page.keys) {
      if (k.name.endsWith(':languages')) orgs.push(k.name.slice(0, -':languages'.length));
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return orgs;
}

/** Problems for one org's published coded languages against the registry. */
function orgProblems(
  org: string,
  languages: { name: string; key: string | null }[],
  entries: Map<string, RegistryEntry>
): RegistryProblem[] {
  const problems: RegistryProblem[] = [];
  for (const { name, key } of languages) {
    if (!key) continue;
    const entry = entries.get(key);
    if (!entry) problems.push({ problem: 'missing_entry', key, org, language: name });
    else if (!pointsAt(entry, org, name)) {
      problems.push({
        problem: 'other_owner',
        key,
        org,
        language: name,
        registry_org: entry.org,
        registry_language: entry.language,
      });
    }
  }
  return problems;
}

/**
 * The check report: registry entries whose target is not live, and published
 * coded languages the registry does not name. Throws RegistryUnavailableError
 * on a failed read (route: 503); a partial report would hide problems.
 */
export async function checkRegistry(
  kv: KVNamespace
): Promise<{ problems: RegistryProblem[]; scannedOrgs: number }> {
  const registry = await readRegistryStrict(kv);
  const orgs = await listLanguageOrgs(kv);
  const held = new Map<string, Set<string>>();
  const problems: RegistryProblem[] = [];
  for (const org of orgs) {
    const list = await readOrgLanguagesStrict(kv, org);
    const languages = list.languages.map((l) => ({ name: l.name, key: heldKey(l) }));
    held.set(org, new Set(languages.map((l) => `${l.name}\n${l.key}`)));
    problems.push(...orgProblems(org, languages, registry.entries));
  }
  for (const [key, entry] of registry.entries) {
    if (!held.get(entry.org)?.has(`${entry.language}\n${key}`)) {
      problems.push({ problem: 'stale_entry', key, org: entry.org, language: entry.language });
    }
  }
  return { problems, scannedOrgs: orgs.length };
}
