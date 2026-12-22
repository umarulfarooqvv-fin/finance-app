import 'server-only';
import { readConfigKey, writeConfigKey } from '@/lib/config';

/* ===========================================================================
   Voice notes waiting to become entries.

   A voice note from the iPhone is read into a draft — amount, card,
   category, description — and waits in the Inbox beside photos until a
   person opens it, checks it against what was heard, and adds it. It never
   becomes an entry by itself: speech is misheard ("two hundred and fifty
   for" became 254 in testing), and a misheard amount looks just like a real
   one once it is in a list of thousands.

   Only the TEXT is kept — what was heard and what was read from it. The
   recording itself is never stored.

   A draft an assistant was asked to add (Claude and the like, lib/mcp/tools)
   waits in the same list for the same reason.

   In app_config beside the other small lists, bounded, and removed when used
   or discarded.
   =========================================================================== */

const KEY = 'voice_drafts';
/** The most that wait at once; past it the oldest drops off. */
export const DRAFTS_KEPT = 30;

export type VoiceDraft = {
  id: string;
  /** When it was spoken — the moment the note arrived. */
  ts: string;
  /** 'audio' — a recording, read by the AI; 'dictation' — the iPhone's own text;
      'assistant' — sent by a connected assistant, named in `by`. */
  via: 'audio' | 'dictation' | 'assistant';
  by?: string;
  /** What was heard, in English (a Malayalam note arrives translated). */
  heard: string;
  amount: string | null;
  method: string | null;
  category: string | null;
  remarks: string;
  /** Who was paid, when an assistant said. */
  merchant?: string;
  /** Fields the reader could not settle, for the form to flag. */
  uncertain: string[];
};

export async function readVoiceDrafts(): Promise<VoiceDraft[]> {
  try {
    return (await readConfigKey<VoiceDraft[]>(KEY)) ?? [];
  } catch {
    return [];
  }
}

/** For a change: a failed read must stop it, or saving would empty the list. */
export async function readVoiceDraftsOrThrow(): Promise<VoiceDraft[]> {
  return (await readConfigKey<VoiceDraft[]>(KEY)) ?? [];
}

export async function saveVoiceDraft(draft: VoiceDraft): Promise<void> {
  const list = await readVoiceDraftsOrThrow();
  await writeConfigKey(KEY, [draft, ...list.filter((d) => d.id !== draft.id)].slice(0, DRAFTS_KEPT));
}

export async function forgetVoiceDraft(id: string): Promise<void> {
  const list = await readVoiceDraftsOrThrow();
  await writeConfigKey(KEY, list.filter((d) => d.id !== id));
}

/** "₹480 · Food · Fi — tea", with the gaps named, for the Shortcut to show. */
export function summarise(d: Pick<VoiceDraft, 'amount' | 'method' | 'category' | 'remarks'>): string {
  const parts = [
    d.amount ? `₹${d.amount}` : 'amount?',
    d.category ?? 'category?',
    d.method ?? 'paid from?',
  ];
  return `${parts.join(' · ')}${d.remarks ? ` — ${d.remarks}` : ''}`;
}
