import { ruleFor } from '@/lib/category-rules';
import { payeeKey } from '@/lib/payee-hint';

/* ===========================================================================
   Who pays the owner back: "money from a name containing these words is a
   Credit Return from this person".

   The mirror of lib/category-rules, for money coming in. A bank prints the
   sender its own way — a UPI id, a full legal name — while the credit ledger
   uses the name the owner writes. This is the owner saying, once, which is
   which; lib/repayment-guess only ever suggests.

   An empty `person` means "not a repayment, and don't ask": the owner's own
   other account, say. Money from it is left out, never recorded.

   Stored in app_config as `return_senders`, edited on Settings and by ticking
   "Always" on money held for an answer. Whole words, most words wins.

   Pure: config in, senders out; a name in, a sender out.
   =========================================================================== */

export type ReturnSender = { words: string; person: string };

export const SENDERS_KEY = 'return_senders';

export function sendersFrom(config: Record<string, unknown>): ReturnSender[] {
  const raw = config[SENDERS_KEY];
  if (!Array.isArray(raw)) return [];
  const out: ReturnSender[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const { words, person } = r as Record<string, unknown>;
    if (typeof words !== 'string' || typeof person !== 'string' || !payeeKey(words)) continue;
    out.push({ words: words.trim(), person: person.trim() });
  }
  return out;
}

/** Problems with a list about to be saved, or null. */
export function senderErrors(senders: ReturnSender[]): string | null {
  const seen = new Set<string>();
  for (const s of senders) {
    const key = payeeKey(s.words ?? '');
    if (!key) return 'Each line needs the name or UPI id the bank prints.';
    if (typeof s.person !== 'string' || s.person.length > 80) return `Keep the person for "${s.words}" short.`;
    if (seen.has(key)) return `"${s.words}" is listed twice.`;
    seen.add(key);
  }
  return null;
}

export const senderFor = (payer: string, senders: ReturnSender[]): ReturnSender | null => ruleFor(payer, senders);

/** Add a sender, or change the one with the same words. */
export function withSender(senders: ReturnSender[], s: ReturnSender): ReturnSender[] {
  const key = payeeKey(s.words);
  return [...senders.filter((x) => payeeKey(x.words) !== key), { words: s.words.trim(), person: s.person.trim() }];
}
