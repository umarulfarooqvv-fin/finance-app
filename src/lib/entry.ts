import { splitTags } from '@/lib/user-tags';
import { classify } from '@/lib/classify';
import type { TablesInsert } from '@/types/database';
import { nowIST, type Instant } from '@/lib/time';
import { normaliseMerchant } from '@/lib/merchant';
import type { Transaction } from '@/lib/types';

/* ===========================================================================
   Normalising a new entry (from the iPhone Shortcut, or the in-app form).

   Kept in `domain/` rather than in the route so it can be tested without a
   server, and so the Shortcut path and the app form cannot drift apart.
   =========================================================================== */

export type EntryInput = {
  amount: string | number | null | undefined;
  method: string | null | undefined;
  category: string | null | undefined;
  remarks?: string | null | undefined;
  /** Who was paid. Not part of the id: naming it later is not a second entry. */
  merchant?: string | null | undefined;
  /** Overrides the server clock; used by the importer. */
  ts?: Instant | null;
};

export type NormalisedEntry = Omit<Transaction, 'verified' | 'deleted'> & {
  verified: false;
  deleted: false;
};

/** Amounts arrive as "1,234.50", "₹1234", or a number. */
export function parseAmount(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const cleaned = raw.replace(/[₹,\s]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/** Deterministic id from the row's own content, so a retried Shortcut post
    upserts instead of creating a duplicate entry. */
async function entryId(parts: (string | number | null)[]): Promise<string> {
  const data = new TextEncoder().encode(parts.join('|'));
  const digest = await crypto.subtle.digest('SHA-1', data);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `tx-${hex.slice(0, 16)}`;
}

export async function normaliseEntry(input: EntryInput, source = 'shortcut'): Promise<NormalisedEntry> {
  const amount = parseAmount(input.amount);
  const method = (input.method ?? '').trim();
  const category = (input.category ?? '').trim();
  // Stored as typed, tags and all — "[Banglore Trip]" from the Shortcut is
  // a tag. Classified on the words alone, as the loader does.
  const remarks = (input.remarks ?? '').trim();
  const split = splitTags(remarks);
  const merchant = normaliseMerchant(input.merchant);
  const ts = input.ts ?? nowIST();

  const cls = classify({ method, category, remarks: split.text });

  return {
    id: await entryId([ts, amount, method, category, remarks]),
    ts,
    amount,
    method,
    category,
    remarks,
    ...(merchant ? { merchant } : {}),
    userTags: split.tags,
    kind: cls.kind,
    cardAffected: cls.cardAffected,
    cardDirection: cls.cardDirection,
    tags: cls.tags,
    // A new entry is never pre-verified — verification means "I matched this
    // against the bank statement", which cannot be true the moment it is made.
    verified: false,
    needsReview: amount === null || cls.kind === 'unknown',
    deleted: false,
    source,
  };
}

/** Map the domain shape onto the Postgres column names. */
export function toRow(e: NormalisedEntry): TablesInsert<'transactions'> {
  return {
    id: e.id,
    ts: e.ts,
    amount: e.amount,
    method: e.method,
    category: e.category,
    remarks: e.remarks,
    ...(e.merchant ? { merchant: e.merchant } : {}),
    kind: e.kind,
    card_affected: e.cardAffected,
    card_direction: e.cardDirection,
    tags: e.tags as TablesInsert<'transactions'>['tags'],
    verified: e.verified,
    needs_review: e.needsReview,
    deleted: e.deleted,
    source: e.source,
  };
}
