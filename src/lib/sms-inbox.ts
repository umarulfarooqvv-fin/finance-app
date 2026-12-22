import 'server-only';
import { readConfigKey, updateConfigKey, writeConfigKey } from '@/lib/config';
import { readBankSms, smsMethod, type SmsReading } from '@/lib/bank-sms';
import { bankMethodsFrom } from '@/lib/bank-methods';
import { described, ruleFor, rulesFrom } from '@/lib/category-rules';
import { entryInput, findTwin, gapErrors } from '@/lib/draft-entries';
import { normaliseMerchant } from '@/lib/merchant';
import { noteAutoAdded, SMS_SOURCE } from '@/lib/draft-auto';
import { createTransaction, idFromKey } from '@/lib/transactions';
import { getSnapshot, invalidateSnapshot } from '@/lib/snapshot';
import { addSeconds, dayOf, nowIST } from '@/lib/time';
import { decideMoneyIn, type Received } from '@/lib/money-in';
import { senderErrors, senderFor, SENDERS_KEY, sendersFrom, withSender, type ReturnSender } from '@/lib/return-senders';
import { createIncome, incomeIdFromKey } from '@/lib/income';
import { assignRepayment, CREDIT_KEY } from '@/lib/credit-config';
import { creditLedger, personKey, type CreditConfig } from '@/lib/credit';
import { validateIncome } from '@/lib/validation';
import { round2 } from '@/lib/money';
import { logEvent } from '@/lib/supabase';
import type { Snapshot } from '@/lib/types';
import type { Actor } from '@/lib/auth';

/* ===========================================================================
   Bank SMS alerts becoming entries — the third thing the app does without
   being asked, and like the other two (lib/draft-auto, lib/photo-check)
   asked for by the owner and never silent.

   An iPhone Shortcut automation forwards each alert that says money left an
   account (/api/sms). lib/bank-sms reads it; an OTP, a reminder or a money
   request is never stored.

   MONEY COMING IN is taken too, and waits the same way. lib/money-in decides:
   from someone the owner named as paying back (`return_senders`) it becomes
   income, "Credit Return", assigned to that person; from anyone else it is
   held for an answer. What was recorded is listed until "OK".

   IT WAITS before acting (`SMS_WAIT_MINUTES`, default 30). The owner logs
   most spends himself from the Daily Spent Shortcut, often a minute after
   paying, and the SMS usually arrives first. Acting at once would make every
   such payment twice. After the wait:

     - an entry on file that is certainly this payment (findTwin's SURE: same
       amount, within 10 minutes, no other account named) — MATCHED, nothing
       added;
     - one that may be (same amount that day) — HELD, listed on Today and
       Entries for "Add it" / "Already recorded";
     - nothing like it — ADDED, with the account `bank_methods` resolves (or
       blank), the category the owner's rules give (or blank, and then listed
       as needing it), source `sms`, and noted in the auto-added list.

   The entry's id comes from the UPI reference (or the message), so a resent
   SMS or a second sweep finds the same entry instead of making another.

   Swept whenever another SMS arrives, a spend is logged, or Today / Entries
   is opened — there is no timer.
   =========================================================================== */

const KEY = 'sms_inbox';
const KEEP = 300;

export type SmsStatus = 'waiting' | 'held' | 'added' | 'matched' | 'dismissed';

export type SmsItem = {
  /** Money in: who it was recorded as coming back from. */
  person?: string;
  /** Money in: why it is held. */
  why?: 'unknown' | 'maybe-recorded' | 'account';
  /** Money in: how much more it was than that person owed. */
  over?: number;
  /** Money in: listed as recorded, until acknowledged. */
  seen?: boolean;
  id: string;
  /** When it arrived (IST). */
  at: string;
  text: string;
  from: string;
  reading: SmsReading;
  status: SmsStatus;
  /** The entry it became, or the one it matched. */
  tx?: string;
  /** Held: the entry it may be. */
  twin?: { id: string | null; ts: string; amount: number; method: string; remarks: string };
};

export function smsWaitMinutes(): number {
  const n = Number(process.env.SMS_WAIT_MINUTES);
  return Number.isFinite(n) && n >= 0 ? n : 30;
}

async function readInbox(): Promise<SmsItem[]> {
  try {
    return (await readConfigKey<SmsItem[]>(KEY)) ?? [];
  } catch {
    return [];
  }
}

async function idOf(text: string, ref: string | null): Promise<string> {
  if (ref) return `ref-${ref}`;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text.replace(/\s+/g, ' ').trim()));
  return `sms-${[...new Uint8Array(hash)].slice(0, 10).map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

const unseenReturn = (x: SmsItem) => x.reading.direction === 'in' && x.status === 'added' && !x.seen;

/** Keep the newest; what is finished and over a month old goes. */
function prune(list: SmsItem[], now: string): SmsItem[] {
  const old = addSeconds(now, -30 * 86400);
  return list.filter((x) => x.status === 'waiting' || x.status === 'held' || unseenReturn(x) || x.at > old).slice(0, KEEP);
}

/** Take one SMS in. Refused, with the reason, unless it is a completed payment, out or in. */
export async function receiveSms(text: string, from: string): Promise<{ ok: true; id: string; fresh: boolean; incoming: boolean } | { ok: false; reason: string }> {
  const at = nowIST();
  const read = readBankSms(text, at, from);
  if (!read.ok) return read;
  const id = await idOf(text, read.reading.ref);
  let fresh = false;
  await updateConfigKey<SmsItem[]>(KEY, (raw) => {
    const list = Array.isArray(raw) ? raw : [];
    if (list.some((x) => x.id === id)) return list;
    fresh = true;
    return prune([{ id, at, text: text.trim().slice(0, 600), from: from.trim().slice(0, 40), reading: read.reading, status: 'waiting' }, ...list], at);
  });
  return { ok: true, id, fresh, incoming: read.reading.direction === 'in' };
}

/** Make the entry for one SMS. */
async function addEntry(item: SmsItem, ctx: Actor, today: string): Promise<{ tx: string; rule: string | null } | { error: string }> {
  const snap = await getSnapshot();
  const r = item.reading;
  const rule = r.payee ? ruleFor(r.payee, rulesFrom(snap.config)) : null;
  const input = entryInput({
    ts: r.ts,
    amount: r.amount,
    method: smsMethod(r, bankMethodsFrom(snap.config)),
    category: rule?.category ?? '',
    remarks: described(r.payee || 'UPI payment', rule),
    tags: [],
    merchant: normaliseMerchant(r.payee),
  });
  const errors = gapErrors(input, today);
  if (errors) return { error: Object.values(errors)[0] ?? 'Not a valid entry.' };
  const { id } = await createTransaction({ ...input, clientKey: `sms:${item.id}` }, ctx, SMS_SOURCE);
  return { tx: id, rule: rule?.words ?? null };
}

/**
 * Settle every SMS that has waited long enough: matched, held or added.
 * Safe to run at once from two requests — each decision is written by id,
 * and the entry's id comes from the SMS.
 */
export async function sweepSms(ctx: Actor): Promise<{ added: number; held: number; matched: number }> {
  const now = nowIST();
  const due = addSeconds(now, -smsWaitMinutes() * 60);
  const inbox = await readInbox();
  const waiting = inbox.filter((x) => x.status === 'waiting' && x.at <= due);
  if (waiting.length === 0) return { added: 0, held: 0, matched: 0 };

  const snap = await getSnapshot({ force: true });
  const today = dayOf(now);
  const known = snap.transactions
    .filter((t) => !t.deleted && t.ts && t.amount != null)
    .map((t) => ({ id: t.id as string | null, ts: t.ts!, amount: t.amount!, method: t.method, remarks: t.remarks || t.category }));

  const decided: Record<string, Partial<SmsItem>> = {};
  const added: { tx: string; rule: string | null }[] = [];
  const returned = await settleMoneyIn(waiting.filter((x) => x.reading.direction === 'in'), inbox, snap, ctx, decided);
  for (const item of waiting.sort((a, b) => (a.reading.ts < b.reading.ts ? -1 : 1))) {
    const r = item.reading;
    if (r.direction === 'in') continue;
    const method = smsMethod(r, bankMethodsFrom(snap.config));
    // A pass cut short after saving: its own entry (keyed by the SMS) is already there.
    const ownId = await idFromKey(`sms:${item.id}`);
    const own = snap.transactions.find((t) => t.id === ownId && !t.deleted);
    const twin = own ? null : findTwin({ ts: r.ts, timed: r.timed, amount: r.amount, method, remarks: r.payee }, known);
    if (own) { decided[item.id] = { status: 'added', tx: own.id }; continue; }
    if (twin?.sure) { decided[item.id] = { status: 'matched', ...(twin.id ? { tx: twin.id } : {}) }; continue; }
    if (twin) { decided[item.id] = { status: 'held', twin }; continue; }
    try {
      const made = await addEntry(item, ctx, today);
      if ('error' in made) { decided[item.id] = { status: 'held' }; continue; }
      decided[item.id] = { status: 'added', tx: made.tx };
      added.push(made);
      // The next SMS is compared with this one too: two alerts for one payment make one entry.
      known.push({ id: made.tx, ts: r.ts, amount: r.amount, method, remarks: r.payee });
    } catch (err) {
      console.error('[sms]', item.id, err instanceof Error ? err.message : err);
    }
  }

  await updateConfigKey<SmsItem[]>(KEY, (raw) => (Array.isArray(raw) ? raw : []).map((x) => (
    decided[x.id] && x.status === 'waiting' ? { ...x, ...decided[x.id] } as SmsItem : x
  )));
  await noteAutoAdded(added);
  if (added.length || returned) invalidateSnapshot();
  const count = (s: SmsStatus) => Object.values(decided).filter((d) => d.status === s).length;
  return { added: added.length + returned, held: count('held'), matched: count('matched') };
}

/** What Today and Entries show: SMS held for a person, and how many are still waiting. */
export async function smsForPage(): Promise<{ held: SmsItem[]; waiting: number; moneyIn: { held: SmsItem[]; added: SmsItem[] } }> {
  const list = await readInbox();
  const newest = (a: SmsItem, b: SmsItem) => (a.reading.ts < b.reading.ts ? 1 : -1);
  const held = list.filter((x) => x.status === 'held').sort(newest);
  return {
    held: held.filter((x) => x.reading.direction !== 'in'),
    moneyIn: { held: held.filter((x) => x.reading.direction === 'in'), added: list.filter(unseenReturn).sort(newest) },
    waiting: list.filter((x) => x.status === 'waiting').length,
  };
}

/** A person's answer to a held SMS: add it after all, or it was already recorded. */
export async function decideSms(id: string, add: boolean, ctx: Actor): Promise<{ tx?: string }> {
  const item = (await readInbox()).find((x) => x.id === id);
  if (!item || item.status !== 'held' || item.reading.direction === 'in') throw new Error('That message has already been dealt with.');
  let tx: string | undefined;
  if (add) {
    const made = await addEntry(item, ctx, dayOf(nowIST()));
    if ('error' in made) throw new Error(`${made.error} Add it from Entries instead.`);
    tx = made.tx;
    await noteAutoAdded([made]);
    invalidateSnapshot();
  }
  await updateConfigKey<SmsItem[]>(KEY, (raw) => (Array.isArray(raw) ? raw : []).map((x) => (
    x.id === id ? { ...x, status: add ? 'added' : 'dismissed', ...(tx ? { tx } : {}) } as SmsItem : x
  )));
  return tx ? { tx } : {};
}

/* ---------------------------------------------------------------------------
   Money coming in.
   --------------------------------------------------------------------------- */

/** Everything on file that may already be a received payment, and who each was said to be from. */
function receivedOnFile(snap: Snapshot): Received[] {
  const assigned = (snap.config[CREDIT_KEY] as CreditConfig | undefined)?.assignRepayment ?? {};
  return [
    ...snap.income.map((i) => ({ ...i, account: i.account, remarks: i.remarks })),
    // An older way of writing a repayment: an entry in the Credit Return category.
    ...snap.transactions.filter((t) => t.category === 'Credit Return').map((t) => ({ ...t, account: t.method })),
  ]
    .filter((x) => !x.deleted && x.ts && x.amount != null)
    .map((x) => ({ id: x.id, ts: x.ts!, amount: x.amount!, account: x.account, remarks: x.remarks, person: assigned[x.id] || null }));
}

/** How much more this is than the person owed, if it is. */
function moreThanOwed(snap: Snapshot, person: string, amount: number): number | null {
  const owed = creditLedger(snap).people.find((p) => personKey(p.person) === personKey(person))?.outstanding ?? 0;
  const over = round2(amount - owed);
  return over > 0.005 ? over : null;
}

/** Save one received payment as income and, for a return, say who it is from. Safe to repeat. */
async function saveMoneyIn(
  item: SmsItem,
  as: { source: string; account: string; person: string },
  ctx: Actor,
): Promise<string> {
  const r = item.reading;
  const payer = r.payee || 'Bank transfer';
  const input = {
    ts: r.ts, amount: r.amount, source: as.source, account: as.account,
    // The ledger's name first, the bank's kept after it.
    remarks: as.person && personKey(as.person) !== personKey(payer) ? `${as.person} (${payer})` : payer,
  };
  const errors = validateIncome(input, dayOf(nowIST()));
  if (errors) throw new Error(Object.values(errors)[0] ?? 'Not a valid entry.');
  const { id } = await createIncome({ ...input, clientKey: `sms:${item.id}` }, ctx);
  if (as.person) await assignRepayment(id, as.person, ctx);
  return id;
}

/** Decide each received payment whose wait is over. Returns how many were recorded. */
async function settleMoneyIn(
  items: SmsItem[], inbox: SmsItem[], snap: Snapshot, ctx: Actor, decided: Record<string, Partial<SmsItem>>,
): Promise<number> {
  if (items.length === 0) return 0;
  const senders = sendersFrom(snap.config);
  const recorded = receivedOnFile(snap);
  // Payments another SMS already became, or was matched to.
  const claimed = new Set(inbox.filter((x) => x.reading.direction === 'in' && x.tx).map((x) => x.tx!));
  const extra = new Map<string, number>();
  let saved = 0;

  for (const item of items.sort((a, b) => (a.reading.ts < b.reading.ts ? -1 : 1))) {
    const r = item.reading;
    const account = smsMethod(r, bankMethodsFrom(snap.config));
    const ownId = await incomeIdFromKey(`sms:${item.id}`);
    const own = snap.income.find((i) => i.id === ownId);
    // Recorded by an earlier pass and since deleted: the owner's answer, left alone.
    if (own?.deleted) { decided[item.id] = { status: 'dismissed' }; continue; }

    const d = own
      ? { do: 'add' as const, person: senderFor(r.payee, senders)?.person ?? '' }
      : decideMoneyIn({ ts: r.ts, amount: r.amount, account, payer: r.payee }, senders, recorded, claimed);
    if (d.do === 'leave') { decided[item.id] = { status: 'dismissed' }; continue; }
    if (d.do === 'match') { decided[item.id] = { status: 'matched', tx: d.id }; claimed.add(d.id); continue; }
    if (d.do === 'hold') {
      const t = d.twin;
      decided[item.id] = {
        status: 'held', why: d.why, ...(d.person ? { person: d.person } : {}),
        ...(t ? { twin: { id: t.id, ts: t.ts, amount: t.amount, method: t.account, remarks: t.remarks } } : {}),
      };
      continue;
    }
    try {
      const tx = await saveMoneyIn(item, { source: 'Credit Return', account, person: d.person }, ctx);
      claimed.add(tx);
      // Two returns in one pass: the second is measured against what the first left.
      const before = extra.get(d.person) ?? 0;
      const over = own || !d.person ? null : moreThanOwed(snap, d.person, r.amount + before);
      extra.set(d.person, before + r.amount);
      decided[item.id] = {
        status: 'added', tx, person: d.person, ...(over ? { over: Math.min(over, r.amount) } : {}),
      };
      saved += 1;
    } catch (err) {
      // Still waiting; the next pass finds whatever was saved by its id.
      console.error('[sms-in]', item.id, err instanceof Error ? err.message : err);
    }
  }
  return saved;
}

/** Ask again about held money whose sender is now known. A possible duplicate still needs its own answer. */
async function requeueKnown(senders: ReturnSender[]): Promise<void> {
  await updateConfigKey<SmsItem[]>(KEY, (raw) => (Array.isArray(raw) ? raw : []).map((x) => {
    if (x.status !== 'held' || x.reading.direction !== 'in' || x.why !== 'unknown' || !senderFor(x.reading.payee, senders)) return x;
    const { why: _why, ...rest } = x;
    return { ...rest, status: 'waiting' } as SmsItem;
  }));
}

/** Replace the list of who pays back, and act on anything held that it now answers. */
export async function saveSenders(senders: ReturnSender[], ctx: Actor): Promise<{ saved: number; recorded: number }> {
  const problem = senderErrors(senders);
  if (problem) throw new Error(problem);
  const clean = senders.map((s) => ({ words: s.words.trim(), person: s.person.trim() }));
  await writeConfigKey(SENDERS_KEY, clean);
  await logEvent('return-senders.save', { count: clean.length, by: ctx.actor, via: ctx.via });
  await requeueKnown(clean);
  invalidateSnapshot();
  return { saved: clean.length, recorded: (await sweepSms(ctx)).added };
}

export type MoneyInAnswer =
  | { id: string; add: false; always?: boolean }
  | { id: string; add: true; source: string; account: string; person: string; always?: boolean };

/** A person's answer about held money: what it was, or that it is not to be recorded. */
export async function decideMoneyInItem(a: MoneyInAnswer, ctx: Actor): Promise<{ tx?: string }> {
  const item = (await readInbox()).find((x) => x.id === a.id);
  if (!item || item.status !== 'held' || item.reading.direction !== 'in') throw new Error('That message has already been dealt with.');
  const person = a.add && a.source === 'Credit Return' ? a.person.trim() : '';
  const tx = a.add ? await saveMoneyIn(item, { source: a.source, account: a.account, person }, ctx) : undefined;
  await updateConfigKey<SmsItem[]>(KEY, (raw) => (Array.isArray(raw) ? raw : []).map((x) => (
    // Seen: the person just did it, so there is nothing to tell them.
    x.id === a.id ? { ...x, status: tx ? 'added' : 'dismissed', seen: true, ...(tx ? { tx } : {}), ...(person ? { person } : {}) } as SmsItem : x
  )));
  if (tx) invalidateSnapshot();
  // "Always" is a rule only for a return, or for a sender never to record.
  if (a.always && item.reading.payee && (person || !a.add)) {
    const current = sendersFrom({ [SENDERS_KEY]: await readConfigKey<unknown>(SENDERS_KEY) });
    await saveSenders(withSender(current, { words: item.reading.payee, person }), ctx);
  }
  return tx ? { tx } : {};
}

/** "OK, seen" on the returns recorded without asking. */
export async function ackMoneyIn(): Promise<void> {
  await updateConfigKey<SmsItem[]>(KEY, (raw) => (Array.isArray(raw) ? raw : []).map((x) => (unseenReturn(x) ? { ...x, seen: true } : x)));
}
