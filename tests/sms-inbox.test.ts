import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeSnapshot } from './helpers';
import type { Snapshot, Transaction } from '@/lib/types';

/* The writing half of bank SMS: the wait, and what is done after it — against
   a database that is a few objects in memory. The reading is tested in
   bank-sms.test.ts. */

const db = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  snap: null as unknown,
  created: [] as { id: string; input: Record<string, unknown>; source: string }[],
  noted: [] as unknown[],
  income: [] as { id: string; input: Record<string, unknown> }[],
  assigned: {} as Record<string, string>,
  failIncome: false,
  now: '2026-11-25T15:00:00',
}));

vi.mock('@/lib/config', () => ({
  readConfigKey: async (k: string) => db.config[k] ?? null,
  writeConfigKey: async (k: string, v: unknown) => { db.config[k] = v; },
  updateConfigKey: async (k: string, mutate: (c: unknown) => unknown) => { db.config[k] = mutate(db.config[k] ?? []); return db.config[k]; },
}));
vi.mock('@/lib/snapshot', () => ({ getSnapshot: async () => db.snap, invalidateSnapshot: () => {} }));
vi.mock('@/lib/draft-auto', () => ({ SMS_SOURCE: 'sms', noteAutoAdded: async (rows: unknown[]) => { db.noted.push(...rows); } }));
vi.mock('@/lib/time', async (original) => ({ ...(await original<typeof import('@/lib/time')>()), nowIST: () => db.now }));
vi.mock('@/lib/transactions', async (original) => {
  const real = await original<typeof import('@/lib/transactions')>();
  return {
    idFromKey: real.idFromKey,
    createTransaction: async (input: Record<string, unknown> & { clientKey: string }, _ctx: unknown, source: string) => {
      const id = await real.idFromKey(input.clientKey);
      if (!db.created.some((c) => c.id === id)) db.created.push({ id, input, source });
      return { id, duplicate: false };
    },
  };
});

vi.mock('@/lib/supabase', () => ({ logEvent: async () => {} }));
vi.mock('@/lib/income', () => {
  const incomeIdFromKey = async (k: string) => `inc-${k}`;
  return {
    incomeIdFromKey,
    createIncome: async (input: Record<string, unknown> & { clientKey: string }) => {
      const id = await incomeIdFromKey(input.clientKey);
      const duplicate = db.income.some((c) => c.id === id);
      if (!duplicate) db.income.push({ id, input });
      return { id, duplicate };
    },
  };
});
vi.mock('@/lib/credit-config', () => ({
  CREDIT_KEY: 'credit_status',
  assignRepayment: async (id: string, person: string) => {
    if (db.failIncome) throw new Error('database said no');
    db.assigned[id] = person;
    return { id, person };
  },
}));

const { receiveSms, sweepSms, smsForPage, decideSms, decideMoneyInItem, ackMoneyIn, saveSenders } = await import('@/lib/sms-inbox');
const CTX = { actor: 'sms-auto', via: 'ingest-token' } as const;
const SMS = 'Rs.450.00 debited from your A/c XX2788 on 25-11-2026 14:20:10 to VPA kkbakery@okaxis. UPI Ref 432112345678 -Federal Bank';

const entry = (over: Partial<Transaction>): Transaction => ({
  id: 'e1', ts: '2026-11-25T14:22:00', amount: 450, method: 'Fi', category: 'Food', remarks: 'Bakery', userTags: [],
  kind: 'spend', cardAffected: null, cardDirection: null, tags: {}, verified: false, needsReview: false, deleted: false, source: 'shortcut', ...over,
} as Transaction);

function world(transactions: Transaction[] = [], config: Record<string, unknown> = {}) {
  db.config = { bank_methods: { 'Federal 2788': 'Fi' }, ...config };
  db.snap = makeSnapshot({ transactions, config: db.config } as never) as Snapshot;
  (db.snap as Snapshot).config = db.config;
  db.created = [];
  db.noted = [];
  db.income = [];
  db.assigned = {};
  db.failIncome = false;
}
const at = (t: string) => { db.now = t; };

beforeEach(() => { delete process.env.SMS_WAIT_MINUTES; });

describe('bank SMS — the wait, then one decision', () => {
  it('waits, then adds it: account from the bank label, payee as the description, source sms', async () => {
    world();
    at('2026-11-25T14:20:30');
    expect(await receiveSms(SMS, 'AD-FEDBNK')).toMatchObject({ ok: true, fresh: true });
    expect(await sweepSms(CTX)).toEqual({ added: 0, held: 0, matched: 0 }); // still waiting
    expect((await smsForPage()).waiting).toBe(1);

    at('2026-11-25T14:51:00');
    expect(await sweepSms(CTX)).toEqual({ added: 1, held: 0, matched: 0 });
    expect(db.created[0]).toMatchObject({
      source: 'sms',
      input: { amount: 450, method: 'Fi', category: '', remarks: 'kkbakery@okaxis', ts: '2026-11-25T14:20:10' },
    });
    expect(db.noted).toHaveLength(1);
    expect((await smsForPage()).waiting).toBe(0);
  });

  it('the same payment logged by hand meanwhile: matched, nothing added', async () => {
    world([entry({})]);
    at('2026-11-25T14:20:30');
    await receiveSms(SMS, '');
    at('2026-11-25T15:00:00');
    expect(await sweepSms(CTX)).toEqual({ added: 0, held: 0, matched: 1 });
    expect(db.created).toEqual([]);
  });

  it('the same amount that day at another time: held for a person, then answered', async () => {
    world([entry({ ts: '2026-11-25T09:00:00', remarks: 'Tea' })]);
    at('2026-11-25T14:20:30');
    await receiveSms(SMS, '');
    at('2026-11-25T15:00:00');
    expect(await sweepSms(CTX)).toEqual({ added: 0, held: 1, matched: 0 });
    const { held } = await smsForPage();
    expect(held[0]!.twin).toMatchObject({ remarks: 'Tea' });

    await decideSms(held[0]!.id, true, CTX);
    expect(db.created).toHaveLength(1);
    expect((await smsForPage()).held).toEqual([]);
  });

  it('the owner’s rule gives the category and the description', async () => {
    world([], { category_rules: [{ words: 'kkbakery@okaxis', category: 'Food', description: 'K K Bakery' }] });
    at('2026-11-25T14:20:30');
    await receiveSms(SMS, '');
    at('2026-11-25T15:00:00');
    await sweepSms(CTX);
    expect(db.created[0]!.input).toMatchObject({ category: 'Food', remarks: 'K K Bakery (kkbakery@okaxis)' });
  });

  it('the same SMS twice is one; what is not a payment out is refused and not stored', async () => {
    world();
    at('2026-11-25T14:20:30');
    await receiveSms(SMS, '');
    expect(await receiveSms(SMS, '')).toMatchObject({ ok: true, fresh: false });
    expect(await receiveSms('Your OTP is 123456', '')).toMatchObject({ ok: false });
    expect((db.config['sms_inbox'] as unknown[]).length).toBe(1);
  });

  it('SMS_WAIT_MINUTES changes the wait', async () => {
    world();
    process.env.SMS_WAIT_MINUTES = '0';
    at('2026-11-25T14:20:30');
    await receiveSms(SMS, '');
    expect((await sweepSms(CTX)).added).toBe(1);
  });
});

/* --- Money coming in ------------------------------------------------------ */

const IN = (amount = '500', ref = '432100000001', from = 'friend.one@okaxis') =>
  `Rs.${amount} credited to your A/c XX2788 on 25-11-2026 14:20:10 by VPA ${from}. UPI Ref ${ref} -Federal Bank`;
const SENDERS = { return_senders: [{ words: 'friend.one@okaxis', person: 'Friend' }, { words: 'my.other@bank', person: '' }] };
const lent = (amount: number) => entry({
  id: 'l1', ts: '2026-11-01T10:00:00', amount, category: 'Credit Given', remarks: 'Friend', kind: 'credit_given', tags: { creditGivenTo: 'Friend' },
} as never);
const got = (over: Record<string, unknown> = {}) => ({
  id: 'i1', ts: '2026-11-25T14:25:00', amount: 500, source: 'Credit Return', account: 'Fi', remarks: 'Friend', needsReview: false, deleted: false, ...over,
});
async function arrive(...messages: string[]) {
  at('2026-11-25T14:20:30');
  for (const m of messages) await receiveSms(m, '');
  at('2026-11-25T15:00:00');
}

describe('money coming in', () => {
  it('from a named friend: a Credit Return assigned to them, listed until OK', async () => {
    world([lent(2000)], SENDERS);
    await arrive(IN());
    expect(await sweepSms(CTX)).toEqual({ added: 1, held: 0, matched: 0 });
    expect(db.created).toEqual([]); // never a spend
    expect(db.income).toHaveLength(1);
    expect(db.income[0]!.input).toMatchObject({ amount: 500, source: 'Credit Return', account: 'Fi', remarks: 'Friend (friend.one@okaxis)', ts: '2026-11-25T14:20:10' });
    expect(db.assigned[db.income[0]!.id]).toBe('Friend');
    expect((await smsForPage()).moneyIn.added).toHaveLength(1);
    expect(await sweepSms(CTX)).toEqual({ added: 0, held: 0, matched: 0 });
    await ackMoneyIn();
    expect((await smsForPage()).moneyIn.added).toEqual([]);
  });

  it('from anyone else: held, and nothing is recorded', async () => {
    world([], SENDERS);
    await arrive(IN('500', '1', 'stranger@ybl'));
    expect(await sweepSms(CTX)).toEqual({ added: 0, held: 1, matched: 0 });
    expect(db.income).toEqual([]);
    expect((await smsForPage()).held).toEqual([]); // not among the payments out
    expect((await smsForPage()).moneyIn.held[0]).toMatchObject({ why: 'unknown' });
  });

  it('already on the income list: matched — but it answers for one SMS only', async () => {
    world([lent(2000)], SENDERS);
    (db.snap as Snapshot).income = [got()] as never;
    await arrive(IN('500', '1'), IN('500', '2'));
    // The first is the one on file. The second is another 500 the same day.
    expect(await sweepSms(CTX)).toEqual({ added: 1, held: 0, matched: 1 });
    expect(db.income).toHaveLength(1);
  });

  it('the same amount from no one named, or into another account: asked, never doubled', async () => {
    for (const other of [{ remarks: '' }, { account: 'SBI' }]) {
      world([lent(2000)], SENDERS);
      (db.snap as Snapshot).income = [got(other)] as never;
      await arrive(IN());
      expect(await sweepSms(CTX)).toEqual({ added: 0, held: 1, matched: 0 });
      expect((await smsForPage()).moneyIn.held[0]).toMatchObject({ why: 'maybe-recorded', person: 'Friend', twin: { id: 'i1' } });
    }
  });

  it('never recorded: a sender the owner said to leave out, and one they deleted afterwards', async () => {
    world([], SENDERS);
    await arrive(IN('500', '1', 'my.other@bank'));
    expect(await sweepSms(CTX)).toEqual({ added: 0, held: 0, matched: 0 });
    expect(db.income).toEqual([]);

    world([lent(2000)], SENDERS);
    await arrive(IN());
    const id = (db.config.sms_inbox as { id: string }[])[0]!.id;
    (db.snap as Snapshot).income = [got({ id: `inc-sms:${id}`, deleted: true })] as never;
    await sweepSms(CTX);
    expect(db.income).toEqual([]);
  });

  it('saved but not yet assigned: the next pass finishes it, without a second entry', async () => {
    world([lent(2000)], SENDERS);
    await arrive(IN());
    db.failIncome = true;
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await sweepSms(CTX)).toEqual({ added: 0, held: 0, matched: 0 });
    quiet.mockRestore();
    (db.snap as Snapshot).income = [got({ id: db.income[0]!.id })] as never;
    db.failIncome = false;
    expect(await sweepSms(CTX)).toEqual({ added: 1, held: 0, matched: 0 });
    expect(db.income).toHaveLength(1);
    expect(db.assigned[db.income[0]!.id]).toBe('Friend');
  });

  it('says when more came back than was owed', async () => {
    world([lent(300)], SENDERS);
    await arrive(IN());
    await sweepSms(CTX);
    expect((await smsForPage()).moneyIn.added[0]).toMatchObject({ over: 200 });
  });

  it('answering "Always" records it, and what else is waiting from the same sender', async () => {
    world([]);
    await arrive(IN('500', '1', 'new.friend@ybl'), IN('700', '2', 'new.friend@ybl'));
    await sweepSms(CTX);
    const first = (await smsForPage()).moneyIn.held.find((h) => h.reading.amount === 500)!;
    await decideMoneyInItem({ id: first.id, add: true, source: 'Credit Return', account: 'Fi', person: 'New Friend', always: true }, CTX);
    expect(db.config.return_senders).toEqual([{ words: 'new.friend@ybl', person: 'New Friend' }]);
    expect(db.income.map((i) => i.input.amount)).toEqual([500, 700]);
    expect((await smsForPage()).moneyIn.held).toEqual([]);
  });

  it('left out: gone from the list, nothing recorded; a held payment out is not answered here', async () => {
    world([]);
    await arrive(IN('500', '1', 'stranger@ybl'));
    await sweepSms(CTX);
    const h = (await smsForPage()).moneyIn.held[0]!;
    await expect(decideSms(h.id, true, CTX)).rejects.toThrow();
    await decideMoneyInItem({ id: h.id, add: false }, CTX);
    expect(db.income).toEqual([]);
    expect((await smsForPage()).moneyIn.held).toEqual([]);
  });

  it('a list with one name twice is refused', async () => {
    world([]);
    await expect(saveSenders([{ words: 'a@b', person: 'X' }, { words: 'A@B', person: 'Y' }], CTX)).rejects.toThrow(/twice/);
  });
});
