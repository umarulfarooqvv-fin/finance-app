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

const { receiveSms, sweepSms, smsForPage, decideSms } = await import('@/lib/sms-inbox');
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
