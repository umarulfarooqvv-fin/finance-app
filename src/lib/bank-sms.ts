import { resolveMethod, type BankMethods } from '@/lib/bank-methods';
import { ALL_METHODS } from '@/lib/types';

/* ===========================================================================
   Reading a bank's SMS alert — "Rs.450.00 debited from A/c XX2788 … to VPA
   shop@okaxis … UPI Ref 432112345678".

   An iPhone Shortcut automation forwards every alert that says money LEFT an
   account (/api/sms). This reads one into what an entry needs: the amount,
   the moment, the account it left (as a bank label, resolved through the
   owner's `bank_methods` — never guessed), who was paid, and the UPI
   reference, which identifies the payment.

   READS ONLY WHAT IS PRINTED. A field the message does not carry stays
   empty; an alert that is not a payment going out — a credit, an OTP, a
   reminder that something WILL be debited, a money request — is refused
   with the reason, and never stored.

   Every bank words it differently, so the patterns are many and loose; the
   tests hold one real-shaped message per bank.

   Pure: text in, a reading or a reason out.
   =========================================================================== */

export type SmsReading = {
  amount: number;
  /** IST wall clock: printed date and time, else when the SMS arrived. */
  ts: string;
  /** The date and time were printed in the message (not the arrival time). */
  timed: boolean;
  bank: string | null;
  /** The account or card digits the message shows: "2788". */
  digits: string | null;
  card: boolean;
  /** Who was paid: a name, a merchant or a UPI id. Empty when not printed. */
  payee: string;
  /** UPI or bank reference number — the same payment, however many times it is sent. */
  ref: string | null;
  /** 'in' when the money ARRIVED — `payee` is then who sent it. Absent means it went out. */
  direction?: 'in';
};

export type SmsResult = { ok: true; reading: SmsReading } | { ok: false; reason: string };

/* Bank names, as they appear in a message or in its sender id. */
const BANKS: { name: string; words: RegExp }[] = [
  { name: 'Federal', words: /\bfed(?:eral)?\s*bank\b|\bfedbnk\b|\bfederal\b/i },
  { name: 'Jupiter', words: /\bjupiter\b/i },
  { name: 'SBI', words: /\bsbi\b|\bstate bank\b|\bsbiupi\b|\bsbiinb\b/i },
  { name: 'HDFC', words: /\bhdfc\b|\bhdfcbk\b/i },
  { name: 'ICICI', words: /\bicici\b|\bicicib\b/i },
  { name: 'Axis', words: /\baxis\b|\baxisbk\b/i },
  { name: 'Kotak', words: /\bkotak\b|\bkotakb\b/i },
  { name: 'RBL', words: /\brbl\b|\brblbnk\b|\brblcrd\b/i },
  { name: 'Canara', words: /\bcanara\b|\bcanbnk\b/i },
  { name: 'IPPB', words: /\bippb\b|\bindia post payments?\b|\bipbmsg\b/i },
  { name: 'IDFC', words: /\bidfc\b/i },
  { name: 'AU', words: /\bau small finance\b|\baubank\b/i },
  { name: 'CSB', words: /\bcsb\b|\bcatholic syrian\b/i },
  { name: 'OneCard', words: /\bone\s?card\b|\bonecrd\b/i },
  { name: 'Scapia', words: /\bscapia\b/i },
];

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (n: number) => String(n).padStart(2, '0');

/** The printed date (and time) as IST wall clock, or null. */
function readWhen(text: string, received: string): { ts: string; timed: boolean } | null {
  let y: number | null = null;
  let m: number | null = null;
  let d: number | null = null;

  const iso = /\b(20\d{2})-(\d{2})-(\d{2})\b/.exec(text);
  const num = /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})\b/.exec(text);
  const named = /\b(\d{1,2})[-\s]?([A-Za-z]{3})[a-z]*[-\s,]?\s?(\d{2}|\d{4})\b/.exec(text);
  if (iso) { y = +iso[1]!; m = +iso[2]!; d = +iso[3]!; }
  else if (num) { d = +num[1]!; m = +num[2]!; y = +num[3]!; }
  else if (named && MONTHS.includes(named[2]!.toLowerCase())) {
    d = +named[1]!; m = MONTHS.indexOf(named[2]!.toLowerCase()) + 1; y = +named[3]!;
  }
  if (y === null || m === null || d === null) return null;
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;

  const t = /\b([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?\s*(am|pm)?\b/i.exec(text);
  if (!t) {
    // A date with no time: the arrival time when it is the same day, else noon.
    const day = `${y}-${pad(m)}-${pad(d)}`;
    return { ts: received.startsWith(day) ? received : `${day}T12:00:00`, timed: received.startsWith(day) };
  }
  let h = +t[1]!;
  const ap = t[4]?.toLowerCase();
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  return { ts: `${y}-${pad(m)}-${pad(d)}T${pad(h)}:${t[2]}:${t[3] ?? '00'}`, timed: true };
}

/** Who was paid, as printed — a UPI id, a "UPI/P2M/…/NAME" tail, or the words after "to"/"at". */
function readPayee(text: string): string {
  const upiPath = /UPI\/P2[AM]\/\d+\/([^/\n]+?)(?:\/|\s{2,}|\s+(?:not you|avl|bal|ref|-)|\.|$)/i.exec(text);
  if (upiPath) return upiPath[1]!.trim();
  const vpa = /\b(?:to\s+)?(?:vpa|upi id)\s*[:-]?\s*([\w.-]+@[\w.]+)/i.exec(text) ?? /\bto\s+([\w.-]+@[a-z]+)\b/i.exec(text);
  if (vpa) return vpa[1]!.replace(/\.$/, '');
  // Case-blind: banks write "To NAME On …" and "trf to NAME Refno …" alike.
  const named = /\b(?:trf to|transferred to|paid to|sent to|to|at|towards|info:?)\s+([A-Za-z][A-Za-z0-9 &'.-]{1,40}?)(?=\s+(?:on|ref|refno|upi|via|using|from|avl|not|if|for|is|was|\d)\b|[.,;]|\s+-\s|$)/i.exec(text);
  if (named) {
    const name = named[1]!.trim();
    if (!/^(?:your|a\/?c|ac|account|card|rs|inr|the)\b/i.test(name)) return name;
  }
  return '';
}

/* Did money ARRIVE? Anything that says it also left an account is a payment
   out: "A/c XX1 debited for Rs 75; SOME SHOP credited" is a spend, and so is
   the note that a transfer reached its beneficiary. */
function isIncoming(body: string): boolean {
  if (/\b(debited|debit|spent|withdrawn|purchase|beneficiary)\b/i.test(body)) return false;
  if (/\b(?:sent|paid)\s+(?:to\s+)?you\b/i.test(body)) return true;
  if (/\b(?:sent|paid|transferred)\s+(?:rs\b|inr\b|₹|to\b|from\b|using\b|via\b)/i.test(body)) return false;
  return /\b(credited|received|deposited)\b/i.test(body);
}

/** Who sent it, as printed — a UPI id, a "UPI/P2A/…/NAME" tail, or the words after "from"/"by". */
function readPayer(text: string): string {
  const upiPath = /UPI\/P2[AM]\/\d+\/([^/\n]+?)(?:\/|\s{2,}|\s+(?:not you|avl|bal|ref|-)|\.|$)/i.exec(text);
  if (upiPath) return upiPath[1]!.trim();
  const vpa = /\b(?:from|by|vpa|upi id)\s*[:-]?\s*(?:vpa\s*)?([\w.-]+@[\w.]+)/i.exec(text);
  if (vpa) return vpa[1]!.replace(/\.$/, '');
  for (const m of text.matchAll(/\b(?:from|by)\s+(?:mr\.?\s+|mrs\.?\s+|ms\.?\s+)?([A-Za-z][A-Za-z0-9 &'.-]{1,40}?)(?=\s+(?:on|ref|refno|upi|via|using|to|in|into|avl|not|if|for|is|was|has|sent|\d)\b|[.,;(]|\s+-\s|$)/gi)) {
    const name = m[1]!.trim();
    if (!/^(?:your|a\/?c|ac|acct|account|rs|inr|the|upi|neft|imps|transfer|cash)\b/i.test(name)) return name;
  }
  return '';
}

export function readBankSms(text: string, received: string, sender = ''): SmsResult {
  const body = text.replace(/\s+/g, ' ').trim();
  if (!body) return { ok: false, reason: 'The message was empty.' };
  if (/\b(otp|one[- ]time password|verification code)\b/i.test(body)) return { ok: false, reason: 'An OTP, not a payment.' };
  if (/\b(will be debited|to be debited|is due|due on|due date|requested|request(?:ed)? money|collect request|mandate|autopay (?:set|registered)|reminder|declined|failed|reversed|refund)\b/i.test(body)) {
    return { ok: false, reason: 'Not a completed payment going out.' };
  }
  const incoming = isIncoming(body);
  if (incoming && /\bcredit card\b/i.test(body)) return { ok: false, reason: 'A credit to a card, not money from someone.' };
  const out = !incoming && /\b(debited|debit(?:ed)? by|spent|sent|paid|withdrawn|purchase|txn of|transaction of)\b/i.test(body);
  if (!out && !incoming) return { ok: false, reason: 'No completed payment in this message.' };

  const amt = /(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d{1,2})?)/i.exec(body) ?? /\b(?:debited|credited) (?:by|for|with)\s*([\d,]+(?:\.\d{1,2})?)/i.exec(body);
  const amount = amt ? Number(amt[1]!.replace(/,/g, '')) : NaN;
  if (!(amount > 0)) return { ok: false, reason: 'No amount in the message.' };

  const when = readWhen(body, received) ?? { ts: received, timed: false };
  const where = `${sender} ${body}`;
  const bank = BANKS.find((b) => b.words.test(where))?.name ?? null;
  const acct = /\b(?:a\/?c|ac|acct|account|card)(?:\s*(?:no\.?|number|ending(?:\s+(?:with|in))?))?\s*[:.]?\s*[x*•.]*\s*(\d{2,6})\b/i.exec(body)
    ?? /\b[x*•]{2,}(\d{2,6})\b/i.exec(body);
  const ref = /\b(?:upi\s*ref(?:\s*no)?|ref(?:\s*no)?|refno|rrn|utr)\.?\s*[:#-]?\s*(\d{6,})/i.exec(body)
    ?? /UPI\/P2[AM]\/(\d{6,})\//i.exec(body);

  return {
    ok: true,
    reading: {
      amount: Math.round(amount * 100) / 100,
      ts: when.ts,
      timed: when.timed,
      bank,
      digits: acct?.[1] ?? null,
      card: /\b(credit card|card ending|card no|card xx|debit card)\b/i.test(body) || /\bspent\b/i.test(body),
      payee: incoming ? readPayer(body) : readPayee(body),
      ref: ref?.[1] ?? null,
      ...(incoming ? { direction: 'in' as const } : {}),
    },
  };
}

/**
 * Which of the owner's accounts the money left, or '' when it cannot be told.
 * Through `bank_methods` first ("Federal 2788" → Fi); then, with no bank named,
 * the one mapping whose digits match; then a bank that is itself an account
 * here (SBI, RBL…). Never a guess between two.
 */
export function smsMethod(r: Pick<SmsReading, 'bank' | 'digits'>, mapping: BankMethods): string {
  if (r.bank && r.digits) {
    const m = resolveMethod(`${r.bank} ${r.digits}`, mapping);
    if (m) return m;
  }
  if (r.digits) {
    const hits = new Set(Object.entries(mapping)
      .filter(([label]) => {
        const theirs = (label.match(/(\d{2,})\s*$/)?.[1]) ?? '';
        return theirs.length >= 2 && (r.digits!.endsWith(theirs) || theirs.endsWith(r.digits!));
      })
      .map(([, method]) => method));
    if (hits.size === 1) return [...hits][0]!;
  }
  if (r.bank) {
    const own = (ALL_METHODS as readonly string[]).find((m) => m.toLowerCase() === r.bank!.toLowerCase());
    if (own) return own;
  }
  return '';
}
