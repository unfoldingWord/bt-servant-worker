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
import {
  entryFor,
  entryIsLive,
  heldKey,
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

/** Step 1: publish the target if it is still a draft. */
async function publishTarget(input: TransferInput): Promise<TransferOutcome | null> {
  const orgLanguages = await readOrgLanguagesStrict(input.kv, input.toOrg);
  const target = orgLanguages.languages.find((l) => l.name === input.toLanguage);
  if (!target) {
    return {
      ok: false,
      status: 404,
      error: `Language '${input.toLanguage}' not found in ${input.toOrg}`,
    };
  }
  if (languageRegistryKey(target) !== input.key) {
    return {
      ok: false,
      status: 400,
      error: `Language '${input.toLanguage}' does not have code ${input.key}; set its code first`,
    };
  }
  if (target.published !== true) {
    input.onStep?.('publish_target');
    target.published = true;
    await writeOrgLanguages(input.kv, input.toOrg, orgLanguages);
  }
  return null;
}

/** Step 2: unpublish the previous owner's copy, which stays as a draft. */
async function unpublishPrevious(input: TransferInput, entry: RegistryEntry): Promise<void> {
  const owner = await readOrgLanguagesStrict(input.kv, entry.org);
  if (!entryIsLive(input.key, entry, owner)) return;
  const previous = owner.languages.find((l) => l.name === entry.language)!;
  input.onStep?.('unpublish_previous');
  previous.published = false;
  await writeOrgLanguages(input.kv, entry.org, owner);
}

/**
 * Move `key` to `toOrg`'s `toLanguage`. Idempotent: each step checks whether
 * it is already done, so running it again after a failure finishes the job.
 *
 * Order: publish the target, unpublish the previous owner, then point the
 * registry. The registry moves LAST so a failure part-way leaves it naming the
 * previous owner, and a re-run can still find (and unpublish) that copy.
 */
export async function transferRegistryKey(input: TransferInput): Promise<TransferOutcome> {
  const notReady = await publishTarget(input);
  if (notReady) return notReady;
  const registry = await readRegistryStrict(input.kv);
  const entry = registry.entries.get(input.key);
  const moving = entry !== undefined && !pointsAt(entry, input.toOrg, input.toLanguage);
  if (moving) await unpublishPrevious(input, entry);
  const target = (await readOrgLanguagesStrict(input.kv, input.toOrg)).languages.find(
    (l) => l.name === input.toLanguage
  )!;
  const next = entryFor(input.toOrg, target, input.now ?? new Date());
  input.onStep?.('point_registry');
  registry.entries.set(input.key, next);
  await writeRegistry(input.kv, registry);
  input.logger.log('language_registry_transferred', {
    key: input.key,
    to_org: input.toOrg,
    to_language: input.toLanguage,
    from_org: moving ? entry.org : null,
    from_language: moving ? entry.language : null,
  });
  return {
    ok: true,
    entry: next,
    previous: moving ? { org: entry.org, language: entry.language } : null,
  };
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
