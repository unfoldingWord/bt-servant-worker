/**
 * Deterministic trigger classifier for #<mode> and @<language> tokens at the
 * head of a user message.
 *
 * Synchronous, no network call. For each leading `#word` / `@word` token, the
 * matcher runs a three-tier cascade against the configured slug list:
 *
 *   1. exact (case-insensitive) → e.g. `#fia-coach`
 *   2. unique prefix → e.g. `#mast` → `mast-methodology`
 *   3. unique Levenshtein ≤ 2 strict winner → e.g. `#spokne` → `spoken`
 *
 * Tokens that fail all three tiers are recorded as `unmatchedTriggers` along
 * with the full available-options list, so the orchestrator can compose a
 * contextual "did you mean…" reply via its system prompt. Both matched and
 * unmatched tokens are stripped from the head of the message before it reaches
 * the orchestrator.
 *
 * Head-of-message scope only — once the scan encounters a non-trigger word,
 * matching stops (matches #199 / issue #211).
 */

// ─── Public types ────────────────────────────────────────────────────────────

export type TriggerKind = 'mode' | 'language';

export interface AvailableOption {
  name: string;
  label?: string | undefined;
  /**
   * Old slugs that also resolve to this option (mode aliases, issue #284).
   * Honored ONLY by the exact-match tier so a retired `#old-slug` still routes
   * to the canonical mode; never used for prefix/fuzzy matching (we don't want
   * a fuzzy hit on a dead slug) and never surfaced as a selectable option.
   */
  aliases?: string[] | undefined;
}

export interface UnmatchedTrigger {
  kind: TriggerKind;
  /** Raw token text WITHOUT the leading `#` / `@` sigil */
  rawToken: string;
  /** Full configured option list for this kind, for the disambiguation reply */
  availableOptions: AvailableOption[];
  /**
   * worker#487: published languages from other orgs that this `@name` token
   * matched in the global registry, when it matched more than one. The user
   * is asked to pick one by typing its `@code`; nothing is applied this turn.
   */
  registryCandidates?: RegistryChoice[];
}

/** One registry choice offered for an ambiguous `@name` (worker#487). */
export interface RegistryChoice {
  /** Registry key, typed as `@<key>`: `arb`, `ind-dcv` */
  key: string;
  org: string;
  language: string;
  label?: string;
}

export interface ClassifierResult {
  /** Resolved mode name (slug), or undefined if no #mode token matched */
  modeName: string | undefined;
  /** The cascade tier that resolved `modeName`; present exactly when `modeName` is. */
  modeMatchTier?: MatchTier;
  /** Resolved language name (slug), or undefined if no @language token matched */
  languageName: string | undefined;
  /** User message with all leading trigger tokens stripped (matched or not) */
  strippedMessage: string;
  /** Triggers that could not be resolved; surfaced to the orchestrator for disambiguation */
  unmatchedTriggers: UnmatchedTrigger[];
  /**
   * True when the user typed a reserved clear-mode hashtag (e.g. `#default`,
   * `#none`, `#clear`). Mutually exclusive with `modeName` for the same token.
   */
  clearMode: boolean;
  /**
   * True when the user typed a reserved clear-language `@`-token (e.g.
   * `@default`, `@none`, `@clear`). Mutually exclusive with `languageName`
   * for the same token. Orthogonal to `clearMode`: `#default` clears mode
   * only, `@default` clears language only, and `#default @default` clears
   * both.
   */
  clearLanguage: boolean;
}

/**
 * Reserved tokens that signal "clear" rather than activating a named
 * mode/language. Applied to BOTH `#` and `@` sigils so the token's sigil
 * decides which slot is cleared. Recognised before the matching cascade so
 * they cannot be shadowed by a published mode or language named
 * `default`/`none`/`clear`.
 */
// Exported so callers that must mirror this set (e.g. the mode-share-link
// builder's reserved-slug guard) can assert parity in tests and never silently
// drift from the canonical source.
export const CLEAR_TOKENS: ReadonlySet<string> = new Set(['default', 'none', 'clear']);

export interface ClassifierContext {
  availableModes: AvailableOption[];
  availableLanguages: AvailableOption[];
}

// ─── Tokenisation ────────────────────────────────────────────────────────────

interface ParsedToken {
  sigil: '#' | '@';
  /** Raw token text without the sigil */
  raw: string;
}

/**
 * Pull leading `#word` / `@word` tokens off the message head.
 *
 * Returns the tokens (in order) and the remainder of the message with the
 * tokens stripped and leading whitespace trimmed. Stops at the first
 * non-sigil-prefixed word — head-of-message scope only.
 *
 * Tolerates a single `,` / `:` / `;` separator (and any following whitespace)
 * between consecutive tokens, so `@bot, #spoken-mode` and `@bot: #spoken-mode`
 * still resolve `#spoken-mode`. Telegram autocomplete commonly inserts a
 * comma after a bot mention. Period (`.`) is intentionally NOT tolerated to
 * avoid restructuring email-like fragments.
 */
function extractLeadingTokens(message: string): { tokens: ParsedToken[]; stripped: string } {
  const tokens: ParsedToken[] = [];
  let remaining = message.trimStart();

  while (remaining.length > 0) {
    const ch = remaining[0];
    if (ch !== '#' && ch !== '@') break;

    const spaceIdx = remaining.search(/\s/);
    const tokenText = spaceIdx === -1 ? remaining : remaining.slice(0, spaceIdx);
    const raw = tokenText.slice(1);

    // `#` or `@` alone (no following word chars) is not a trigger — bail out
    // without consuming it, leaving it in the stripped message.
    if (raw.length === 0) break;

    tokens.push({ sigil: ch, raw });
    remaining = spaceIdx === -1 ? '' : remaining.slice(spaceIdx).trimStart();
    // Only strip the separator when ANOTHER trigger follows it. Without the
    // lookahead, ordinary content like `@bot , please help` would silently
    // lose the comma — violating the classifier's preserve-unmatched-content
    // policy.
    remaining = remaining.replace(/^[,;:]\s*(?=[#@])/, '');
  }

  return { tokens, stripped: remaining };
}

// ─── Matching cascade ────────────────────────────────────────────────────────

interface LevenshteinRowParams {
  prev: number[];
  curr: number[];
  a: string;
  b: string;
  i: number;
}

/**
 * One DP row step: fills `curr[1..b.length]` from `prev[]`. Returns the
 * minimum value in the new row (callers use it for early-exit when min
 * exceeds the bound).
 */
function fillLevenshteinRow(p: LevenshteinRowParams): number {
  const { prev, curr, a, b, i } = p;
  const bLen = b.length;
  curr[0] = i;
  let rowMin = i;
  for (let j = 1; j <= bLen; j++) {
    const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
    const del = (prev[j] as number) + 1;
    const ins = (curr[j - 1] as number) + 1;
    const sub = (prev[j - 1] as number) + cost;
    const v = Math.min(del, ins, sub);
    curr[j] = v;
    if (v < rowMin) rowMin = v;
  }
  return rowMin;
}

/**
 * Edit distance with an upper bound. Returns `maxDistance + 1` as a sentinel
 * whenever the distance exceeds the bound; callers use `<= maxDistance` to
 * test acceptance.
 */
function boundedLevenshtein(a: string, b: string, maxDistance: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxDistance) return maxDistance + 1;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  const bLen = b.length;
  let prev: number[] = new Array<number>(bLen + 1).fill(0);
  let curr: number[] = new Array<number>(bLen + 1).fill(0);
  for (let j = 0; j <= bLen; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    const rowMin = fillLevenshteinRow({ prev, curr, a, b, i });
    if (rowMin > maxDistance) return maxDistance + 1;
    [prev, curr] = [curr, prev];
  }
  return prev[bLen] as number;
}

const LEVENSHTEIN_MAX = 2;

/** Which tier of the cascade produced a match (`alias` is the exact tier hitting an alias). */
export type MatchTier = 'exact' | 'alias' | 'prefix' | 'fuzzy';

/** A resolved token: the option's canonical `name` and the tier that matched it. */
interface TokenMatch {
  name: string;
  tier: MatchTier;
}

/**
 * Tier 1: case-insensitive exact match. Matches the canonical `name` or any
 * alias (issue #284), always returning the canonical `name`. Canonical names
 * are checked first so a name can never be shadowed by another mode's alias.
 */
function tryExactMatch(lower: string, options: AvailableOption[]): TokenMatch | null {
  for (const opt of options) {
    if (opt.name.toLowerCase() === lower) return { name: opt.name, tier: 'exact' };
  }
  for (const opt of options) {
    if (opt.aliases?.some((alias) => alias.toLowerCase() === lower) === true) {
      return { name: opt.name, tier: 'alias' };
    }
  }
  return null;
}

/** Tier 2: unique prefix winner. */
function tryPrefixMatch(lower: string, options: AvailableOption[]): TokenMatch | null {
  const hits = options.filter((opt) => opt.name.toLowerCase().startsWith(lower));
  return hits.length === 1 ? { name: (hits[0] as AvailableOption).name, tier: 'prefix' } : null;
}

/** Tier 3: Levenshtein ≤ LEVENSHTEIN_MAX with a strict unique winner. */
function tryFuzzyMatch(lower: string, options: AvailableOption[]): TokenMatch | null {
  let best: { name: string; distance: number } | null = null;
  let tied = false;
  for (const opt of options) {
    const d = boundedLevenshtein(lower, opt.name.toLowerCase(), LEVENSHTEIN_MAX);
    if (d > LEVENSHTEIN_MAX) continue;
    if (best === null || d < best.distance) {
      best = { name: opt.name, distance: d };
      tied = false;
    } else if (d === best.distance) {
      tied = true;
    }
  }
  return best !== null && !tied ? { name: best.name, tier: 'fuzzy' } : null;
}

/**
 * Match a raw token against the configured options using the cascade:
 * exact → unique prefix → unique Levenshtein ≤ 2.
 *
 * Org-qualified names (admin-portal#336): a foreign org's published mode is
 * offered as `<orgslug>/<slug>`, and the token is first partitioned by the
 * presence of `/` so a bare `#obt` can never prefix- or fuzzy-match
 * `pbt/obt-coach`, while `#pbt/obt-c` gets the same cascade within the
 * qualified set. Bare tokens only ever see the request org's own modes.
 */
function matchToken(raw: string, options: AvailableOption[]): TokenMatch | null {
  const qualified = raw.includes('/');
  const pool = options.filter((opt) => opt.name.includes('/') === qualified);
  if (pool.length === 0) return null;
  const lower = raw.toLowerCase();
  return tryExactMatch(lower, pool) ?? tryPrefixMatch(lower, pool) ?? tryFuzzyMatch(lower, pool);
}

// ─── Main classifier ─────────────────────────────────────────────────────────

/**
 * Parse `#<mode>` and `@<language>` triggers from the head of a user message.
 *
 * Synchronous, deterministic, allocation-light. The vast majority of messages
 * (no leading `#`/`@`) short-circuit through `extractLeadingTokens` with no
 * matching work.
 *
 * Stripping policy: only tokens that resolve to a configured mode/language
 * are removed from the message. Tokens that fail the cascade are LEFT IN
 * PLACE in `strippedMessage` because most leading `#`/`@` in the wild are
 * coincidental — email handles (`@gmail.com`), social hashtags (`#hashtag`),
 * addressee mentions (`@team`/`@john`), list markers (`#1`) — not failed
 * routing attempts. Stripping them would silently delete real user content
 * before the orchestrator ever sees it. The orchestrator still receives the
 * unmatched tokens via the `unmatchedTriggers` system-prompt section so it
 * can choose to acknowledge them when the user clearly was trying to route.
 */
type TokenOutcome =
  | { kind: 'clear'; sigil: '#' | '@' }
  | { kind: 'matched'; sigil: '#' | '@'; name: string; tier: MatchTier }
  | { kind: 'unmatched'; trigger: UnmatchedTrigger; tokenText: string };

/** Classify a single leading token. Pure: no shared state. */
function classifyToken(token: ParsedToken, ctx: ClassifierContext): TokenOutcome {
  const isMode = token.sigil === '#';
  const options = isMode ? ctx.availableModes : ctx.availableLanguages;
  if (CLEAR_TOKENS.has(token.raw.toLowerCase())) {
    return { kind: 'clear', sigil: token.sigil };
  }
  const match = matchToken(token.raw, options);
  if (match !== null) {
    return { kind: 'matched', sigil: token.sigil, name: match.name, tier: match.tier };
  }
  const triggerKind: TriggerKind = isMode ? 'mode' : 'language';
  return {
    kind: 'unmatched',
    trigger: { kind: triggerKind, rawToken: token.raw, availableOptions: options },
    tokenText: `${token.sigil}${token.raw}`,
  };
}

export function classifyTriggers(messageText: string, ctx: ClassifierContext): ClassifierResult {
  const { tokens, stripped: postTokens } = extractLeadingTokens(messageText);

  if (tokens.length === 0) {
    return {
      modeName: undefined,
      languageName: undefined,
      strippedMessage: messageText,
      unmatchedTriggers: [],
      clearMode: false,
      clearLanguage: false,
    };
  }

  let modeName: string | undefined;
  let modeMatchTier: MatchTier | undefined;
  let languageName: string | undefined;
  let clearMode = false;
  let clearLanguage = false;
  const unmatchedTriggers: UnmatchedTrigger[] = [];
  const unmatchedTokenTexts: string[] = [];

  for (const token of tokens) {
    const outcome = classifyToken(token, ctx);
    if (outcome.kind === 'clear') {
      if (outcome.sigil === '#') clearMode = true;
      else clearLanguage = true;
    } else if (outcome.kind === 'matched') {
      if (outcome.sigil === '#') {
        modeName = outcome.name;
        modeMatchTier = outcome.tier;
      } else {
        languageName = outcome.name;
      }
    } else {
      unmatchedTriggers.push(outcome.trigger);
      unmatchedTokenTexts.push(outcome.tokenText);
    }
  }

  const strippedMessage =
    unmatchedTokenTexts.length === 0
      ? postTokens
      : `${unmatchedTokenTexts.join(' ')}${postTokens.length > 0 ? ' ' + postTokens : ''}`;

  return {
    modeName,
    languageName,
    strippedMessage,
    unmatchedTriggers,
    clearMode,
    clearLanguage,
    ...(modeMatchTier === undefined ? {} : { modeMatchTier }),
  };
}

const SIGIL_FOR: Record<TriggerKind, string> = { mode: '#', language: '@' };

/**
 * worker#487: the result with one unmatched trigger resolved elsewhere (the
 * global language registry): it is dropped from `unmatchedTriggers` and its
 * token is stripped from `strippedMessage`, exactly as if the classifier had
 * matched it. `strippedMessage` is the unmatched token texts, space-joined,
 * then the rest of the message, so the rest is recovered by length.
 */
export function dropUnmatchedTrigger(result: ClassifierResult, index: number): ClassifierResult {
  const texts = result.unmatchedTriggers.map((t) => `${SIGIL_FOR[t.kind]}${t.rawToken}`);
  const prefix = texts.join(' ');
  if (index < 0 || index >= texts.length || !result.strippedMessage.startsWith(prefix)) {
    return result;
  }
  const rest = result.strippedMessage.slice(prefix.length).trimStart();
  const kept = texts.filter((_, i) => i !== index);
  const strippedMessage = kept.length === 0 ? rest : `${kept.join(' ')}${rest ? ' ' + rest : ''}`;
  return {
    ...result,
    strippedMessage,
    unmatchedTriggers: result.unmatchedTriggers.filter((_, i) => i !== index),
  };
}
