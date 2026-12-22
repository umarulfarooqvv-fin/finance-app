'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { ArrowDownLeft } from 'lucide-react';
import { ackMoneyInAction, decideMoneyInAction } from '@/app/transactions/sms-actions';
import { Button } from '@/components/ui/button';
import { inputClass } from '@/components/ui/field';
import { Money } from '@/components/ui/primitives';
import { useToast } from '@/components/ui/toast';
import { cn } from '@/lib/cn';
import { formatDayShort } from '@/lib/time';
import { INCOME_ACCOUNTS, INCOME_SOURCES } from '@/lib/types';
import type { SmsItem } from '@/lib/sms-inbox';

/* Money a bank SMS said came in (lib/money-in).

     - ASKED ABOUT: the sender is not known, or it may be on file already.
       Nothing is recorded until it is answered.
     - RECORDED: Credit Returns made without asking, shown until "OK" —
       automatic is never quiet. */

const when = (ts: string) => `${formatDayShort(ts.slice(0, 10))}, ${ts.slice(11, 16)}`;
const field = cn(inputClass(), 'h-8 w-auto min-w-0 px-2 py-0 text-xs');

function Question({ item, account, people }: { item: SmsItem; account: string; people: string[] }) {
  const router = useRouter();
  const { notify } = useToast();
  const [pending, start] = useTransition();
  const [source, setSource] = useState<string>(item.person ? 'Credit Return' : '');
  const [person, setPerson] = useState(item.person ?? '');
  const [into, setInto] = useState(account);
  const [always, setAlways] = useState(false);
  const payer = item.reading.payee;
  const isReturn = source === 'Credit Return';

  const answer = (add: boolean) => start(async () => {
    const res = await decideMoneyInAction(add
      ? { id: item.id, add, source, account: into, person: isReturn ? person : '', always: always && isReturn }
      : { id: item.id, add, always: always && !source });
    if (!res.ok) { notify('error', res.error); return; }
    notify('success', add ? (isReturn ? `Recorded as paid back by ${person.trim()}.` : 'Recorded as income.') : 'Left out.');
    router.refresh();
  });

  return (
    <li className="flex flex-col gap-2 rounded-[var(--radius-field)] bg-[var(--color-surface)] px-3 py-2 text-xs">
      <span>
        <span className="font-medium text-[var(--color-ink)]">{payer || 'Sender not shown'}</span>
        <span className="text-[var(--color-ink-3)]"> · </span>
        <Money value={item.reading.amount} size="sm" tone="credit" />
        <span className="block text-[11px] text-[var(--color-ink-3)]">{when(item.reading.ts)}</span>
        {item.twin ? (
          <span className="block text-[11px] text-[var(--color-warn)]">
            Maybe already recorded: {item.twin.remarks || 'an entry'} · {item.twin.method || 'no account'} · {when(item.twin.ts)}
          </span>
        ) : null}
      </span>
      <span className="flex flex-wrap items-center gap-1.5">
        <select aria-label="What it was" value={source} onChange={(e) => setSource(e.target.value)} className={field}>
          <option value="">What was it?</option>
          {INCOME_SOURCES.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        {isReturn ? (
          <>
            <input
              aria-label="Who paid you back" placeholder="Who paid you back?" maxLength={80}
              list={`people-${item.id}`} value={person} onChange={(e) => setPerson(e.target.value)}
              className={cn(field, 'flex-1 basis-36')}
            />
            <datalist id={`people-${item.id}`}>{people.map((p) => <option key={p} value={p} />)}</datalist>
          </>
        ) : null}
        <select aria-label="Account it landed in" value={into} onChange={(e) => setInto(e.target.value)} className={field}>
          <option value="">Into…</option>
          {INCOME_ACCOUNTS.map((a) => <option key={a} value={a}>{a}</option>)}
        </select>
      </span>
      <span className="flex flex-wrap items-center justify-end gap-2">
        {payer && (isReturn || !source) ? (
          <label className="mr-auto flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--color-ink-2)]">
            <input type="checkbox" checked={always} onChange={(e) => setAlways(e.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--color-accent)]" />
            {isReturn ? `Always, for ${payer}` : `Never record money from ${payer}`}
          </label>
        ) : null}
        <Button size="sm" variant="secondary" disabled={pending} onClick={() => answer(false)}>
          {item.twin ? 'Already recorded' : 'Leave out'}
        </Button>
        <Button size="sm" disabled={pending || !source || !into || (isReturn && !person.trim())} onClick={() => answer(true)}>Record it</Button>
      </span>
    </li>
  );
}

export function MoneyInNotice({ held, added, accounts, people }: {
  held: SmsItem[];
  added: SmsItem[];
  /** Message id -> the account it landed in, when known. */
  accounts: Record<string, string>;
  people: string[];
}) {
  const router = useRouter();
  const { notify } = useToast();
  const [pending, start] = useTransition();
  if (held.length === 0 && added.length === 0) return null;

  const ack = () => start(async () => {
    const res = await ackMoneyInAction({});
    if (!res.ok) { notify('error', res.error); return; }
    router.refresh();
  });

  return (
    <>
      {held.length > 0 ? (
        <section aria-label="Money that came in" className="mb-4 rounded-[var(--radius-card)] border border-[var(--color-warn)] p-3 sm:p-4">
          <h2 className="flex items-center gap-1.5 text-xs font-semibold text-[var(--color-warn)]">
            <ArrowDownLeft className="h-3.5 w-3.5" aria-hidden="true" />
            {held.length === 1 ? 'Money came in — what was it?' : `Money came in ${held.length} times — what was it?`}
          </h2>
          <p className="mb-2 mt-0.5 text-[11px] text-[var(--color-ink-3)]">
            Not recorded yet ·{' '}
            <Link href="/settings#return-senders" className="text-[var(--color-accent)]">Who pays you back</Link>
          </p>
          <ul className="flex flex-col gap-2">
            {held.map((h) => <Question key={h.id} item={h} account={accounts[h.id] ?? ''} people={people} />)}
          </ul>
        </section>
      ) : null}

      {added.length > 0 ? (
        <section aria-label="Repayments recorded for you" className="mb-4 rounded-[var(--radius-card)] border border-[var(--color-accent)] bg-[var(--color-accent-soft)] p-3 sm:p-4">
          <div className="flex items-center gap-3">
            <h2 className="flex min-w-0 flex-1 items-center gap-1.5 text-xs font-semibold text-[var(--color-ink)]">
              <ArrowDownLeft className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {added.length === 1 ? 'A repayment was recorded for you' : `${added.length} repayments were recorded for you`}
            </h2>
            <Button size="sm" disabled={pending} onClick={ack}>OK</Button>
          </div>
          <ul className="mt-2 flex flex-col gap-1.5">
            {added.map((a) => (
              <li key={a.id} className="rounded-[var(--radius-field)] bg-[var(--color-surface)] px-3 py-2 text-xs">
                <span className="font-medium text-[var(--color-ink)]">{a.person || a.reading.payee}</span>
                <span className="text-[var(--color-ink-3)]"> paid back </span>
                <Money value={a.reading.amount} size="sm" tone="credit" />
                <span className="block text-[11px] text-[var(--color-ink-3)]">
                  {when(a.reading.ts)} · from {a.reading.payee}
                  {a.over ? <span className="text-[var(--color-warn)]"> · <Money value={a.over} size="sm" /> more than was owed</span> : null}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[11px] text-[var(--color-ink-3)]">
            Something wrong? Change it on <Link href="/income" className="text-[var(--color-accent)]">Income</Link>.
          </p>
        </section>
      ) : null}
    </>
  );
}
