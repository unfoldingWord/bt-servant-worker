/**
 * Environment bindings for Cloudflare Worker
 */
export interface Env {
  // Environment variables
  ENVIRONMENT: string;
  MAX_ORCHESTRATION_ITERATIONS: string;
  CODE_EXEC_TIMEOUT_MS: string;
  DEFAULT_ORG: string;

  /**
   * `"true"` (trimmed, case-insensitive) ⇒ only ADMIN_API_KEY has super-admin
   * authority; ENGINE_API_KEY gets 403 on admin routes. Unset, blank or
   * `"false"` (default) keeps ENGINE_API_KEY as super admin during the
   * transition; any other value is logged and enforces (fails closed). Has no
   * effect while ADMIN_API_KEY is unset.
   */
  ADMIN_KEY_REQUIRED?: string;

  // Rate limiting (optional - has defaults)
  ADMIN_RATE_LIMIT_MAX?: string;
  ADMIN_RATE_LIMIT_WINDOW_MS?: string;

  /**
   * WhatsApp business number (E.164 digits, no `+`) used to build the per-mode
   * `wa.me` share link embedded in a mode's first-contact welcome (#311). Same
   * var/value the portal reads to render its share panel. Optional: when unset
   * the welcome still goes out but without the share line (see
   * src/utils/mode-welcome.ts).
   */
  WHATSAPP_NUMBER?: string;

  // Claude configuration (optional - has defaults)
  CLAUDE_MODEL?: string;
  CLAUDE_MAX_TOKENS?: string;

  // Model fallback chain (#403) — see src/services/claude/routes.ts.
  /** Tier-2 Claude model on Anthropic's API. Default `claude-opus-4-6`; `""` disables the tier. */
  FALLBACK_CLAUDE_MODEL?: string;
  /** Tier-3 model slug on OpenRouter. Default `anthropic/claude-sonnet-4.6`. */
  OPENROUTER_CLAUDE_MODEL?: string;
  /** Tier-4 (non-Claude) model slug on OpenRouter. Unset ⇒ tier absent. */
  OPENROUTER_ALT_MODEL?: string;
  /** Staging-only outage drill: routes before this id report a synthetic outage. Refused in production. */
  FALLBACK_FORCE_ROUTE?: string;

  // MCP call limits (optional - has defaults)
  MAX_MCP_CALLS_PER_EXECUTION?: string;
  MAX_MCP_CALLS_PER_REQUEST?: string;

  // MCP resilience configuration (optional - has defaults)
  MAX_MCP_RESPONSE_SIZE_BYTES?: string;

  /**
   * Comma-separated MCP server ids whose `_meta["bt/relay"]` blocks are
   * accepted for verbatim relay (#462). Empty/unset ⇒ relay inactive for the
   * turn (no filters, no notes, streaming unchanged).
   */
  RELAY_SERVER_IDS?: string;
  /**
   * Comma-separated mode slugs in which relay may be active (#462). A listed
   * former slug matches while the mode keeps it as an alias. Empty/unset ⇒
   * relay inactive for every turn.
   */
  RELAY_MODES?: string;

  // Queue configuration (optional - has defaults)
  MAX_QUEUE_DEPTH?: string;
  QUEUE_MAX_RETRIES?: string;

  // Secrets (set via wrangler secret put)
  ANTHROPIC_API_KEY: string;
  ENGINE_API_KEY: string;
  /**
   * Dedicated key for the admin routes (`/api/v1/admin/*`). Also passes the
   * global `/api/*` check. Unset, empty or whitespace-only ⇒ behaviour as
   * before the split: the engine key is super admin. Compared trimmed. See
   * src/utils/admin-auth.ts.
   */
  ADMIN_API_KEY?: string;
  OPENAI_API_KEY: string;
  /** OpenRouter key for the two OpenRouter fallback tiers (#403). Unset ⇒ both tiers absent. */
  OPENROUTER_API_KEY?: string;
  /**
   * HMAC key for the tag on every partner API key (admin-portal#354; see
   * src/services/partner-keys/key-material.ts). Lets auth reject a random
   * token without a KV read. Unset ⇒ partner keys can be neither issued nor
   * used. Changing it invalidates every issued key.
   */
  PARTNER_KEY_TAG_SECRET?: string;

  // KV Namespaces
  ORG_ADMIN_KEYS: KVNamespace;
  MCP_SERVERS: KVNamespace;
  ORG_CONFIG: KVNamespace;
  PROMPT_OVERRIDES: KVNamespace;
  /**
   * Partner API keys (admin-portal#354): the auth projection, `key:<sha256>` →
   * record, written only by PARTNER_KEY_STORE; see src/services/partner-keys/.
   */
  API_KEYS: KVNamespace;

  // AI binding
  AI: Ai;

  // R2 Object Storage
  AUDIO_BUCKET: R2Bucket;
  PTXPRINT_BUCKET: R2Bucket;

  // Durable Object bindings
  USER_DO: DurableObjectNamespace;
  /** Single writer for partner API key administration (admin-portal#354). */
  PARTNER_KEY_STORE: DurableObjectNamespace;

  // OpenTelemetry (optional — telemetry is a no-op unless BOTH are set; see
  // src/services/telemetry). Set via `wrangler secret put`.
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  OTEL_COLLECTOR_TOKEN?: string;
  /**
   * HMAC key for the OTLP-path user pseudonym (`user_hash`). Deliberately UNRELATED to
   * bt-servant-telemetry's `PII_HASH_SALT`: that app hashes independently for D1, this one
   * only ever reaches OpenObserve, and the two never meet. See docs/plans/production-otel.md
   * ("Why two hashes cannot double-count"). Unset ⇒ no `user_hash` egresses (fail closed).
   */
  TELEMETRY_USER_ID_SALT?: string;
}

/**
 * Request context passed through the application
 */
export interface RequestContext {
  requestId: string;
  userId: string;
  clientId: string;
  env: Env;
}
