/**
 * Org ids starting with `__` are reserved for worker-internal keys that share
 * a KV namespace with per-org data: the global MCP server pool
 * (`__global__`), the language registry (`__language_registry__…`) and the
 * model-route breaker (`__route_health__:…`). Admin routes that take an org id
 * from the request refuse them, so an "org" can never read or write one of
 * those keys. No real org id starts with `__` (org ids for partner keys must
 * start with a letter or digit).
 */
export const RESERVED_ORG_PREFIX = '__';

export function isReservedOrgId(org: string): boolean {
  return org.startsWith(RESERVED_ORG_PREFIX);
}

export const RESERVED_ORG_ERROR = `Org ids starting with "${RESERVED_ORG_PREFIX}" are reserved`;
