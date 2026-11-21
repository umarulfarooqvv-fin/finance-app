import 'server-only';
import { IMPORT_PROMPT } from '@/lib/import-prompt';
import { nowIST } from '@/lib/time';
import {
  allLimited, describeChain, isLimited, parseDuration, usageFromReply, withUsages, type AiUsage, type UsageBook,
} from '@/lib/ai/usage';
import { chainFor, chainLabel, type Link } from '@/lib/ai/chain';

/* ===========================================================================
   Reading a photo of a bill or a screenshot straight into paste-rows text.

   This is the SAME prompt the "copy the prompt" panel on /import already
   hands to an outside assistant by hand — the only difference is who sends
   it. Nothing here decides an entry: it returns text in the same pipe-
   delimited shape a person would paste, which lands in the same reviewable
   table and is not saved until Import is pressed.

   A SEPARATE provider from ENTRY_AI on purpose. Entry parsing is text-only,
   so most free chat models cover it; reading a photo needs a VISION-capable
   model, which is a different, shorter list — Groq's and OpenRouter's fast
   free text models are not the same ones that take an image. Mirrors
   ENTRY_AI's shape rather than sharing it, so a person can point each at a
   model that actually does the job:

     IMPORT_AI=off                      no conversion (the default)
     IMPORT_AI=openai-compatible        + IMPORT_AI_BASE_URL, IMPORT_AI_KEY, IMPORT_AI_MODEL
     IMPORT_AI=gemini                   + GEMINI_API_KEY [, IMPORT_AI_MODEL]
     IMPORT_AI=anthropic                + ANTHROPIC_API_KEY [, IMPORT_AI_MODEL]

   Known-free vision setups, for reference (check the provider's own model
   list before relying on a name here — free vision models change faster than
   free text ones):

     Groq        https://api.groq.com/openai/v1   a llama "vision" model
     OpenRouter  https://openrouter.ai/api/v1     any vision model id ending ":free"
     Gemini      (no base url needed)             gemini-flash-lite-latest
     Ollama      http://localhost:11434/v1        llava, moondream (no key, fully local)

   Anthropic is included for the same shape as ENTRY_AI, not because it is
   free — it is the one paid option here, and only useful if ANTHROPIC_API_KEY
   is already set for /ask.

   MORE THAN ONE PROVIDER: IMPORT_AI_FALLBACKS lists backups, tried in order
   when the first is at its limit or fails — see lib/ai/chain.
   =========================================================================== */

export type VisionProviderName = 'off' | 'openai-compatible' | 'gemini' | 'anthropic';

export type VisionConfig = {
  name: VisionProviderName;
  baseUrl?: string;
  apiKey?: string;
  model: string;
  /** Shown in the UI so the source of a conversion is never a mystery. */
  label: string;
};

/** Every provider that can read a photo, best first (lib/ai/chain). */
export function visionChain(): Link[] {
  return chainFor('vision');
}

const WIRE_NAME: Record<Link['wire'], VisionProviderName> = {
  openai: 'openai-compatible', gemini: 'gemini', anthropic: 'anthropic',
};

/** The first provider, in the shape the pages and tests have always read. The
    label names the whole chain, so the screen says what stands behind it. */
export function visionConfig(): VisionConfig {
  const links = visionChain();
  const first = links[0];
  if (!first) return { name: 'off', model: '', label: 'not set up' };
  return {
    name: WIRE_NAME[first.wire],
    baseUrl: first.baseUrl,
    apiKey: first.apiKey,
    model: first.model,
    label: links.length > 1 ? chainLabel(links) : first.label,
  };
}

export function visionConfigured(): boolean {
  return visionChain().length > 0;
}

/** True only when EVERY photo provider is at its limit — one left means read. */
export function visionLimited(book: UsageBook, now: string): boolean {
  return allLimited(book, visionChain(), now);
}

/** One line for the Inbox and /import: who is reading, what is left, what is behind it. */
export function describeVision(book: UsageBook, now: string) {
  return describeChain(book, visionChain(), now);
}

export type VisionImage = { bytes: ArrayBuffer; mime: string };

export type VisionResult =
  | { ok: true; text: string; usage?: AiUsage; usages?: AiUsage[]; by?: string }
  | {
    ok: false;
    error: string;
    usage?: AiUsage;
    usages?: AiUsage[];
    /** Every provider in the chain is at its limit: wait, do not mark the photo failed. */
    limited?: boolean;
  };

/** The last reply the provider gave, whatever it was, for reading its quota. */
type Reply = { status: number; headers: Headers; body: string };

/* A photo takes longer to read than a sentence, but the budget is the route's
   own maxDuration of 60s and an attempt can be retried, so one attempt cannot
   have the whole of it: 25s twice plus the pause between them leaves room to
   answer. */
const TIMEOUT_MS = 25_000;
const ATTEMPTS = 3;

/* The whole budget is the route's own maxDuration of 60s, and attempts share
   it. A refusal comes back in well under a second, so three tries cost almost
   nothing in the case they are FOR; the budget only matters when a read is
   genuinely slow, and there it stops the retries rather than letting the
   platform kill the request mid-flight. */
const BUDGET_MS = 40_000;

/** How long to wait before trying again. Overridable so a test suite does not
    sit through it, and so a habitually slow provider can be given longer. */
const retryPauseMs = () => {
  const raw = Number(process.env.IMPORT_AI_RETRY_PAUSE_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 1_000;
};
const MAX_IMAGES = 12; // One screenshot conversation's worth, not a whole month.

/** Worth trying again: the provider is busy or briefly broken, not refusing. */
function isTransient(status: number): boolean {
  return status === 429 || status >= 500;
}

async function attempt(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  seen: (reply: Reply) => void,
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
      cache: 'no-store',
    });
    if (!res.ok) {
      const text = await res.text();
      seen({ status: res.status, headers: res.headers, body: text });
      const error = new Error(`${res.status} ${text.slice(0, 300)}`);
      return { ok: false as const, status: res.status, body: text, error };
    }
    seen({ status: res.status, headers: res.headers, body: '' });
    return { ok: true as const, json: (await res.json()) as Record<string, unknown> };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Post, and try again if the provider was merely busy.
 *
 * A free tier answers "over capacity" often enough to matter — Groq's own 503
 * says "please try again and back off exponentially" — and the read that
 * matters most happens at ARRIVAL, with nobody watching. A blip there leaves
 * a photo sitting unread until somebody notices and presses Retry, which is
 * exactly the chore this feature exists to remove.
 *
 * A refusal is NOT retried — a bad key, a model that does not exist, an image
 * it will not take. Asking twice cannot change that answer, and hammering a
 * provider that has already said no is how a free tier stops being free.
 */
async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  seen: (reply: Reply) => void = () => {},
  started = Date.now(),
) {
  let last: Error = new Error('No attempt was made.');

  for (let i = 0; i < ATTEMPTS; i += 1) {
    const result = await attempt(url, headers, body, seen);
    if (result.ok) return result.json;

    last = result.error;
    if (!isTransient(result.status) || i === ATTEMPTS - 1) break;
    // A limit that lifts in minutes or hours is not a blip. Waiting a second
    // and asking again only spends another request against it.
    if (result.status === 429) {
      const wait = parseDuration(/try again in ([\d.hms]+)/i.exec(result.body)?.[1]);
      if (wait !== null && wait > 10_000) break;
    }

    const pause = retryPauseMs() * 2 ** i;
    if (Date.now() - started + pause > BUDGET_MS) break;
    await new Promise((resolve) => { setTimeout(resolve, pause); });
  }

  throw last;
}

const b64 = (bytes: ArrayBuffer) => Buffer.from(bytes).toString('base64');

/**
 * Ask the configured provider to read these photos as paste-rows text.
 *
 * Several images in one call, not one call per image — a day at a hospital
 * is one occasion across several receipts, and the prompt already asks for
 * one description across lines that belong together, which only works if it
 * sees them at once.
 */
export async function readReceipts(
  images: VisionImage[],
  /** The day the photos were taken, as YYYY-MM-DD. A payment screen often
      prints "September 22" with no year, and a model left to supply one will
      invent it — observed: a 2026 payment read back as 2025. */
  takenOn?: string,
  /** The allowances last seen, so a provider at its limit is skipped without
      spending a request on being told no. */
  book: UsageBook = {},
): Promise<VisionResult> {
  const links = visionChain();
  if (links.length === 0) {
    return { ok: false, error: 'Photo conversion is not set up. See IMPORT_AI in .env.example.' };
  }
  if (images.length === 0) return { ok: false, error: 'No photos to read.' };

  /* An iPhone camera writes HEIC, and no vision API here accepts it — Groq
     answers "400 invalid image data", which tells nobody what to change.
     Refused up front, without spending a call, with the fix in the message.
     The photo itself is stored and viewable either way. */
  if (images.some((i) => i.mime === 'image/heic' || i.mime === 'image/heif')) {
    return {
      ok: false,
      error: 'This photo is HEIC, which the reader cannot open. In the Shortcut, add '
        + '"Convert Image to JPEG" before sending it — or add this one by hand.',
    };
  }
  if (images.length > MAX_IMAGES) {
    return { ok: false, error: `Too many photos at once — send at most ${MAX_IMAGES}.` };
  }

  const prompt = takenOn && /^\d{4}-\d{2}-\d{2}$/.test(takenOn)
    ? `${IMPORT_PROMPT}\n\nThese were taken on ${takenOn.slice(8, 10)}/${takenOn.slice(5, 7)}/${takenOn.slice(0, 4)}. `
      + 'A date shown without a year is on or before that day.'
    : IMPORT_PROMPT;

  /* Each provider in turn. One that is at its limit is passed over; one that
     refuses or fails hands over to the next. The time budget is shared, so a
     slow first provider cannot leave the platform to kill the request. */
  const started = Date.now();
  const usages: AiUsage[] = [];
  const reasons: string[] = [];
  for (const l of links) {
    if (isLimited(book[l.label], nowIST())) continue;
    if (Date.now() - started > BUDGET_MS) break;

    let reply: Reply | null = null;
    const observe = (r: Reply) => { reply = r; };
    let result: { ok: true; text: string } | { ok: false; error: string };
    try {
      const text = await readWith(l, prompt, images, observe, started);
      result = text ? { ok: true, text } : { ok: false, error: 'The model returned nothing readable.' };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      console.error('[import-ai]', l.label, message);
      result = { ok: false, error: `Could not read those photos: ${message.slice(0, 200)}` };
    }
    const r = reply as Reply | null;
    const usage = r ? usageFromReply(l.label, nowIST(), r.status, r.headers, r.body) : undefined;
    if (usage) usages.push(usage);
    if (result.ok) return { ok: true, text: result.text, usage, usages, by: l.label };
    reasons.push(links.length > 1 ? `${l.name}: ${result.error}` : result.error);
  }

  // Nothing read. Say why in words: a limit, and until when — or the last failure.
  const after = withUsages(book, usages);
  const limited = allLimited(after, links, nowIST());
  const usage = usages[usages.length - 1];
  const error = limited
    ? describeChain(after, links, nowIST())?.text ?? 'The AI provider\u2019s limit was reached.'
    : reasons.join(' · ') || 'Could not read those photos.';
  return { ok: false, error, usage, usages, limited };
}

/** One provider's read. Throws on a refusal or failure; returns the text, maybe empty. */
async function readWith(
  l: Link,
  prompt: string,
  images: VisionImage[],
  observe: (r: Reply) => void,
  started: number,
): Promise<string> {
  if (l.wire === 'openai') {
    const json = await postJson(
      `${l.baseUrl}/chat/completions`,
      l.apiKey ? { authorization: `Bearer ${l.apiKey}` } : {},
      {
        model: l.model,
        temperature: 0,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              ...images.map((img) => ({
                type: 'image_url',
                image_url: { url: `data:${img.mime};base64,${b64(img.bytes)}` },
              })),
            ],
          },
        ],
      },
      observe,
      started,
    );
    const choices = json['choices'] as { message?: { content?: string } }[] | undefined;
    return (choices?.[0]?.message?.content ?? '').trim();
  }

  if (l.wire === 'gemini') {
    const json = await postJson(
      `https://generativelanguage.googleapis.com/v1beta/models/${l.model}:generateContent?key=${l.apiKey}`,
      {},
      {
        contents: [
          {
            parts: [
              { text: prompt },
              ...images.map((img) => ({ inline_data: { mime_type: img.mime, data: b64(img.bytes) } })),
            ],
          },
        ],
        generationConfig: { temperature: 0 },
      },
      observe,
      started,
    );
    const candidates = json['candidates'] as
      | { content?: { parts?: { text?: string }[] } }[]
      | undefined;
    return (candidates?.[0]?.content?.parts?.[0]?.text ?? '').trim();
  }

  const json = await postJson(
    'https://api.anthropic.com/v1/messages',
    { 'x-api-key': l.apiKey, 'anthropic-version': '2023-06-01' },
    {
      model: l.model,
      max_tokens: 4096,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            ...images.map((img) => ({
              type: 'image',
              source: { type: 'base64', media_type: img.mime, data: b64(img.bytes) },
            })),
          ],
        },
      ],
    },
    observe,
    started,
  );
  const content = json['content'] as { type?: string; text?: string }[] | undefined;
  return (content?.find((b) => b.type === 'text')?.text ?? '').trim();
}
