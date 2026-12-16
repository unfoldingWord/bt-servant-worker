/**
 * Language types and validation
 *
 * Per-language tuning files (tone, register, lexicon, DCV overrides) that
 * compose with mode files at chat time. Stored in PROMPT_OVERRIDES KV at
 * `${org}:languages`. Mirrors the modes surface (auth, response shape,
 * read-modify-write) but with a single markdown `document` instead of
 * slotted overrides.
 */

import { isIndividualLanguageCode, isLanguageVariant } from '../utils/language-codes.js';
import type { LanguageVariant } from '../utils/language-codes.js';
import { stripControlChars } from './prompt-overrides.js';

/** Maximum number of languages per org */
export const MAX_LANGUAGES_PER_ORG = 20;

/** Maximum length for a language name (slug) */
export const MAX_LANGUAGE_NAME_LENGTH = 64;

/** Maximum length for a language label */
export const MAX_LANGUAGE_LABEL_LENGTH = 100;

/** Maximum length for a language document (markdown) */
export const MAX_LANGUAGE_DOCUMENT_LENGTH = 64000;

/** Valid language name pattern: lowercase alphanumeric + hyphens, no leading/trailing hyphen */
export const LANGUAGE_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/**
 * A named language — org-level markdown document used to shape per-language
 * behavior (tone, register, lexicon).
 */
export interface Language {
  /** Unique slug identifier within the org (e.g., "arabic") */
  name: string;
  /** Human-readable display name (e.g., "Arabic") */
  label?: string;
  /** Single markdown document — the editable per-language tuning file */
  document: string;
  /**
   * Whether this language is visible to end users.
   * `true` => user-visible. Anything else (`false`, `undefined`, missing) => draft.
   * Admin endpoints always return all languages regardless of this flag.
   */
  published?: boolean;
  /**
   * worker#487: ISO 639-3 code of an individual language (e.g. "arb"). Optional;
   * a language without one works as before but stays out of the global
   * language registry. On a PUT, `null` clears it and omitting it keeps the
   * stored value.
   */
  code?: string;
  /** worker#487: optional variant next to `code`. Only "dcv" for now; needs a code. */
  variant?: LanguageVariant;
}

/**
 * Collection of languages stored per org.
 * Stored in PROMPT_OVERRIDES KV at key "{org}:languages".
 */
export interface OrgLanguages {
  /** All defined languages for this org */
  languages: Language[];
  /**
   * Org default language: the `name` slug of one entry in `languages`,
   * used as the chat-time fallback when a turn has no `@`-trigger and no
   * per-user persisted selection (worker#356, rung 3 of the cascade).
   * A reference, not a copy — absent means no default (pre-#356 behavior).
   * May point at an unpublished language so admins can stage-then-publish;
   * end users are protected by the published filter at resolution time.
   */
  defaultLanguage?: string;
}

// ─── Validation ───────────────────────────────────────────────────────────────

/**
 * Validate a language name (slug).
 * Returns an error message if invalid, null if valid.
 */
export function validateLanguageName(name: unknown): string | null {
  if (typeof name !== 'string') {
    return 'Language name must be a string';
  }
  if (name.length === 0) {
    return 'Language name must not be empty';
  }
  if (name.length > MAX_LANGUAGE_NAME_LENGTH) {
    return `Language name exceeds maximum length of ${MAX_LANGUAGE_NAME_LENGTH} characters`;
  }
  if (!LANGUAGE_NAME_PATTERN.test(name)) {
    return 'Language name must be lowercase alphanumeric with hyphens (e.g., "arabic")';
  }
  return null;
}

/** Narrow `unknown` to a plain object (not array, not null). */
function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** Validate an optional boolean field. `undefined` / missing are accepted. */
function validateOptionalBoolean(obj: Record<string, unknown>, field: string): string | null {
  const value = obj[field]; // eslint-disable-line security/detect-object-injection -- field is hardcoded
  if (value === undefined) return null;
  if (typeof value !== 'boolean') return `Language ${field} must be a boolean`;
  return null;
}

/** Validate an optional string field with a max length. */
function validateOptionalString(
  obj: Record<string, unknown>,
  field: string,
  maxLength: number
): string | null {
  const value = obj[field]; // eslint-disable-line security/detect-object-injection -- field is hardcoded
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return `Language ${field} must be a string`;
  if (value.length > maxLength) {
    return `Language ${field} exceeds maximum length of ${maxLength} characters`;
  }
  return null;
}

/**
 * worker#487: validate the optional `code` (an individual ISO 639-3 code) and
 * `variant` fields. `null` is accepted for both: it clears the stored value.
 */
function validateLanguageIdentity(obj: Record<string, unknown>): string | null {
  const { code, variant } = obj;
  if (code !== undefined && code !== null) {
    if (typeof code !== 'string') return 'Language code must be a string';
    if (!isIndividualLanguageCode(code)) {
      return `Language code '${code}' is not an individual ISO 639-3 language code`;
    }
  }
  if (variant !== undefined && variant !== null && !isLanguageVariant(variant)) {
    return 'Language variant must be "dcv"';
  }
  return null;
}

/** Validate the required `document` field. */
function validateLanguageDocument(value: unknown): string | null {
  if (value === undefined || value === null) {
    return 'Language must include a "document" string';
  }
  if (typeof value !== 'string') {
    return 'Language document must be a string';
  }
  if (value.length > MAX_LANGUAGE_DOCUMENT_LENGTH) {
    return `Language document exceeds maximum length of ${MAX_LANGUAGE_DOCUMENT_LENGTH} characters (got ${value.length})`;
  }
  return null;
}

/**
 * Validate a language object (for create/update requests).
 * Returns an error message if invalid, null if valid.
 */
export function validateLanguage(language: unknown): string | null {
  const obj = asPlainObject(language);
  if (!obj) return 'Language must be a JSON object';

  const scalarError =
    ('name' in obj ? validateLanguageName(obj.name) : null) ??
    validateOptionalString(obj, 'label', MAX_LANGUAGE_LABEL_LENGTH) ??
    validateOptionalBoolean(obj, 'published') ??
    validateLanguageIdentity(obj) ??
    validateLanguageDocument(obj.document);
  if (scalarError) return scalarError;

  return null;
}

/**
 * Sanitize a language's document by stripping control characters.
 * Mirrors the treatment of mode override slot values.
 */
export function sanitizeLanguageDocument(document: string): string {
  return stripControlChars(document);
}

/**
 * Validate a `PUT .../languages-default` request body against the org's
 * current languages. `{name: null}` clears the default; a string must be a
 * valid slug that references an existing entry (published or not — admins
 * may stage an unpublished default; see `OrgLanguages.defaultLanguage`).
 */
export function validateDefaultLanguageUpdate(
  body: unknown,
  orgLanguages: OrgLanguages
): { ok: true; name: string | null } | { ok: false; error: string } {
  const obj = asPlainObject(body);
  if (!obj || !('name' in obj)) {
    return {
      ok: false,
      error: 'Body must be a JSON object with a "name" field (string to set, null to clear)',
    };
  }
  const name = obj.name;
  if (name === null) {
    return { ok: true, name: null };
  }
  const nameError = validateLanguageName(name);
  if (nameError) {
    return { ok: false, error: nameError };
  }
  if (!orgLanguages.languages.some((l) => l.name === name)) {
    return { ok: false, error: `Language '${String(name)}' not found` };
  }
  return { ok: true, name: name as string };
}

// ─── Effective-language resolution ────────────────────────────────────────────

/**
 * Resolve the effective language for a request given a (possibly stale)
 * requested language name. Mirrors `resolveEffectiveMode` so the stale-masking
 * rules stay symmetric across the two surfaces.
 *
 * `effectiveLanguageName` is `undefined` whenever the requested language is
 * missing or unpublished (under the default filter), so downstream consumers
 * never inject a draft document as "active." `languageDocument` is the
 * resolved document when applicable, otherwise `undefined`. `reason`
 * distinguishes missing vs unpublished for log correlation.
 *
 * Admin-origin requests (the worker-set `_is_admin`: `isAdminClient(client_id)` plus an admin-capable key; never a partner API key)
 * pass `options.includeUnpublished = true` so authors can test draft languages
 * from the portal's test chat pane. For those requests a matched draft
 * returns `reason: 'ok'` — end-user requests keep the default filter.
 *
 * Pure: no I/O, no logging. The caller is responsible for emitting any
 * `language_not_found`-style warn log when `reason` is `missing` or
 * `unpublished`, which lets the warning include request-scoped context
 * (request id, isAdmin, etc.).
 */
export function resolveEffectiveLanguage(
  orgLanguages: OrgLanguages,
  requestedLanguageName: string | undefined,
  options?: { includeUnpublished?: boolean }
): {
  effectiveLanguageName: string | undefined;
  languageDocument: string | undefined;
  reason: 'ok' | 'none-requested' | 'missing' | 'unpublished';
} {
  if (!requestedLanguageName) {
    return {
      effectiveLanguageName: undefined,
      languageDocument: undefined,
      reason: 'none-requested',
    };
  }
  const lang = orgLanguages.languages.find((l) => l.name === requestedLanguageName);
  if (!lang) {
    return { effectiveLanguageName: undefined, languageDocument: undefined, reason: 'missing' };
  }
  if (lang.published !== true && options?.includeUnpublished !== true) {
    return {
      effectiveLanguageName: undefined,
      languageDocument: undefined,
      reason: 'unpublished',
    };
  }
  return {
    effectiveLanguageName: requestedLanguageName,
    languageDocument: lang.document,
    reason: 'ok',
  };
}

// ─── Identity (worker#487) ───────────────────────────────────────────────────

/** The code and variant a saved language ends up with. */
export interface LanguageIdentity {
  code?: string;
  variant?: LanguageVariant;
}

/**
 * The `code` and `variant` a save stores, from the incoming body and the
 * stored language (if any). A field the body omits keeps its stored value, so
 * a document-only save never drops them; `null` clears. Clearing the code
 * also clears the variant. A variant without a code is refused.
 */
export function resolveLanguageIdentity(
  existing: Language | undefined,
  incoming: Record<string, unknown>
): { ok: true; identity: LanguageIdentity } | { ok: false; error: string } {
  const code = 'code' in incoming ? (incoming.code as string | null) : existing?.code;
  const variant =
    'variant' in incoming ? (incoming.variant as LanguageVariant | null) : existing?.variant;
  if (!code && 'variant' in incoming && incoming.variant) {
    return { ok: false, error: 'Language variant requires a language code' };
  }
  return { ok: true, identity: identityOf(code, variant) };
}

/** Drop empty fields; a variant only rides along with a code. */
function identityOf(
  code: string | null | undefined,
  variant: LanguageVariant | null | undefined
): LanguageIdentity {
  if (!code) return {};
  return variant ? { code, variant } : { code };
}

/** The registry key of an identity: "arb", or "ind-dcv" with a variant. */
export function languageRegistryKey(identity: LanguageIdentity): string | null {
  if (!identity.code) return null;
  return identity.variant ? `${identity.code}-${identity.variant}` : identity.code;
}
