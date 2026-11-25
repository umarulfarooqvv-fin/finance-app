import 'server-only';
import { readConfigKey, updateConfigKey } from '@/lib/config';
import { readBankSms, smsMethod, type SmsReading } from '@/lib/bank-sms';
import { bankMethodsFrom } from '@/lib/bank-methods';
import { described, ruleFor, rulesFrom } from '@/lib/category-rules';
import { entryInput, findTwin, gapErrors } from '@/lib/draft-entries';
import { noteAutoAdded, SMS_SOURCE } from '@/lib/draft-auto';
import { createTransaction, idFromKey } from '@/lib/transactions';
import { getSnapshot, invalidateSnapshot } from '@/lib/snapshot';
import { addSeconds, dayOf, nowIST } from '@/lib/time';
import type { Actor } from '@/lib/auth';

/* ===========================================================================
   Bank SMS alerts becoming entries — the third thing the app does without
   being asked, and like the other two (lib/draft-auto, lib/photo-check)
   asked for by the owner and never silent.

   An iPhone Shortcut automation forwards each alert that says money left an
   account (/api/sms). lib/bank-sms reads it; only a payment going out is
   kept, and an OTP or a credit is never stored.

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

/** Keep the newest; what is finished and over a month old goes. */
function prune(list: SmsItem[], now: string): SmsItem[] {
  const old = addSeconds(now, -30 * 86400);
  return list.filter((x) => x.status === 'waiting' || x.status === 'held' || x.at > old).slice(0, KEEP);
}

/** Take one SMS in. Refused, with the reason, unless it is a payment going out. */
export async function receiveSms(text: string, from: string): Promise<{ ok: true; id: string; fresh: boolean } | { ok: false; reason: string }> {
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
  return { ok: true, id, fresh };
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
  const waiting = (await readInbox()).filter((x) => x.status === 'waiting' && x.at <= due);
  if (waiting.length === 0) return { added: 0, held: 0, matched: 0 };

  const snap = await getSnapshot({ force: true });
  const today = dayOf(now);
  const known = snap.transactions
    .filter((t) => !t.deleted && t.ts && t.amount != null)
    .map((t) => ({ id: t.id as string | null, ts: t.ts!, amount: t.amount!, method: t.method, remarks: t.remarks || t.category }));

  const decided: Record<string, Partial<SmsItem>> = {};
  const added: { tx: string; rule: string | null }[] = [];
  for (const item of waiting.sort((a, b) => (a.reading.ts < b.reading.ts ? -1 : 1))) {
    const r = item.reading;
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
  if (added.length) invalidateSnapshot();
  const count = (s: SmsStatus) => Object.values(decided).filter((d) => d.status === s).length;
  return { added: added.length, held: count('held'), matched: count('matched') };
}

/** What Today and Entries show: SMS held for a person, and how many are still waiting. */
export async function smsForPage(): Promise<{ held: SmsItem[]; waiting: number }> {
  const list = await readInbox();
  return {
    held: list.filter((x) => x.status === 'held').sort((a, b) => (a.reading.ts < b.reading.ts ? 1 : -1)),
    waiting: list.filter((x) => x.status === 'waiting').length,
  };
}

/** A person's answer to a held SMS: add it after all, or it was already recorded. */
export async function decideSms(id: string, add: boolean, ctx: Actor): Promise<{ tx?: string }> {
  const item = (await readInbox()).find((x) => x.id === id);
  if (!item || item.status !== 'held') throw new Error('That message has already been dealt with.');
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
