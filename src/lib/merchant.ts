import { payeeKey } from '@/lib/payee-hint';
import type { Transaction } from '@/lib/types';

/* ===========================================================================
   Who was paid — `merchant` on transactions (db/migrations/004_merchant.sql).

   Apart from the remarks, which say what it was FOR. Never money: no balance,
   bill or total reads it.

   Never guessed. It is typed, or it is the payee a bank SMS, a statement or a
   payment screen printed.

   Pure: text and rows in, names out.
   =========================================================================== */

export const MAX_MERCHANT = 120;

/** One spelling of a typed name: single spaces, and no commas — the filter
    keeps several names in one comma-separated part of the address. */
export function normaliseMerchant(raw: string | null | undefined): string {
  return (raw ?? '').replace(/[,\s]+/g, ' ').trim().slice(0, MAX_MERCHANT).trim();
}

/** The name to look a rule or an earlier entry up by: the merchant when there
    is one, else the description, which is where the name used to live. */
export const payeeOf = (t: { merchant?: string | undefined; remarks: string }): string => t.merchant?.trim() || t.remarks;

/** The same merchant, however it was cased or punctuated. */
export const sameMerchant = (a: string, b: string): boolean => {
  const key = payeeKey(a);
  return key !== '' && key === payeeKey(b);
};

export type MerchantUse = {
  name: string;
  used: number;
  /** What the newest entry to this merchant was filed under and paid from. */
  category: string;
  method: string;
  last: string;
};

/** Every merchant in the ledger, most used first; one line per name whatever its casing. */
export function merchantsUsed(transactions: Transaction[]): MerchantUse[] {
  const seen = new Map<string, MerchantUse>();
  for (const t of transactions) {
    const name = t.merchant?.trim();
    if (!name || t.deleted) continue;
    const key = payeeKey(name) || name;
    const last = t.ts ?? '';
    const hit = seen.get(key);
    if (!hit) { seen.set(key, { name, used: 1, category: t.category, method: t.method, last }); continue; }
    hit.used += 1;
    if (last > hit.last) Object.assign(hit, { name, category: t.category, method: t.method, last });
  }
  return [...seen.values()].sort((a, b) => b.used - a.used || a.name.localeCompare(b.name));
}

/** Is this database error only saying that migration 004 has not been run? */
export function isMissingMerchant(err: unknown): boolean {
  return err instanceof Error && /merchant/.test(err.message)
    && /PGRST204|42703|does not exist|could not find/i.test(err.message);
}

export const MERCHANT_MISSING = 'Merchants need db/migrations/004_merchant.sql run in Supabase first.';
