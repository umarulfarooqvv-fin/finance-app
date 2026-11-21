import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import { chainFor, parseFallbacks } from '@/lib/ai/chain';
import { readReceipts } from '@/lib/ai/vision';
import { transcribeToEnglish } from '@/lib/ai/transcribe';
import { askProvider } from '@/lib/ai/providers';
import { allLimited, bookFrom, describeChain, type AiUsage } from '@/lib/ai/usage';

/* ===========================================================================
   Several free providers per task, the next taking over when one is at its
   limit or fails. See src/lib/ai/chain.ts.
   =========================================================================== */

const GROQ = {
  IMPORT_AI: 'openai-compatible',
  IMPORT_AI_BASE_URL: 'https://api.groq.com/openai/v1',
  IMPORT_AI_KEY: 'gk',
  IMPORT_AI_MODEL: 'qwen-vision',
};
const NOW = '2026-11-21T10:00:00';

/** Everything a chain reads, cleared, then these set. */
const BLANK: Record<string, string | undefined> = {
  IMPORT_AI: undefined, IMPORT_AI_BASE_URL: undefined, IMPORT_AI_KEY: undefined, IMPORT_AI_MODEL: undefined,
  IMPORT_AI_FALLBACKS: undefined, ENTRY_AI: undefined, ENTRY_AI_BASE_URL: undefined, ENTRY_AI_KEY: undefined,
  ENTRY_AI_MODEL: undefined, ENTRY_AI_FALLBACKS: undefined, VOICE_AI: undefined, VOICE_AI_BASE_URL: undefined,
  VOICE_AI_KEY: undefined, VOICE_AI_MODEL: undefined, VOICE_AI_FALLBACKS: undefined, GEMINI_API_KEY: undefined,
  GROQ_API_KEY: undefined, OPENROUTER_API_KEY: undefined, ANTHROPIC_API_KEY: undefined,
  IMPORT_AI_RETRY_PAUSE_MS: '0',
};

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const all = { ...BLANK, ...vars };
  const had: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(all)) {
    had[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try { await fn(); } finally {
    for (const [k, v] of Object.entries(had)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

/** Answer by address: each provider its own reply. Records the order asked. */
function stubBy(replies: Record<string, { status: number; body: unknown; headers?: Record<string, string> }>) {
  const asked: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const u = String(url);
    const key = Object.keys(replies).find((k) => u.includes(k));
    asked.push(key ?? u);
    const r = key ? replies[key]! : { status: 500, body: { error: 'unexpected' } };
    return new Response(JSON.stringify(r.body), { status: r.status, headers: r.headers ?? {} });
  }) as typeof fetch;
  return { asked, restore: () => { globalThis.fetch = original; } };
}

const IMAGE = { bytes: new Uint8Array([1, 2, 3]).buffer, mime: 'image/jpeg' };
const ROWS = '14/09/2026 | 450.00 | Fi | Food | Canteen';
const DAILY_LIMIT = {
  status: 429,
  body: { error: { message: 'Rate limit reached on requests per day (RPD): Limit 1000, Used 1000. Please try again in 2h13m5s.' } },
};
const geminiSays = (text: string) => ({ status: 200, body: { candidates: [{ content: { parts: [{ text }] } }] } });

describe('building a chain', () => {
  test('the existing settings alone are a chain of one — nothing changes for them', () => {
    const links = chainFor('vision', { ...GROQ });
    assert.equal(links.length, 1);
    assert.equal(links[0]!.label, 'api.groq.com (qwen-vision)');
  });

  test('a Gemini key adds Gemini behind a task that is already on', () => {
    const links = chainFor('vision', { ...GROQ, GEMINI_API_KEY: 'gm' });
    assert.deepEqual(links.map((l) => l.name), ['Groq', 'Gemini']);
    assert.equal(links[1]!.model, 'gemini-flash-lite-latest');
  });

  test('a key never switches a task ON — photo reading adds entries, that is the owner’s call', () => {
    assert.deepEqual(chainFor('vision', { GEMINI_API_KEY: 'gm' }), []);
    assert.deepEqual(chainFor('entry', { GEMINI_API_KEY: 'gm' }), []);
  });

  test('off means off, backups included', () => {
    assert.deepEqual(chainFor('vision', { IMPORT_AI: 'off', GEMINI_API_KEY: 'gm', IMPORT_AI_FALLBACKS: 'gemini:x' }), []);
    assert.deepEqual(chainFor('voice', { ...GROQ, VOICE_AI: 'off', GEMINI_API_KEY: 'gm' }), []);
  });

  test('listed backups come in order; a model id keeps its own colons', () => {
    const links = chainFor('vision', {
      ...GROQ,
      GEMINI_API_KEY: 'gm',
      OPENROUTER_API_KEY: 'or',
      IMPORT_AI_FALLBACKS: 'openrouter:meta/vision:free, gemini:gemini-2.5-flash',
    });
    assert.deepEqual(links.map((l) => `${l.name}|${l.model}`), [
      'Groq|qwen-vision', 'OpenRouter|meta/vision:free', 'Gemini|gemini-2.5-flash',
    ]);
    assert.equal(links[1]!.baseUrl, 'https://openrouter.ai/api/v1');
  });

  test('a backup without its key is left out, not left to fail when needed', () => {
    const links = chainFor('vision', { ...GROQ, IMPORT_AI_FALLBACKS: 'openrouter:x:free, nonsense:y, gemini:z' });
    assert.equal(links.length, 1);
  });

  test('a Groq backup reuses the Groq key the first link already has', () => {
    const first = chainFor('vision', { ...GROQ })[0]!;
    const [l] = parseFallbacks('groq:other-model', {}, first);
    assert.equal(l?.apiKey, 'gk');
  });

  test('voice: Whisper on the photo provider, then Gemini; never Claude, which takes no audio', () => {
    const links = chainFor('voice', {
      ...GROQ, GEMINI_API_KEY: 'gm', ANTHROPIC_API_KEY: 'a', VOICE_AI_FALLBACKS: 'anthropic:c, gemini:gemini-flash-latest',
    });
    assert.deepEqual(links.map((l) => `${l.name}|${l.model}`), ['Groq|whisper-large-v3', 'Gemini|gemini-flash-latest']);
  });
});

describe('reading a photo when the first provider is out', () => {
  test('Groq at its daily limit → Gemini reads it, and both allowances come back', async () => {
    await withEnv({ ...GROQ, GEMINI_API_KEY: 'gm' }, async () => {
      const s = stubBy({ 'api.groq.com': DAILY_LIMIT, generativelanguage: geminiSays(ROWS) });
      try {
        const r = await readReceipts([IMAGE]);
        assert.equal(r.ok, true);
        assert.equal(r.ok && r.text, ROWS);
        assert.equal(r.ok && r.by, 'Gemini (gemini-flash-lite-latest)');
        assert.deepEqual(s.asked, ['api.groq.com', 'generativelanguage'], 'the daily limit is not retried');
        assert.ok(r.usages?.[0]?.limitedUntil, 'Groq’s limit is kept, to be skipped next time');
      } finally { s.restore(); }
    });
  });

  test('a provider known to be at its limit is skipped without spending a request', async () => {
    await withEnv({ ...GROQ, GEMINI_API_KEY: 'gm' }, async () => {
      const book = { 'api.groq.com (qwen-vision)': { provider: 'api.groq.com (qwen-vision)', at: NOW, limitedUntil: '2099-01-01T00:00:00' } };
      const s = stubBy({ generativelanguage: geminiSays(ROWS) });
      try {
        const r = await readReceipts([IMAGE], undefined, book);
        assert.equal(r.ok, true);
        assert.deepEqual(s.asked, ['generativelanguage']);
      } finally { s.restore(); }
    });
  });

  test('a refusal (bad key) also hands over — a backup that works beats an error', async () => {
    await withEnv({ ...GROQ, GEMINI_API_KEY: 'gm' }, async () => {
      const s = stubBy({ 'api.groq.com': { status: 401, body: { error: 'invalid key' } }, generativelanguage: geminiSays(ROWS) });
      try { assert.equal((await readReceipts([IMAGE])).ok, true); } finally { s.restore(); }
    });
  });

  test('every provider out → "limited", so the photo waits instead of being marked failed', async () => {
    await withEnv({ ...GROQ, GEMINI_API_KEY: 'gm' }, async () => {
      const s = stubBy({ 'api.groq.com': DAILY_LIMIT, generativelanguage: DAILY_LIMIT });
      try {
        const r = await readReceipts([IMAGE]);
        assert.equal(r.ok, false);
        assert.equal(!r.ok && r.limited, true);
        assert.match(!r.ok ? r.error : '', /Every AI provider is at its limit/);
      } finally { s.restore(); }
    });
  });

  test('one provider failing for another reason is not "limited" — the photo is not left waiting forever', async () => {
    await withEnv({ ...GROQ, GEMINI_API_KEY: 'gm' }, async () => {
      const s = stubBy({ 'api.groq.com': DAILY_LIMIT, generativelanguage: { status: 400, body: { error: 'bad image' } } });
      try {
        const r = await readReceipts([IMAGE]);
        assert.equal(!r.ok && r.limited, false);
      } finally { s.restore(); }
    });
  });
});

describe('what the screen says', () => {
  const links = [{ label: 'g', name: 'Groq' }, { label: 'm', name: 'Gemini' }];
  const used = (label: string, extra: Partial<AiUsage>): AiUsage => ({ provider: label, at: NOW, ...extra });

  test('the provider reading, what it has left, and what stands behind it', () => {
    const book = { g: used('g', { requests: { limit: 1000, remaining: 812, resetsAt: null } }) };
    assert.equal(describeChain(book, links, NOW)?.text, '812 of 1,000 Groq reads left today · Gemini as backup');
  });

  test('the first at its limit: says so, and who is reading instead', () => {
    const book = { g: used('g', { limitedUntil: '2026-11-21T12:00:00', limitKind: 'requests per day' }) };
    const line = describeChain(book, links, NOW)!;
    assert.equal(line.text, 'Groq at its limit — reading with Gemini');
    assert.equal(line.tone, 'low');
    assert.equal(allLimited(book, links, NOW), false);
  });

  test('all at their limit: when reading resumes, the soonest of them', () => {
    const book = {
      g: used('g', { limitedUntil: '2026-11-21T15:00:00' }),
      m: used('m', { limitedUntil: '2026-11-21T11:30:00' }),
    };
    const line = describeChain(book, links, NOW)!;
    assert.equal(line.tone, 'limited');
    assert.match(line.text, /^Every AI provider is at its limit\. Reading resumes around 11:30 AM/);
  });

  test('what was stored before chains (one provider’s reading) is still read', () => {
    const old = used('api.groq.com (m)', { requests: { limit: 1000, remaining: 5, resetsAt: null } });
    assert.deepEqual(Object.keys(bookFrom(old)), ['api.groq.com (m)']);
    assert.deepEqual(bookFrom(null), {});
  });
});

describe('voice and entry text', () => {
  const AUDIO = new Uint8Array([0, 0, 0, 24]).buffer;

  test('Whisper at its limit → Gemini hears it', async () => {
    await withEnv({ ...GROQ, GEMINI_API_KEY: 'gm' }, async () => {
      const s = stubBy({ 'api.groq.com': DAILY_LIMIT, generativelanguage: geminiSays('Paid 250 using Scapia') });
      try {
        assert.deepEqual(await transcribeToEnglish(AUDIO, 'audio/x-m4a'), { ok: true, text: 'Paid 250 using Scapia' });
      } finally { s.restore(); }
    });
  });

  test('silence is an answer — no second provider is spent on it', async () => {
    await withEnv({ ...GROQ, GEMINI_API_KEY: 'gm' }, async () => {
      const s = stubBy({ 'api.groq.com': { status: 200, body: { text: ' ' } }, generativelanguage: geminiSays('x') });
      try {
        assert.equal((await transcribeToEnglish(AUDIO, 'audio/mp4')).ok, false);
        assert.deepEqual(s.asked, ['api.groq.com']);
      } finally { s.restore(); }
    });
  });

  test('entry text: the first provider failing hands over, and the draft says who answered', async () => {
    await withEnv({
      ENTRY_AI: 'openai-compatible', ENTRY_AI_BASE_URL: 'https://api.groq.com/openai/v1', ENTRY_AI_KEY: 'k',
      ENTRY_AI_MODEL: 'llama', GEMINI_API_KEY: 'gm',
    }, async () => {
      const s = stubBy({ 'api.groq.com': { status: 503, body: {} }, generativelanguage: geminiSays('{"amount":"480","method":null,"category":null,"remarks":"tea"}') });
      try {
        const r = await askProvider('four eighty tea');
        assert.equal(r?.amount, '480');
        assert.equal(r?.by, 'Gemini (gemini-flash-lite-latest)');
      } finally { s.restore(); }
    });
  });
});
