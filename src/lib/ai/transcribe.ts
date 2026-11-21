import 'server-only';
import { ALL_CATEGORIES, ALL_METHODS } from '@/lib/types';
import { chainFor, type Link } from '@/lib/ai/chain';
import { describeUsage, usageFromReply } from '@/lib/ai/usage';
import { nowIST } from '@/lib/time';

/* ===========================================================================
   A voice note, in English or Malayalam, turned into English text.

   iPhone dictation has no Malayalam, so a voice note is sent as AUDIO and
   read here by Whisper through the provider's `/audio/translations` endpoint,
   which TRANSLATES whatever it hears into English. One pipeline, one parser:
   the English text goes through the same spoken-entry reader as a phrase
   typed or dictated in English, and lands as a draft to confirm.

   The audio is used for this one request and not stored anywhere — not in
   the bucket, not in the log. It does leave the phone, for the provider to
   hear; that is the price of Malayalam, and the setting says so.

   A HINT GOES WITH EVERY RECORDING. Whisper accepts a short prompt of words
   it should expect, and without it "Fi" comes back as "fee". It does NOT fix
   numbers: "two hundred and fifty for petrol" was heard as 254 in testing,
   the "fifty for" / "fifty-four" confusion. That is why the result is shown
   to a person as a draft, with what was heard beside what was read.

   Configuration, by default the same provider as photo reading:
     VOICE_AI_BASE_URL / VOICE_AI_KEY   fall back to IMPORT_AI's
     VOICE_AI_MODEL                     default whisper-large-v3
     VOICE_AI_FALLBACKS                 backups, tried in order (lib/ai/chain)

   A BACKUP CAN BE GEMINI, which takes audio directly and is asked for the
   English of it in words — it hears Malayalam well. It is a general model,
   not a speech one, so it is told to return only what was said.
   =========================================================================== */

export type VoiceConfig = { baseUrl: string; apiKey: string; model: string; label: string } | null;

/** Every provider that can hear a recording, best first (lib/ai/chain). */
export function voiceChain(): Link[] {
  return chainFor('voice');
}

/** The first provider, in the shape the routes and tests have always read. */
export function voiceConfig(): VoiceConfig {
  const first = voiceChain()[0];
  return first ? { baseUrl: first.baseUrl, apiKey: first.apiKey, model: first.model, label: first.label } : null;
}

export function voiceConfigured(): boolean {
  return voiceChain().length > 0;
}

const HINT =
  "A spoken expense in Indian English or Malayalam, such as 'Four hundred and eighty rupees for tea from Fi'. "
  + `Payment methods: ${ALL_METHODS.join(', ')}. Categories: ${ALL_CATEGORIES.join(', ')}.`;

/** What an iPhone voice memo or Shortcut recording can be sent as. */
export const AUDIO_TYPES = [
  'audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/aac', 'audio/mpeg', 'audio/mp3',
  'audio/wav', 'audio/x-wav', 'audio/webm', 'audio/ogg', 'audio/flac',
] as const;

const EXTENSIONS: Record<string, string> = {
  'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/aac': 'm4a',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/flac': 'flac',
};

/** Groq's limit is 25MB; a spoken expense is a few hundred KB. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

export type TranscribeResult = { ok: true; text: string } | { ok: false; error: string };

type Heard = { ok: true; text: string } | { ok: false; error: string; limited?: boolean };

export async function transcribeToEnglish(bytes: ArrayBuffer, mime: string): Promise<TranscribeResult> {
  const links = voiceChain();
  if (links.length === 0) return { ok: false, error: 'Voice notes are not set up. See VOICE_AI in .env.example.' };

  const type = (mime.split(';')[0] ?? '').trim().toLowerCase() || 'audio/mp4';
  /* Each in turn: the next one hears it when one is at its limit or fails.
     "Nothing could be heard" is an answer, not a failure — asking another
     provider to hear silence only spends its allowance. */
  const reasons: string[] = [];
  for (const l of links) {
    const heard = l.wire === 'gemini' ? await hearWithGemini(l, bytes, type) : await hearWithWhisper(l, bytes, type);
    if (heard.ok) return heard;
    if (heard.error === SILENCE) return heard;
    reasons.push(links.length > 1 ? `${l.name}: ${heard.error}` : heard.error);
  }
  // Every provider failed: each one's reason, so the fix is findable.
  return { ok: false, error: reasons.join(' · ') };
}

const SILENCE = 'Nothing could be heard in that recording.';

async function hearWithWhisper(cfg: Link, bytes: ArrayBuffer, type: string): Promise<Heard> {
  const form = new FormData();
  // The provider decides the format from the file NAME, so it must match.
  form.set('file', new Blob([bytes], { type }), `voice.${EXTENSIONS[type] ?? 'm4a'}`);
  form.set('model', cfg.model);
  form.set('response_format', 'json');
  form.set('temperature', '0');
  form.set('prompt', HINT);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 40_000);
  try {
    const res = await fetch(`${cfg.baseUrl}/audio/translations`, {
      method: 'POST',
      headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {},
      body: form,
      signal: controller.signal,
      cache: 'no-store',
    });
    if (!res.ok) {
      const body = await res.text();
      if (res.status === 429) {
        const usage = usageFromReply(cfg.label, nowIST(), 429, res.headers, body);
        return { ok: false, limited: true, error: describeUsage(usage, usage.at)?.text ?? 'The voice limit was reached.' };
      }
      return { ok: false, error: `Could not hear that: ${res.status} ${body.slice(0, 160)}` };
    }
    const json = (await res.json()) as { text?: string };
    const text = (json.text ?? '').trim();
    return text ? { ok: true, text } : { ok: false, error: SILENCE };
  } catch (err) {
    return { ok: false, error: `Could not reach the voice service: ${err instanceof Error ? err.message : err}` };
  } finally {
    clearTimeout(timer);
  }
}

/* Gemini takes these audio types; an iPhone's m4a is AAC in an MP4 box. */
const GEMINI_AUDIO: Record<string, string> = {
  'audio/x-m4a': 'audio/mp4', 'audio/m4a': 'audio/mp4', 'audio/mp3': 'audio/mpeg', 'audio/x-wav': 'audio/wav',
};

const GEMINI_ASK =
  'This is a short voice note about a payment, in English or Malayalam (or a mix). '
  + 'Write what was said, in English — translate it if it is not English. '
  + 'Return ONLY that sentence: no quotes, no notes, nothing else. Keep every number exactly as spoken. '
  + 'If nothing is said, return nothing.\n\nWords to expect: ';

async function hearWithGemini(cfg: Link, bytes: ArrayBuffer, type: string): Promise<Heard> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 40_000);
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${cfg.model}:generateContent?key=${cfg.apiKey}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: GEMINI_ASK + HINT },
              { inline_data: { mime_type: GEMINI_AUDIO[type] ?? type, data: Buffer.from(bytes).toString('base64') } },
            ],
          }],
          generationConfig: { temperature: 0 },
        }),
        signal: controller.signal,
        cache: 'no-store',
      },
    );
    if (!res.ok) {
      const body = await res.text();
      if (res.status === 429) return { ok: false, limited: true, error: 'The Gemini voice limit was reached.' };
      return { ok: false, error: `Could not hear that: ${res.status} ${body.slice(0, 160)}` };
    }
    const json = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    const text = (json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '').trim();
    return text ? { ok: true, text } : { ok: false, error: SILENCE };
  } catch (err) {
    return { ok: false, error: `Could not reach the voice service: ${err instanceof Error ? err.message : err}` };
  } finally {
    clearTimeout(timer);
  }
}
