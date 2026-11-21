'use server';

import { cookies } from 'next/headers';
import { guardedAction } from '@/lib/actions';
import { readPasskeys, savePasskeys } from '@/lib/passkeys';
import { RELOCK_COOKIE } from '@/lib/unlock';

/* NOTE — a 'use server' module may export ASYNC FUNCTIONS ONLY. */

/**
 * Forget one passkey. That device then unlocks with the PIN, and — when it was
 * the last passkey — this device stops locking itself when idle, since there
 * would be nothing but the PIN to open it with every few minutes.
 */
export const removePasskeyAction = guardedAction(
  {
    name: 'passkey.remove',
    revalidate: ['/settings'],
    validate: (i: { id: string }) => (i.id?.trim() ? null : { id: 'Which passkey?' }),
  },
  async (input) => {
    const all = await readPasskeys();
    const left = all.filter((p) => p.id !== input.id);
    await savePasskeys(left);
    if (left.length === 0) (await cookies()).delete(RELOCK_COOKIE);
    return { left: left.length };
  },
);
