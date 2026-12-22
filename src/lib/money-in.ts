import { personKey } from '@/lib/credit';
import { payeeKey } from '@/lib/payee-hint';
import { senderFor, type ReturnSender } from '@/lib/return-senders';
import { addDays, dayOf, type Instant } from '@/lib/time';
import { INCOME_ACCOUNTS } from '@/lib/types';

/* ===========================================================================
   A bank SMS says money came in. What is it?

     leave — from a sender the owner said never to record
     match — already on the income list: same day, amount and account, and the
             same person. Nothing is added
     add   — a known sender, and nothing like it on file: a Credit Return
     hold  — everything else waits for a person. An unknown sender may be a
             salary, a refund or a friend, and a wrong "repaid" wipes out a
             debt nobody paid — so it is never guessed

   EACH RECORDED PAYMENT ANSWERS FOR ONE SMS ONLY (`claimed`). A friend who
   sends ₹500 twice in a day has paid ₹1,000, and the first one's entry must
   not swallow the second.

   Pure: decides, writes nothing.
   =========================================================================== */

export type Received = {
  id: string; ts: Instant; amount: number; account: string; remarks: string;
  /** The person this repayment was assigned to, if anyone said. */
  person: string | null;
};

export type MoneyIn =
  | { do: 'leave' }
  | { do: 'match'; id: string }
  | { do: 'add'; person: string }
  | { do: 'hold'; why: 'unknown' | 'maybe-recorded' | 'account'; person: string | null; twin: Received | null };

const paise = (n: number) => Math.round(n * 100);

export function decideMoneyIn(
  m: { ts: Instant; amount: number; account: string; payer: string },
  senders: ReturnSender[],
  recorded: Received[],
  claimed: ReadonlySet<string>,
): MoneyIn {
  const sender = m.payer ? senderFor(m.payer, senders) : null;
  if (sender && !sender.person) return { do: 'leave' };

  const day = dayOf(m.ts);
  const near = recorded.filter((r) => !claimed.has(r.id) && paise(r.amount) === paise(m.amount)
    && dayOf(r.ts) >= addDays(day, -1) && dayOf(r.ts) <= addDays(day, 1));
  const samePerson = (r: Received) => {
    if (sender && r.person) return personKey(r.person) === personKey(sender.person);
    const says = ` ${payeeKey(r.remarks)} `;
    return [m.payer, sender?.person ?? ''].some((n) => payeeKey(n) !== '' && says.includes(` ${payeeKey(n)} `));
  };
  const sure = near.find((r) => dayOf(r.ts) === day && r.account === m.account && samePerson(r));
  if (sure) return { do: 'match', id: sure.id };

  const person = sender?.person ?? null;
  const twin = near.find((r) => dayOf(r.ts) === day) ?? near[0] ?? null;
  if (twin) return { do: 'hold', why: 'maybe-recorded', person, twin };
  if (!person) return { do: 'hold', why: 'unknown', person, twin: null };
  if (!(INCOME_ACCOUNTS as readonly string[]).includes(m.account)) return { do: 'hold', why: 'account', person, twin: null };
  return { do: 'add', person };
}
