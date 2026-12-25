/**
 * System prompt builder for Claude orchestration
 */

import { ChatCaller, ChatHistoryEntry } from '../../types/engine.js';
import { isPartnerCaller } from '../../utils/chat-validation.js';
import { PromptSlot } from '../../types/prompt-overrides.js';
import { toSingleLine } from '../../types/single-line.js';
import { RegistryChoice, UnmatchedTrigger } from '../classifier/index.js';
import { generateToolCatalog, ToolCatalog } from '../mcp/index.js';

/**
 * Orchestration preferences (subset of full user preferences)
 */
export interface OrchestrationPreferences {
  response_language: string;
  first_interaction: boolean;
}

export interface GroupChatContext {
  /** Whether this is a group or supergroup chat */
  isGroupChat: boolean;
  /** Display name of the current speaker */
  currentSpeaker?: string;
}

/**
 * Description of a turn whose message consisted ONLY of routing triggers
 * (e.g. `@hindi`, `#dbs-coach`) with no other content.
 *
 * The selections have already been applied and persisted by the time this is
 * built — it exists so the orchestrator knows there is no question to answer
 * and should reply with a short confirmation instead of improvising against a
 * bare token. See `pushTriggerOnlyMessageSection`.
 */
export interface TriggerOnlyContext {
  /** Display label of the language applied this turn, if any. */
  language?: string | undefined;
  /** Display label of the mode applied this turn, if any. */
  mode?: string | undefined;
  /** Whether the turn cleared a previously-selected language. */
  clearedLanguage?: boolean | undefined;
  /** Whether the turn cleared a previously-active mode. */
  clearedMode?: boolean | undefined;
}

interface SystemPromptOptions {
  memoryTOC?: string | undefined;
  /**
   * Whether persistent memory is available this turn. Default true. `false`
   * (#392 `suppress_memory`) drops the `memory_instructions` slot and the TOC.
   */
  memoryEnabled?: boolean | undefined;
  clientId?: string | undefined;
  groupContext?: GroupChatContext | undefined;
  isVoiceMessage?: boolean | undefined;
  /**
   * Who authenticated the request (`_caller`, the single source of truth;
   * absent = internal). For a partner API key (admin-portal#354) the Client
   * Platform section says only "a partner app"; the server-set client_id is
   * never interpolated.
   */
  caller?: ChatCaller | undefined;
  /** Per-turn language document to inject into the system prompt */
  languageDocument?: string | undefined;
  /** Set when the user's whole message was routing triggers. */
  triggerOnly?: TriggerOnlyContext | undefined;
  /** Triggers from the user's leading `#<mode>` / `@<language>` tokens that
   *  could not be resolved. When non-empty, the orchestrator is instructed to
   *  compose a contextual "did you mean…" reply. */
  unmatchedTriggers?: UnmatchedTrigger[] | undefined;
  /** Whether the inbound message was directly addressed to the bot. Gateway-supplied;
   *  absent or `true` → behavior unchanged. Explicit `false` injects an Addressed Status
   *  section so the mode can handle ambient voice turns (e.g. story submissions).
   *  Text turns with `false` are short-circuited before reaching the prompt. */
  addressedToBot?: boolean | undefined;
  /** R2 key of the inbound voice message (if any) for this turn. Surfaced to the
   *  prompt so the active mode can index the submission in memory. */
  inboundVoiceKey?: string | undefined;
}

/** Max length for speaker names (prevents prompt bloat). */
const MAX_SPEAKER_LENGTH = 64;

/**
 * Sanitize a speaker name for the prompt, for EVERY caller (Telegram and
 * WhatsApp group names as much as partner apps): square brackets removed (the
 * history prefix is `[name]:`), controls and line breaks of every kind
 * (C0, C1, U+2028/U+2029) and whitespace runs flattened to one space, trimmed,
 * and capped at 64 code points. A name can therefore never start a new prompt
 * line or a heading. Empty → "Unknown". Not a string (a number, an object —
 * anything a client sent) → undefined: there is no name to render, and the
 * caller renders none. This is the ONE type check for speakers; partner keys
 * additionally get a 400 for a non-string speaker at the boundary.
 */
export function sanitizeSpeaker(name: unknown): string | undefined {
  if (typeof name !== 'string') return undefined;
  return toSingleLine(name, MAX_SPEAKER_LENGTH, '[]') || 'Unknown';
}

/**
 * A partner's speaker as the UserDO stores and logs it: the same flattening
 * as sanitizeSpeaker (so at most 64 code points), but nothing to show (blank,
 * or not a string) → undefined, so no name is stored at all. Internal
 * callers' speaker is stored as sent (the prompt sanitizes it either way).
 */
export function normalizeSpeaker(name: unknown): string | undefined {
  if (typeof name !== 'string') return undefined;
  return toSingleLine(name, MAX_SPEAKER_LENGTH, '[]') || undefined;
}

/** `[Name]: ` for a message from a group speaker, or '' when there is none to show. */
export function speakerPrefix(speaker: unknown): string {
  const name = speaker ? sanitizeSpeaker(speaker) : undefined;
  return name === undefined ? '' : `[${name}]: `;
}

/**
 * Discovery-loop guard rail for the ptxprint custom-layout flow.
 *
 * Why: when a user asks for a custom ptxprint layout (line spacing, columns,
 * font, etc.) Claude has been observed to make 4+ back-to-back `docs(...)`
 * calls into ptxprint-mcp groping for the right config keys. Each docs
 * result balloons the conversation context (observed 24–96 KB per call),
 * and by iteration 5–6 the request body crosses ~200 KB, which correlates
 * with silent SSE-consumer hangs in the DO. The orchestrator now caps each
 * tool result at 12 KB and refuses requests >200 KB, but those are the
 * seatbelt; this guidance prevents Claude from driving into the wall in
 * the first place. Only injected when ptxprint-mcp is in the org catalog.
 */
const PTXPRINT_FLOW_GUIDANCE =
  '## ptxprint custom layout flow\n\n' +
  'When a user asks for a custom ptxprint layout (line spacing, columns, fonts, paper size, etc.) ' +
  'that the `generate_scripture_pdf` macro does not cover:\n\n' +
  '- Make AT MOST ONE `docs(...)` call to discover the right config keys per turn. Use a tight, specific ' +
  'query — `docs("linespacing", depth: 1)` not `docs("paragraph layout typography font config recipe", depth: 3)`.\n' +
  '- If the first `docs(...)` result is unclear or you need more, ASK THE USER a clarifying question ' +
  'instead of making another docs call. Each docs result is large and accumulates in conversation history.\n' +
  '- Once you have the recipe and the USFM source from `prepare_usfm_source`, assemble the entire ' +
  '`submit_typeset` payload in a single `execute_code` block and submit it. Do not iterate on the payload — ' +
  'get it right the first time, or ask the user.\n' +
  '- If you cannot complete the request after 3 iterations (counting orchestration turns), STOP and tell ' +
  'the user clearly what you tried and what you need from them. Do not silently keep trying — ' +
  'the conversation will hit a hard size limit and fail with no response to the user.';

const AUDIO_GUIDANCE =
  '## Audio Response (IMPORTANT)\n\n' +
  'You have a `request_audio` tool. You MUST call it when any of these apply:\n' +
  '- The user asks to "hear", "listen to", or "read aloud" something\n' +
  '- The user says "I want to listen to..." or similar\n' +
  '- The user explicitly requests audio, voice, or spoken output\n\n' +
  'Call `request_audio` FIRST, before writing your text response. ' +
  'Your text response will then be automatically converted to speech.';

/**
 * Core voice-friendly writing rules. Shared between the system prompt
 * (voice-to-voice flow) and the request_audio tool result (text-to-audio flow).
 */
export const VOICE_WRITING_RULES =
  'Write for LISTENING, not reading:\n' +
  '- Use natural, conversational language as if speaking to someone\n' +
  '- Do NOT use any markdown formatting — no bold, italic, headers, bullet lists, or code blocks\n' +
  '- Use verbal transitions ("First,", "Now,", "The key thing here is") instead of visual structure\n' +
  '- Keep sentences short and clear — a listener cannot re-read a confusing sentence\n' +
  '- Spell out abbreviations and reference notations that would sound awkward spoken aloud\n' +
  '- For scripture references, say the full book name naturally ("Genesis chapter one, verse one") rather than shorthand\n' +
  '- Summarize key points — oral learners benefit from brief repetition\n' +
  '- Keep your response concise — audio responses over two minutes feel long\n' +
  '- Do NOT narrate your actions (avoid "Let me look that up" or "I\'ll search for that") — just give the answer';

/**
 * Planning-scope rules for voice mode. Prevents Claude from cascading into
 * follow-up tool calls to enrich a voice answer beyond what the user literally
 * asked for. Targets planning (how many tools to call), not tone — the sibling
 * VOICE_WRITING_RULES covers tone. Only injected when isVoiceMessage=true; text
 * mode responses are unchanged.
 */
const VOICE_PLANNING_RULES =
  'Plan for a spoken answer:\n' +
  '- Answer what was asked, nothing more. Use the minimum tool calls needed to answer the literal question.\n' +
  '- Do NOT cascade into follow-up tool calls to enrich the answer. Example: if the user asks for a LIST of items, give the list — do not then fetch per-item details for each one. If the user wants details, they will ask.\n' +
  '- Multiple tool calls ARE fine when they are required to answer the literal question (e.g., fetching two translations to compare them). The rule is: no enrichment beyond what was asked.\n' +
  '- A brief answer that ends with "Would you like me to go deeper on any of these?" is better than a comprehensive answer that blows past the original question.';

const VOICE_RESPONSE_GUIDANCE =
  '## Voice Response Mode (ACTIVE)\n\n' +
  'The user sent a voice message and will hear your response as spoken audio.\n\n' +
  VOICE_WRITING_RULES +
  '\n\n' +
  VOICE_PLANNING_RULES;

// Non-overridable rendering contract. Downstream clients (web, WhatsApp) parse
// Claude's output for media URLs and render them natively — this rule set is
// the wire format between the worker and those clients. Do not move this into
// a prompt-override slot: an org accidentally clobbering it breaks inline
// media rendering across every conversation for that org.
//
// Not injected in voice mode: VOICE_WRITING_RULES forbids markdown, and the
// TTS path strips markdown before synthesis — so emitting media URLs in
// markdown shapes there would either contradict the voice guidance or lose
// the URL entirely when it reaches the user as audio.
const MEDIA_FORMATTING_RULES =
  '## Media URL formatting (REQUIRED)\n\n' +
  'When referencing a URL returned by a tool, use EXACTLY these formats:\n\n' +
  '- **Image URLs** ending in `.jpg`, `.jpeg`, `.png`, `.webp`, or `.gif` → use markdown image syntax: `![descriptive alt text](url)`. ' +
  'NEVER use link syntax `[text](url)` for an image URL. NEVER emit a bare image URL.\n' +
  '- **Video URLs** ending in `.mp4`, `.webm`, `.mov`, `.m4v`, or `.ogv` → use markdown link syntax: `[descriptive label](url)`. ' +
  'NEVER wrap a video URL with `!` (never `![…](url.mp4)`). NEVER emit a bare video URL.\n\n' +
  '## Never invent URLs\n\n' +
  "You may ONLY reference media URLs that were explicitly present in a tool's return value.\n" +
  '- If a tool result has an empty or missing field for a media item (e.g., `Video:` with no URL), DO NOT emit a reference for that item. ' +
  'Skip it or say "no video available for this passage."\n' +
  '- NEVER construct a URL by pattern-matching from another field (e.g., do not derive a video URL from a photo URL by swapping path segments like `photos/…` → `videos/…`).\n' +
  '- Copy URLs verbatim from tool output.';

// Non-overridable grounding rule (portal #342). The model only ever sees a
// catalog of tools, never of versions, so without this it lists Bible versions
// from training-data recall and offers substitutes no server holds. Kept
// server-agnostic on purpose: which servers and versions exist is the pool's
// business, not this string's. Injected in voice mode too — a spoken answer
// can name an unavailable version just as easily as a written one.
//
// The cross-server check is deliberately conditioned on the user naming a
// version. The unconditioned wording that shipped in #446 ("If one server does
// not have a requested version, check the other scripture servers") was read by
// the model as "fetch every passage from both servers": on prod, 2026-11-03,
// the share of ordinary turns fetching the same passage from two servers went
// from 12% to 25% at the deploy and median turn time roughly doubled. The
// explicit one-server default below closes that reading without weakening the
// never-invent guarantee that admin-portal#342 needed.
const RESOURCE_AVAILABILITY_RULES =
  '## Never invent resource availability\n\n' +
  'Only name a Bible version or other resource as available if a tool returned it during this turn. ' +
  'Knowing that a version exists is not evidence that you have it.\n' +
  '- When the user asks which versions are available, call the version-listing tool of each scripture server in the tool catalog and answer from those results.\n' +
  '- When the user asks for a passage in a named version and the server you tried does not have that version, check the other scripture servers before telling the user it is unavailable.\n' +
  '- For an ordinary passage request with no version named, fetch it from one server. Do not fetch the same passage from a second server to compare or confirm; the first result is the answer.\n' +
  '- NEVER offer a substitute version that no tool returned. If you could not check, say so instead of guessing.';

/** Build the client platform + client_instructions section. */
function buildClientSection(
  clientId: string | undefined,
  clientInstructions: string,
  partnerCaller: boolean
): string {
  const parts: string[] = [];
  if (clientId) {
    // Partner requests: the model is told only that it is a partner app,
    // decided from `_caller` (never from a client_id prefix).
    const platform = partnerCaller ? 'a partner app' : clientId;
    parts.push(`## Client Platform\nThe user is communicating via: ${platform}`);
  }
  parts.push(clientInstructions);
  return parts.join('\n\n');
}

/** Build the group chat context section, or null if not a group chat. */
function buildGroupSection(groupContext: GroupChatContext | undefined): string | null {
  if (!groupContext?.isGroupChat) return null;
  const lines = [
    '## Group Chat Context',
    'You are in a group conversation. Messages come from different participants.',
  ];
  const safe = groupContext.currentSpeaker
    ? sanitizeSpeaker(groupContext.currentSpeaker)
    : undefined;
  if (safe !== undefined) {
    lines.push(`The current speaker is: ${safe}.`);
    lines.push('Address the current speaker by name when responding.');
  }
  lines.push('Previous messages show [Speaker Name] attribution.');
  return lines.join('\n');
}

/** Build conditional tail sections (preferences, history context, first interaction). */
function buildConditionalSections(
  preferences: OrchestrationPreferences,
  history: ChatHistoryEntry[]
): string[] {
  const sections: string[] = [];
  if (preferences.response_language !== 'en') {
    sections.push(
      `## User Preferences\n\nRespond in ${preferences.response_language} when possible.`
    );
  }
  if (history.length > 0) {
    sections.push(
      '## Recent Conversation Context\nThe user has been in conversation. Consider this context when responding.'
    );
  }
  if (preferences.first_interaction) {
    sections.push("This is the user's first interaction. Briefly welcome them.");
  }
  return sections;
}

/**
 * Inject the per-turn language guidance section if a language document is active.
 *
 * The document is org-authored content and is passed through verbatim. What it
 * does or does not instruct — including whether to reply in that language — is
 * the org's call to write into the document, not this builder's to inject.
 */
function pushLanguageSection(sections: string[], languageDocument: string | undefined): void {
  if (languageDocument) {
    sections.push(`## Language Guidance\n\n${languageDocument}`);
  }
}

/** Format an available-option list as `name ("label"), name2 ("label2"), …` */
function formatAvailableOptions(
  options: ReadonlyArray<{ name: string; label?: string | undefined }>
): string {
  if (options.length === 0) return '(none configured)';
  return options.map((o) => (o.label ? `${o.name} ("${o.label}")` : o.name)).join(', ');
}

const KIND_SIGIL: Record<UnmatchedTrigger['kind'], string> = { mode: '#', language: '@' };
const KIND_LABEL_PLURAL: Record<UnmatchedTrigger['kind'], string> = {
  mode: 'modes',
  language: 'languages',
};

/**
 * worker#487: an `@name` that matched several published languages in the
 * global registry. This one is a clear routing attempt, so the model always
 * asks the user to pick; nothing was applied this turn.
 */
function formatRegistryChoices(rawToken: string, choices: RegistryChoice[]): string {
  const list = choices.map((c) => `\`@${c.key}\` ${c.label || c.language} (${c.org})`).join('; ');
  return (
    `- "@${rawToken}" matches several published languages: ${list}. No language was ` +
    `switched. Ask the user which one they want, and tell them to send its code ` +
    `(for example \`@${choices[0]?.key ?? ''}\`) to switch. Then answer their question.`
  );
}

/**
 * Inject the unrecognized-triggers directive so the orchestrator can compose
 * a contextual "did you mean…" reply for tokens the deterministic classifier
 * could not resolve. Only emitted when at least one token failed to match.
 */
function pushUnmatchedTriggersSection(
  sections: string[],
  unmatchedTriggers: UnmatchedTrigger[] | undefined
): void {
  if (!unmatchedTriggers || unmatchedTriggers.length === 0) return;

  const lines: string[] = [
    '## Unrecognized Triggers',
    '',
    "The user's message began with one or more `#` or `@` tokens that did not match any " +
      'configured mode or language. They are reported below for context only.',
    '',
    "**Default: stay silent about them and just answer the user's question normally.** Most of " +
      'the time these tokens are not routing directives at all — they are email addresses ' +
      '(`@gmail.com`), social hashtags (`#hashtag`), casual addressee mentions (`@team`, ' +
      '`@john`), list markers (`#1`), or other coincidental uses of `#`/`@`. Treat them as ' +
      'incidental and proceed as if the user had not used the sigil at all. Do NOT add a ' +
      "'heads up' or 'I noticed' note in these cases.",
    '',
    'Only acknowledge an unrecognized trigger when the user clearly seems to be trying to ' +
      'switch modes or languages — for example, they explicitly ask which modes or languages ' +
      'exist, or the rest of the message reads like a routing directive (`#fya-cooch please ' +
      'help me translate...`). When you do acknowledge one, name the token, list the ' +
      'available options for that kind, suggest the closest plausible intent if one is ' +
      "obvious, then answer the user's actual question in the same response.",
    '',
  ];

  for (const t of unmatchedTriggers) {
    const sigil = KIND_SIGIL[t.kind];
    const optionsLabel = KIND_LABEL_PLURAL[t.kind];
    if (t.registryCandidates && t.registryCandidates.length > 0) {
      lines.push(formatRegistryChoices(t.rawToken, t.registryCandidates));
      continue;
    }
    lines.push(
      `- Unrecognized ${sigil}${t.kind}: "${t.rawToken}". Available ${optionsLabel}: ${formatAvailableOptions(t.availableOptions)}.`
    );
  }

  sections.push(lines.join('\n'));
}

/**
 * Build the full system prompt with tool catalog and user context.
 *
 * Assembly order:
 *   [identity] → [methodology] → [tool_guidance] → [tool catalog] →
 *   [instructions] → [client_instructions] → [group context] →
 *   [language guidance] →
 *   [memory_instructions + TOC] → [audio guidance] → [voice guidance] →
 *   [user preferences] → [conversation context] → [first interaction] →
 *   [resource availability rules (non-overridable)] →
 *   [media formatting rules (non-overridable, text mode only)] → [closing]
 */
/** Push memory, audio, ptxprint, and voice sections in their declared order. */
function pushMiddleSections(
  sections: string[],
  resolvedPromptValues: Required<Record<PromptSlot, string>>,
  catalog: ToolCatalog,
  opts: Pick<SystemPromptOptions, 'memoryTOC' | 'isVoiceMessage' | 'memoryEnabled'>
): void {
  const { memoryTOC, isVoiceMessage } = opts;
  // #392: with memory suppressed, the model is told nothing about memory —
  // no instructions slot, no TOC — because the memory tools are not
  // registered for the turn either (see buildAllTools).
  if (opts.memoryEnabled !== false) {
    sections.push(resolvedPromptValues.memory_instructions);
    if (memoryTOC) sections.push(memoryTOC);
  }
  sections.push(AUDIO_GUIDANCE);
  if (catalog.tools.some((t) => t.serverId === 'ptxprint-mcp')) {
    sections.push(PTXPRINT_FLOW_GUIDANCE);
  }
  if (isVoiceMessage) sections.push(VOICE_RESPONSE_GUIDANCE);
}

/**
 * Inject the trigger-only directive when the user's entire message was routing
 * tokens (`@hindi`, `#dbs-coach`, `@clear`).
 *
 * Without this the model would see a bare `@hindi` as the user turn — the raw
 * token is preserved as the turn precisely because an empty one is rejected by
 * the API (#360) — and would have to guess what it means. The section tells it
 * the switch already happened and that the only appropriate reply is a short
 * confirmation.
 */
function pushTriggerOnlyMessageSection(
  sections: string[],
  triggerOnly: TriggerOnlyContext | undefined
): void {
  if (!triggerOnly) return;

  const applied: string[] = [];
  if (triggerOnly.mode) applied.push(`- Mode is now: **${triggerOnly.mode}**`);
  if (triggerOnly.clearedMode) applied.push('- Mode was cleared, back to the default assistant');
  // "Selected language", not "response language": the selection loads that
  // language's guidance document and nothing more. Claiming it changes the
  // reply language would promise behavior this system does not implement.
  if (triggerOnly.language) applied.push(`- Selected language is now: **${triggerOnly.language}**`);
  if (triggerOnly.clearedLanguage) {
    applied.push('- Language selection was cleared, back to the default');
  }

  sections.push(
    [
      '## Trigger-Only Message',
      '',
      "The user's message consisted ONLY of routing tokens — no question, no request. The " +
        'tokens have ALREADY been applied and saved; nothing further is required of you to ' +
        'make them take effect. What changed:',
      '',
      ...applied,
      '',
      '**Reply with a single short sentence confirming the change, and nothing else.** Do not ' +
        'call any tools, do not look anything up, do not answer the previous turn again, and ' +
        'do not ask what they would like to do next — they will tell you.',
    ].join('\n')
  );
}

/**
 * The system prompt, split into a cacheable prefix and a per-request remainder
 * (issue #333).
 *
 * Prompt caching is a prefix match: the API caches everything from the start of
 * the request up to a `cache_control` breakpoint, and a single differing byte
 * before that point invalidates the whole entry. So the prompt has to be cut
 * into "identical for everyone in this org+mode" and "differs per request".
 *
 * `stable` is that shared prefix — the org's configured prompt slots plus the
 * MCP tool catalog. It is the same bytes for every user, every client and every
 * conversation in an (org, mode), which is what makes the cache entry worth
 * writing. `volatile` is everything downstream of it.
 *
 * NOTHING IS REORDERED. The cut lands on a seam that already existed in the
 * assembly order below, and `stable + volatile` reproduces `buildSystemPrompt()`
 * byte for byte — see `tests/unit/prompt-caching.test.ts`. The savings come
 * from marking the prefix cacheable, not from rewriting the prompt.
 *
 * The `'\n\n'` section separator is carried as the LEADING characters of
 * `volatile` rather than re-joined by the caller. Putting it in the join would
 * let a lost separator pass an equality test that re-adds it.
 */
export interface SystemPromptBlocks {
  /** org/mode-scoped prefix; carries the cache breakpoint. */
  stable: string;
  /** Per-request remainder, separator-prefixed. Empty string when there is none. */
  volatile: string;
}

export function buildSystemPromptBlocks(
  catalog: ToolCatalog,
  preferences: OrchestrationPreferences,
  history: ChatHistoryEntry[],
  resolvedPromptValues: Required<Record<PromptSlot, string>>,
  options?: SystemPromptOptions
): SystemPromptBlocks {
  const { memoryTOC, memoryEnabled, clientId, groupContext, isVoiceMessage, caller } =
    options ?? {};

  // ── Cacheable: derived only from org/mode config and the MCP catalog ──
  const stableSections: string[] = [
    resolvedPromptValues.identity,
    resolvedPromptValues.methodology,
    resolvedPromptValues.tool_guidance,
    generateToolCatalog(catalog),
    resolvedPromptValues.instructions,
  ];

  // ── Per-request: anything that can differ between two users or two turns ──
  // `buildClientSection` leads because it interpolates `clientId`. That drags
  // the otherwise-stable `client_instructions` slot across the line with it;
  // recovering those tokens needs actual prompt reordering and is deliberately
  // out of scope here (see docs/plans/prompt-caching.md).
  const sections: string[] = [
    buildClientSection(clientId, resolvedPromptValues.client_instructions, isPartnerCaller(caller)),
  ];

  const groupSection = buildGroupSection(groupContext);
  if (groupSection) sections.push(groupSection);

  pushLanguageSection(sections, options?.languageDocument);
  pushAddressedStatusSection(sections, options?.addressedToBot);
  pushInboundVoiceSection(sections, options?.inboundVoiceKey);
  pushUnmatchedTriggersSection(sections, options?.unmatchedTriggers);
  pushTriggerOnlyMessageSection(sections, options?.triggerOnly);

  pushMiddleSections(sections, resolvedPromptValues, catalog, {
    memoryTOC,
    isVoiceMessage,
    memoryEnabled,
  });
  sections.push(...buildConditionalSections(preferences, history));
  sections.push(RESOURCE_AVAILABILITY_RULES);
  if (!isVoiceMessage) {
    sections.push(MEDIA_FORMATTING_RULES);
  }
  sections.push(resolvedPromptValues.closing);

  return {
    stable: stableSections.join('\n\n'),
    volatile: sections.length > 0 ? `\n\n${sections.join('\n\n')}` : '',
  };
}

export function buildSystemPrompt(
  catalog: ToolCatalog,
  preferences: OrchestrationPreferences,
  history: ChatHistoryEntry[],
  resolvedPromptValues: Required<Record<PromptSlot, string>>,
  options?: SystemPromptOptions
): string {
  const blocks = buildSystemPromptBlocks(
    catalog,
    preferences,
    history,
    resolvedPromptValues,
    options
  );
  return blocks.stable + blocks.volatile;
}

/**
 * Inject an `## Addressed Status` section ONLY when the gateway explicitly
 * marked the inbound message as not addressed to the bot.  After the
 * ambient-text short-circuit in processChat(), only audio turns can reach
 * this point with `addressedToBot === false`.  The section lets the mode
 * decide how to handle ambient voice (e.g. spoken-mode treats it as a story
 * submission during Step 0 but ignores it in later phases).
 */
function pushAddressedStatusSection(sections: string[], addressedToBot: boolean | undefined): void {
  if (addressedToBot !== false) return;
  const text =
    '## Addressed Status\n\n' +
    'This message was NOT directly addressed to you (it is ambient group ' +
    "chatter). Defer to the mode's `client_instructions` for whether and " +
    'how to respond. If the mode instructs you to stay silent for ' +
    'non-addressed turns, produce an empty response.';
  sections.push(text);
}

/**
 * Inject an `## Inbound Voice Submission` section when this turn’s
 * `user_message` came from a transcribed voice message that we archived in
 * R2. Surfaces the R2 key so the active mode can record it (e.g.
 * spoken-mode’s `## Story Submissions` index).
 */
function pushInboundVoiceSection(sections: string[], inboundVoiceKey: string | undefined): void {
  if (!inboundVoiceKey) return;
  sections.push(
    '## Inbound Voice Submission\n\n' +
      `This turn’s message was a voice message; the original recording is archived in R2 at key \`${inboundVoiceKey}\`. ` +
      'If the active mode’s instructions ask you to index voice submissions (e.g. spoken-mode’s Story Collection phase), include this key in the relevant memory entry.'
  );
}

/**
 * Convert chat history to Anthropic message format
 *
 * @param history - Full chat history from storage
 * @param maxForLLM - Maximum number of turns to include (for token efficiency)
 */
export function historyToMessages(
  history: ChatHistoryEntry[],
  maxForLLM?: number
): Array<{ role: 'user' | 'assistant'; content: string }> {
  // Truncate history to most recent entries if limit is specified
  const truncated = maxForLLM !== undefined ? history.slice(-maxForLLM) : history;

  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];

  for (const entry of truncated) {
    const userContent = `${speakerPrefix(entry.speaker)}${entry.user_message}`;
    messages.push({ role: 'user', content: userContent });
    messages.push({ role: 'assistant', content: entry.assistant_response });
  }

  return messages;
}
