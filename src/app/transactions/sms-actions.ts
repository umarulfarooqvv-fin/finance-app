'use server';

import { guardedAction, MONEY_PATHS } from '@/lib/actions';
import { ackMoneyIn, decideMoneyInItem, decideSms, type MoneyInAnswer } from '@/lib/sms-inbox';
import { INCOME_ACCOUNTS, INCOME_SOURCES } from '@/lib/types';
import type { FieldErrors } from '@/lib/action-result';

/* A person's answer to a bank SMS the app held back because an entry on file
   may already be that payment (lib/sms-inbox): add it after all, or it was
   already recorded. NOTE — a 'use server' module may export ASYNC FUNCTIONS ONLY. */

export const decideSmsAction = guardedAction(
  {
    name: 'sms.decide',
    revalidate: MONEY_PATHS,
    validate: (i: { id: string; add: boolean }) => (i.id?.trim() ? null : { id: 'Missing message.' }),
  },
  async (input, ctx) => decideSms(input.id, input.add, ctx),
);

/** What held money coming in was: a repayment, other income, or not to be recorded. */
export const decideMoneyInAction = guardedAction(
  {
    name: 'sms.money-in',
    revalidate: [...MONEY_PATHS, '/income', '/settings'],
    validate: (i: MoneyInAnswer): FieldErrors | null => {
      if (!i.id?.trim()) return { id: 'Missing message.' };
      if (!i.add) return null;
      if (!(INCOME_SOURCES as readonly string[]).includes(i.source)) return { source: 'Say what it was.' };
      if (!(INCOME_ACCOUNTS as readonly string[]).includes(i.account)) return { account: 'Which account received it?' };
      if (i.source === 'Credit Return' && !i.person?.trim()) return { person: 'Who paid you back?' };
      return (i.person ?? '').length > 80 ? { person: 'Keep the name short.' } : null;
    },
  },
  async (input, ctx) => decideMoneyInItem(input, ctx),
);

/** "OK" on the returns recorded without asking. */
export const ackMoneyInAction = guardedAction(
  { name: 'sms.money-in.ack', revalidate: ['/', '/transactions', '/income'] },
  async (_input: Record<string, never>) => { await ackMoneyIn(); return { ok: true }; },
);
