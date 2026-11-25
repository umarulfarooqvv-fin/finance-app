'use server';

import { guardedAction, MONEY_PATHS } from '@/lib/actions';
import { decideSms } from '@/lib/sms-inbox';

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
