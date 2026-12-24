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
  assertRegistryMigrated,
  CodeRecord,
  entryFor,
  entryIsFresh,
  heldKey,
  listRegistryStrict,
  LANGUAGE_REGISTRY_KV_KEY,
  patchCode,
  pointsAt,
  readCodeStrict,
  readOrgLanguagesStrict,
  RegistryEntry,
  RegistryUnavailableError,
  RegistryOwner,
  PendingOwner,
  patchOrgLanguages,
} from './store.js';

/** True for "arb" or "ind-dcv": an individual code, optionally with a known variant. */
export function isRegistryKey(key: string): boolean {
  const [code, variant, ...rest] = key.split('-');
  if (rest.length > 0 || !code || !isIndividualLanguageCode(code)) return false;
  return variant === undefined || isLanguageVariant(variant);
}

export type TransferStep =
  'record_intent' | 'publish_target' | 'point_registry' | 'unpublish_previous' | 'clear_pending';

export type TransferOutcome =
  | { ok: true; entry: RegistryEntry; previous: { org: string; language: string } | null }
  | { ok: false; status: 400 | 404; error: string };

interface TransferInput {
  kv: KVNamespace;
  key: string;
  toOrg: string;
  toLanguage: string;
  logger: RequestLogger;
  /** Tags this transfer's cleanup entries; a fresh id per call by default. */
  transferId?: string;
  /** Called before each write, so a failure can name the step that failed. */
  onStep?: (step: TransferStep) => void;
  now?: Date;
}

/** Everything a transfer needs, read BEFORE any write. */
interface TransferState {
  toList: OrgLanguages;
  target: Language;
  /** The owner the key is taken from now (or, on a re-run, the latest one). */
  previous: RegistryOwner | null;
  /** Every copy that must end up unpublished (never the target). */
  pending: RegistryOwner[];
  /** This transfer's tag on the cleanup entries it records. */
  transferId: string;
  /**
   * Tags of the cleanup entries this transfer found and took on at step 1;
   * step 5 clears those and its own, and keeps any recorded later.
   */
  absorbed: Set<string>;
  /**
   * Language lists of the orgs in `pending`, keyed by org (shares `toList`).
   * Read before any write so an unreadable list fails before intent is
   * recorded; the writes re-read each list rather than reuse this snapshot.
   */
  lists: Map<string, OrgLanguages>;
}

function notFound(input: TransferInput): TransferOutcome {
  return {
    ok: false,
    status: 404,
    error: `Language '${input.toLanguage}' not found in ${input.toOrg}`,
  };
}

const isTarget = (o: RegistryOwner, input: TransferInput) =>
  o.org === input.toOrg && o.language === input.toLanguage;

/**
 * The copies to unpublish: every copy earlier unfinished transfers touched,
 * plus the current owner. Deduplicated; never the target itself.
 */
function pendingOwners(record: CodeRecord, input: TransferInput): RegistryOwner[] {
  const { entry } = record;
  const all = [...record.pending, ...(entry ? [{ org: entry.org, language: entry.language }] : [])];
  const seen = new Set<string>();
  const owners: RegistryOwner[] = [];
  for (const { org, language } of all) {
    const id = ownerId({ org, language });
    if (isTarget({ org, language }, input) || seen.has(id)) continue;
    seen.add(id);
    owners.push({ org, language });
  }
  return owners;
}

/** The owner the key is taken from: the current entry's, unless it is the target; else the last cleanup copy. */
function previousOwner(record: CodeRecord, input: TransferInput): RegistryOwner | null {
  const { entry } = record;
  if (entry && !isTarget(entry, input)) return { org: entry.org, language: entry.language };
  return pendingOwners(record, input).at(-1) ?? null;
}

/** This transfer's cleanup entries: every copy to unpublish, and its target, tagged. */
function myCleanup(input: TransferInput, state: TransferState): PendingOwner[] {
  const target = { org: input.toOrg, language: input.toLanguage };
  return [...state.pending, target].map((o) => ({ ...o, transfer: state.transferId }));
}

const holdsMine = (record: CodeRecord, state: TransferState) =>
  record.pending.some((o) => o.transfer === state.transferId);

/**
 * A later transfer of the same key has taken this one over: it cleared this
 * one's cleanup, or it recorded its own intent after this one's step 1 (a tag
 * that is neither this transfer's nor one it absorbed). That later transfer
 * absorbed this one's cleanup, so this one must not publish, point or
 * unpublish. Not used at `clear_pending`, which must still drop this
 * transfer's own entries while a newer one has only recorded intent.
 */
function takenOver(record: CodeRecord, state: TransferState): boolean {
  if (!holdsMine(record, state)) return true;
  return record.pending.some(
    (o) => o.transfer !== state.transferId && !state.absorbed.has(tagOf(o))
  );
}

/**
 * Another transfer of the same key took this one's cleanup on and finished,
 * so this one must not go on to publish or point (its copies would be left
 * untracked). The route answers 409 transfer_superseded.
 */
function superseded(input: TransferInput): RegistryUnavailableError {
  return new RegistryUnavailableError(
    `Another transfer of ${input.key} finished while this one was running`,
    'transfer_superseded'
  );
}

const ownerId = (o: RegistryOwner) => `${o.org}\n${o.language}`;
const tagOf = (o: PendingOwner) => o.transfer ?? '';

/** Read the language list of every org in `pending`. */
async function readPendingLists(
  input: TransferInput,
  pending: RegistryOwner[],
  toList: OrgLanguages
): Promise<Map<string, OrgLanguages>> {
  const lists = new Map<string, OrgLanguages>([[input.toOrg, toList]]);
  for (const { org } of pending) {
    if (!lists.has(org)) lists.set(org, await readOrgLanguagesStrict(input.kv, org));
  }
  return lists;
}

async function readTransferState(input: TransferInput): Promise<TransferState | TransferOutcome> {
  const toList = await readOrgLanguagesStrict(input.kv, input.toOrg);
  const target = toList.languages.find((l) => l.name === input.toLanguage);
  if (!target) return notFound(input);
  if (languageRegistryKey(target) !== input.key) {
    // prettier-ignore
    return { ok: false, status: 400, error: `Language '${input.toLanguage}' does not have code ${input.key}; set its code first` };
  }
  await assertRegistryMigrated(input.kv);
  const record = await readCodeStrict(input.kv, input.key);
  const pending = pendingOwners(record, input);
  const lists = await readPendingLists(input, pending, toList);
  // prettier-ignore
  return { toList, target, previous: previousOwner(record, input), pending, lists, transferId: input.transferId ?? crypto.randomUUID(), absorbed: new Set() };
}

/**
 * Unpublish every pending copy that still holds the key; they stay as drafts.
 * Each org's list is re-read just before its write and only `published` is
 * changed, so an admin save made since the transfer's first read (a document,
 * a label, a new language) is not overwritten by that earlier snapshot.
 */
async function unpublishPending(input: TransferInput, state: TransferState): Promise<void> {
  const byOrg = new Map<string, Set<string>>();
  for (const { org, language } of state.pending) {
    byOrg.set(org, (byOrg.get(org) ?? new Set()).add(language));
  }
  for (const [org, names] of byOrg) {
    input.onStep?.('unpublish_previous');
    // A later transfer that took this one's cleanup on (and so now owns the
    // key) handles these copies; this one must not unpublish its new owner.
    // After step 3 the registry names this transfer's target; if it names anyone
    // else, a later transfer has pointed it (and owns the cleanup), so stop.
    const record = await readCodeStrict(input.kv, input.key);
    const pointedElsewhere = !pointsAt(record.entry, input.toOrg, input.toLanguage);
    if (takenOver(record, state) || pointedElsewhere) throw superseded(input);
    // prettier-ignore
    await patchOrgLanguages(input.kv, org, (list) => unpublishCopies(input, org, list, names), input.logger);
  }
}

/** Set `published` (only) on a freshly read list; true when anything changed. */
function unpublishCopies(
  input: TransferInput,
  org: string,
  list: OrgLanguages,
  names: Set<string>
): boolean {
  let changed = false;
  for (const copy of list.languages) {
    const isTargetCopy = org === input.toOrg && copy.name === input.toLanguage;
    // Only while it still has this transfer's code: a target recoded since
    // step 2 must not be published here, past the 409 claim check.
    if (isTargetCopy && languageRegistryKey(copy) === input.key) {
      // Never let a lagging read of the target's org undo step 2's publish.
      changed ||= copy.published !== true;
      copy.published = true;
    } else if (!isTargetCopy && names.has(copy.name) && heldKey(copy) === input.key) {
      copy.published = false;
      changed = true;
    }
  }
  return changed;
}

/**
 * Move `key` to `toOrg`'s `toLanguage`. Every read happens before any write.
 * Then:
 * 1. record the intent: the target and every copy to unpublish go into the
 *    registry's `pending` list for the key, BEFORE anything is published;
 * 2. publish the target;
 * 3. point the registry at it;
 * 4. unpublish every pending copy except the target;
 * 5. clear `pending`. If that write fails the transfer reports it, because a
 *    leftover list blocks other publishes of the key until a re-run clears it.
 *
 * The registry always names a published language, so no step leaves a stale
 * entry for a normal publish to take over. Idempotent: a re-run, to the same
 * target or another, finds every copy an unfinished transfer touched in
 * `pending`, which ordinary saves, unpublishes and deletes never touch.
 */
export async function transferRegistryKey(input: TransferInput): Promise<TransferOutcome> {
  const state = await readTransferState(input);
  if ('ok' in state) return state;
  await recordIntent(input, state);
  await publishTarget(input, state);
  const entry = await pointRegistry(input, state);
  await unpublishPending(input, state);
  await clearPending(input, state);
  const { previous } = state;
  // prettier-ignore
  input.logger.log('language_registry_transferred', { key: input.key, to_org: input.toOrg, to_language: input.toLanguage, from_org: previous?.org ?? null, from_language: previous?.language ?? null, pending_count: state.pending.length });
  return { ok: true, entry, previous };
}

/**
 * Step 1: the target and every copy to unpublish, written before any publish.
 * Built on the fresh read: any owner recorded since the first read is added
 * to this transfer's cleanup, never dropped, and the owner the key is taken
 * from (`previous`) is the one that fresh read names.
 */
async function recordIntent(input: TransferInput, state: TransferState): Promise<void> {
  input.onStep?.('record_intent');
  const firstRead = state.pending;
  const patch = (record: CodeRecord) => {
    const fresh = pendingOwners(record, input);
    const known = new Set(firstRead.map(ownerId));
    // Rebuilt from the first read on every attempt, so a 429 retry never stacks owners.
    state.pending = [...firstRead, ...fresh.filter((o) => !known.has(ownerId(o)))];
    state.previous = previousOwner(record, input) ?? firstRead.at(-1) ?? null;
    state.absorbed = new Set(record.pending.map(tagOf));
    // Earlier entries stay as they are (another transfer may still need them);
    // this transfer appends its own, tagged, and clears them at step 5.
    record.pending = [...record.pending, ...myCleanup(input, state)];
    return true;
  };
  await patchCode(input.kv, input.key, patch, input.logger);
}

/**
 * Step 5: drop the cleanup this transfer finished: the entries it recorded,
 * and the ones it found and took on at step 1 (it has unpublished those
 * copies). Entries another transfer of the same key recorded after step 1 are
 * kept, so that transfer can still resume. A failure is thrown (the transfer reports step `clear_pending`): a
 * leftover list blocks other orgs' publishes of the key, so the admin must
 * re-run the transfer to clear it.
 */
async function clearPending(input: TransferInput, state: TransferState): Promise<void> {
  input.onStep?.('clear_pending');
  const done = (o: PendingOwner) => o.transfer === state.transferId || state.absorbed.has(tagOf(o));
  let pointedElsewhere = false;
  const patch = (record: CodeRecord) => {
    // Another transfer re-pointed the key: its copies are not this one's to
    // stop tracking. Keep everything (a re-run clears it) and stop.
    pointedElsewhere = !pointsAt(record.entry, input.toOrg, input.toLanguage);
    if (pointedElsewhere) return false;
    const left = record.pending.filter((o) => !done(o));
    if (left.length === record.pending.length) return false;
    record.pending = left;
    return true;
  };
  await patchCode(input.kv, input.key, patch, input.logger);
  if (pointedElsewhere) throw superseded(input);
}

/**
 * Publish the target if it is still a draft. The target org's list is
 * re-read just before the write and only `published` is changed, so a save
 * made since the transfer's first read is kept. If the target was deleted or
 * its code changed meanwhile, stop (503, "run it again"): the re-run answers
 * 404 or 400 from a fresh read, and the registry never names a language that
 * does not hold the key.
 */
async function publishTarget(input: TransferInput, state: TransferState): Promise<void> {
  input.onStep?.('publish_target');
  // Never publish once a later transfer has taken this one over.
  if (takenOver(await readCodeStrict(input.kv, input.key), state)) throw superseded(input);
  const patch = (list: OrgLanguages) => {
    const target = currentTarget(input, list);
    state.toList = list;
    state.target = target;
    if (target.published === true) return false;
    target.published = true;
    return true;
  };
  await patchOrgLanguages(input.kv, input.toOrg, patch, input.logger);
}

/** The target in a fresh list; throws `target_changed` if it is gone or recoded. */
function currentTarget(input: TransferInput, list: OrgLanguages): Language {
  const target = list.languages.find((l) => l.name === input.toLanguage);
  if (!target || languageRegistryKey(target) !== input.key) {
    throw new RegistryUnavailableError(
      `Language '${input.toLanguage}' of ${input.toOrg} changed during the transfer`,
      'target_changed'
    );
  }
  return target;
}

/**
 * Point the key at the target. Always rewritten, so `updatedAt` is fresh and
 * the claim grace covers the target's publish.
 */
async function pointRegistry(input: TransferInput, state: TransferState): Promise<RegistryEntry> {
  input.onStep?.('point_registry');
  // Re-check the target right before naming it the owner, so a target recoded
  // since step 2 stops the transfer instead of becoming a fresh owner entry.
  const target = currentTarget(input, await readOrgLanguagesStrict(input.kv, input.toOrg));
  // The registry only ever names a published language.
  if (target.published !== true) {
    throw new RegistryUnavailableError(
      `Language '${input.toLanguage}' of ${input.toOrg} was unpublished during the transfer`,
      'target_changed'
    );
  }
  const entry = entryFor(input.toOrg, target, input.now ?? new Date());
  // Only this key is written, and its pending cleanup comes from the fresh read.
  // If another transfer cleared this one's cleanup after step 2, the target is
  // already published: record the cleanup again (so a re-run unpublishes it)
  // instead of pointing, and stop. If a later transfer recorded its intent
  // while this one's cleanup is still there, it has absorbed that cleanup and
  // may already have pointed the key: write nothing, and stop.
  let wasSuperseded = false;
  const patch = (record: CodeRecord) => {
    wasSuperseded = takenOver(record, state);
    if (!wasSuperseded) record.entry = entry;
    else if (holdsMine(record, state)) return false;
    else record.pending = [...record.pending, ...myCleanup(input, state)];
    return true;
  };
  await patchCode(input.kv, input.key, patch, input.logger);
  if (wasSuperseded) throw superseded(input);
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
    }
  /** A transfer left cleanup undone; it blocks other publishes of the key until re-run. */
  | { problem: 'unfinished_transfer'; key: string; owners: RegistryOwner[] };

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
): Promise<{ problems: RegistryProblem[]; scannedOrgs: number; legacyPresent: boolean }> {
  const registry = await listRegistryStrict(kv);
  const legacyPresent = (await kv.get(LANGUAGE_REGISTRY_KV_KEY)) !== null;
  const orgs = await listLanguageOrgs(kv);
  const held = new Map<string, Set<string>>();
  const problems: RegistryProblem[] = [];
  for (const org of orgs) {
    const list = await readOrgLanguagesStrict(kv, org);
    const languages = list.languages.map((l) => ({ name: l.name, key: heldKey(l) }));
    held.set(org, new Set(languages.map((l) => `${l.name}\n${l.key}`)));
    problems.push(...orgProblems(org, languages, registry.entries));
  }
  const now = new Date();
  for (const [key, entry] of registry.entries) {
    // A claim inside its grace period may still be writing its list.
    if (entryIsFresh(entry, now)) continue;
    if (!held.get(entry.org)?.has(`${entry.language}\n${key}`)) {
      problems.push({ problem: 'stale_entry', key, org: entry.org, language: entry.language });
    }
  }
  for (const [key, owners] of registry.pending) {
    if (owners.length > 0) {
      // The report lists each copy once, without the transfer tags.
      const unique = [
        ...new Map(owners.map((o) => [ownerId(o), { org: o.org, language: o.language }])).values(),
      ];
      problems.push({ problem: 'unfinished_transfer', key, owners: unique });
    }
  }
  return { problems, scannedOrgs: orgs.length, legacyPresent };
}
