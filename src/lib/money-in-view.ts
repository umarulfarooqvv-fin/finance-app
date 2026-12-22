import { bankMethodsFrom } from '@/lib/bank-methods';
import { smsMethod, type SmsReading } from '@/lib/bank-sms';
import { creditLedger } from '@/lib/credit';
import { INCOME_ACCOUNTS, type Snapshot } from '@/lib/types';

/* What the "money came in" notice needs from the ledger. Nothing is worked
   out when nothing is held, which is almost always. Pure. */

type Held = { id: string; reading: SmsReading };

/** Message id -> the account it landed in, '' when the SMS does not settle it. */
export function moneyInAccounts(held: Held[], snap: Snapshot): Record<string, string> {
  const mapping = held.length ? bankMethodsFrom(snap.config) : {};
  return Object.fromEntries(held.map((h) => {
    const m = smsMethod(h.reading, mapping);
    return [h.id, (INCOME_ACCOUNTS as readonly string[]).includes(m) ? m : ''];
  }));
}

/** Everyone in the credit ledger, those who still owe first. */
export function peopleOf(held: Held[], snap: Snapshot): string[] {
  return held.length ? creditLedger(snap).people.map((p) => p.person) : [];
}
