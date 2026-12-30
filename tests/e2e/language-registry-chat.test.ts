/**
 * E2E (worker#487 PR B): chat resolution through the global language
 * registry, through the real UserDO and its PROMPT_OVERRIDES binding.
 *
 * Asserts on the captured Anthropic request's `system` text, as
 * language-document-injection.test.ts does. Registry keys and owner lists are
 * seeded straight into the shared e2e KV (isolatedStorage is off), with codes
 * from ISO 639-3's local-use range (qaa–qtz) and orgs unique to this file, and
 * removed after each test so no other file's registry listing sees them.
 */
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest } from '../../src/types/engine.js';
import type { OrgLanguages } from '../../src/types/languages.js';
import {
  buildChatBody,
  postChatFinal,
  setupAnthropicFetchCapture,
} from '../helpers/anthropic-capture.js';

vi.mock('@anthropic-ai/sdk', () => ({ default: vi.fn() }));

const OWNER_A = 'e2e-reg-chat-owner-a';
const OWNER_B = 'e2e-reg-chat-owner-b';
const seeded = new Set<string>();

const marker = (org: string, slug: string) => `REGISTRY_DOC_${org}_${slug}`.replace(/-/g, '_');

/** Seed `code` as owned by org/slug: the registry key (value + metadata) and the owner's list. */
async function own(org: string, slug: string, code: string, label: string, published = true) {
  const e = { org, language: slug, code, label, updatedAt: '2026-12-25T00:00:00Z' };
  const regKey = `__language_registry__:${code}`;
  await env.PROMPT_OVERRIDES.put(regKey, JSON.stringify({ version: 2, entry: e }), { metadata: e });
  seeded.add(regKey);
  const listKey = `${org}:languages`;
  const list = ((await env.PROMPT_OVERRIDES.get(listKey, 'json')) as OrgLanguages | null) ?? {
    languages: [],
  };
  list.languages = list.languages.filter((l) => l.name !== slug);
  list.languages.push({
    name: slug,
    label,
    document: `## Tone\n${marker(org, slug)}`,
    published,
    code,
  });
  await env.PROMPT_OVERRIDES.put(listKey, JSON.stringify(list));
  seeded.add(listKey);
}

/** The request org's own languages, as the worker passes them to the DO. */
function body(message: string, orgLanguages: OrgLanguages = { languages: [] }): ChatRequest {
  return buildChatBody(
    { message },
    { client_id: 'web-client', user_id: 'e2e-registry-chat-user', _org_languages: orgLanguages }
  );
}

let stub: DurableObjectStub;
let captured: ReturnType<typeof setupAnthropicFetchCapture>;

beforeEach(() => {
  stub = env.USER_DO.get(env.USER_DO.newUniqueId());
  captured = setupAnthropicFetchCapture();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([...seeded].map((k) => env.PROMPT_OVERRIDES.delete(k)));
  seeded.clear();
});

describe('registry resolution in chat: codes and names (worker#487 PR B)', () => {
  it('@code serves another org’s published language, strips the token, and remembers it', async () => {
    await own(OWNER_A, 'qaa-lang', 'qaa', 'Qaa Speech');
    const res = await postChatFinal(stub, body('@qaa please help'));
    expect(res.status).toBe(200);
    expect(captured.calls[0]?.system).toContain(marker(OWNER_A, 'qaa-lang'));
    expect(captured.calls[0]?.system).not.toContain('Unrecognized @language');

    await postChatFinal(stub, body('a second turn with no token'));
    expect(captured.calls[1]?.system).toContain(marker(OWNER_A, 'qaa-lang'));
  });

  it('the request org’s own language with that code wins over the registry', async () => {
    await own(OWNER_A, 'qaa-lang', 'qaa', 'Qaa Speech');
    const mine: OrgLanguages = {
      languages: [
        { name: 'my-qaa', document: '## Tone\nMY_OWN_QAA_DOC', published: true, code: 'qaa' },
      ],
    };
    await postChatFinal(stub, body('@qaa hi', mine));
    expect(captured.calls[0]?.system).toContain('MY_OWN_QAA_DOC');
    expect(captured.calls[0]?.system).not.toContain(marker(OWNER_A, 'qaa-lang'));
  });

  it('@name with several registry matches lists them and switches nothing', async () => {
    await own(OWNER_A, 'quokkan-north', 'qab', 'Quokkan North');
    await own(OWNER_B, 'quokkan-south', 'qac', 'Quokkan South');
    await postChatFinal(stub, body('@quokkan which one?'));
    const system = captured.calls[0]?.system ?? '';
    expect(system).toContain('"@quokkan" matches several published languages');
    expect(system).toContain('`@qab` Quokkan North');
    expect(system).toContain('`@qac` Quokkan South');
    expect(system).not.toContain(marker(OWNER_A, 'quokkan-north'));
    expect(system).not.toContain(marker(OWNER_B, 'quokkan-south'));
  });

  it('logs a pick list with counts only, never the typed token (worker#542)', async () => {
    await own(OWNER_A, 'quokkan-north', 'qab', 'Quokkan North');
    await own(OWNER_B, 'quokkan-south', 'qac', 'Quokkan South');
    const logSpy = vi.spyOn(console, 'log');
    await postChatFinal(stub, body('@quokkan which one?'));
    const lines = logSpy.mock.calls
      .map((a) => String(a[0]))
      .filter((l) => l.includes('"language_registry_pick_list"'));
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(entry.candidate_count).toBe(2);
    expect(entry.candidate_bucket).toBe('2');
    expect(lines[0]?.toLowerCase()).not.toContain('quokkan');
    expect(lines[0]).not.toContain('qab');
  });
});

describe('registry resolution in chat: saved picks and stale entries (worker#487 PR B)', () => {
  it('a saved registry pick follows a transfer to the new owner', async () => {
    await own(OWNER_A, 'qad-lang', 'qad', 'Qad Speech');
    await postChatFinal(stub, body('@qad first'));
    expect(captured.calls[0]?.system).toContain(marker(OWNER_A, 'qad-lang'));

    await own(OWNER_A, 'qad-lang', 'qad', 'Qad Speech', false);
    await own(OWNER_B, 'qad-new', 'qad', 'Qad Speech');
    await postChatFinal(stub, body('after the transfer'));
    expect(captured.calls[1]?.system).toContain(marker(OWNER_B, 'qad-new'));
    expect(captured.calls[1]?.system).not.toContain(marker(OWNER_A, 'qad-lang'));
  });

  it('a stale registry entry (owner copy unpublished) is never served', async () => {
    await own(OWNER_A, 'qae-lang', 'qae', 'Qae Speech', false);
    await postChatFinal(stub, body('@qae hello'));
    expect(captured.calls[0]?.system).not.toContain(marker(OWNER_A, 'qae-lang'));
    expect(captured.calls[0]?.system).toContain('Unrecognized @language: "qae"');
  });

  it('a saved own-org slug whose copy is now a draft follows its code', async () => {
    const published: OrgLanguages = {
      languages: [
        { name: 'home-qaf', document: '## Tone\nHOME_QAF_DOC', published: true, code: 'qaf' },
      ],
    };
    await postChatFinal(stub, body('@home-qaf first', published));
    expect(captured.calls[0]?.system).toContain('HOME_QAF_DOC');

    await own(OWNER_B, 'qaf-new', 'qaf', 'Qaf Speech');
    const draft: OrgLanguages = {
      languages: [
        { name: 'home-qaf', document: '## Tone\nHOME_QAF_DOC', published: false, code: 'qaf' },
      ],
    };
    await postChatFinal(stub, body('after it moved', draft));
    expect(captured.calls[1]?.system).toContain(marker(OWNER_B, 'qaf-new'));
    expect(captured.calls[1]?.system).not.toContain('HOME_QAF_DOC');
  });

  it('an unrelated @token behaves exactly as before (no registry match)', async () => {
    await postChatFinal(stub, body('@team hello there'));
    expect(captured.calls[0]?.system).toContain('Unrecognized @language: "team"');
  });
});
