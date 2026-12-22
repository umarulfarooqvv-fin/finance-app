import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyFilters, isNarrowed, queryString, readFilters } from '@/app/transactions/filters';
import { withRuleFor } from '@/lib/draft-entries';
import { normaliseEntry, toRow } from '@/lib/entry';
import { parseImport } from '@/lib/import-parse';
import { isMissingMerchant, merchantsUsed, normaliseMerchant } from '@/lib/merchant';
import { payeeHint } from '@/lib/payee-hint';
import { senderErrors, senderFor, sendersFrom, withSender } from '@/lib/return-senders';
import { tx } from './helpers';

/* Who was paid — a column of its own that may not exist yet. What matters
   most: before the migration nothing breaks and no entry is lost, and a caller
   that knows nothing of merchants never wipes one. */

const db = vi.hoisted(() => ({
  column: true,
  rows: [] as Record<string, unknown>[],
  inserted: [] as Record<string, unknown>[],
  patched: [] as Record<string, unknown>[],
}));
const missing = () => new Error(`Supabase 400 on transactions: {"code":"PGRST204","message":"Could not find the 'merchant' column of 'transactions' in the schema cache"}`);

vi.mock('@/lib/supabase', () => ({
  logEvent: async () => {},
  select: async () => db.rows,
  insert: async (_t: string, rows: Record<string, unknown>[]) => {
    if (!db.column && rows.some((r) => 'merchant' in r)) throw missing();
    db.inserted.push(...rows);
  },
  update: async (_t: string, _f: unknown, patch: Record<string, unknown>) => {
    if (!db.column && 'merchant' in patch) throw missing();
    db.patched.push(patch);
  },
}));
const { createTransaction, updateTransaction, setMerchant } = await import('@/lib/transactions');

const CTX = { actor: 'test', via: 'session' } as never;
const input = { amount: '90', method: 'Fi', category: 'Food', remarks: 'Tea', ts: '2026-11-25T10:00:00' };
beforeEach(() => { Object.assign(db, { column: true, rows: [], inserted: [], patched: [] }); });

describe('saving a merchant', () => {
  it('is stored, tidied, and left out of the row when there is none', async () => {
    await createTransaction({ ...input, merchant: '  K K   Bakery, Main ', clientKey: 'a' }, CTX);
    await createTransaction({ ...input, clientKey: 'b' }, CTX);
    expect(db.inserted[0]).toMatchObject({ merchant: 'K K Bakery Main', remarks: 'Tea' });
    expect(db.inserted[1]).not.toHaveProperty('merchant');
  });

  it('before the migration, the entry is saved without it — never lost', async () => {
    db.column = false;
    await createTransaction({ ...input, merchant: 'Shop', clientKey: 'a' }, CTX);
    expect(db.inserted).toHaveLength(1);
    expect(db.inserted[0]).not.toHaveProperty('merchant');
  });

  it('an edit that does not mention it leaves it alone; an empty one clears it', async () => {
    db.rows = [{ id: 'x', ...input, amount: 90, merchant: 'Shop', deleted: false }];
    await updateTransaction('x', input, CTX);
    expect(db.patched[0]).not.toHaveProperty('merchant');
    await updateTransaction('x', { ...input, merchant: '' }, CTX);
    expect(db.patched[1]).toMatchObject({ merchant: null });
  });

  it('on many entries: only those that change, and the statement tick stays', async () => {
    db.rows = [{ id: 'a', merchant: null }, { id: 'b', merchant: 'Shop' }];
    expect(await setMerchant(['a', 'b'], 'Shop', CTX)).toEqual({ changed: 1 });
    expect(db.patched[0]).not.toHaveProperty('verified');
    db.column = false;
    await expect(setMerchant(['a'], 'Other', CTX)).rejects.toThrow(/004_merchant/);
  });

  it('only the missing column reads as missing', () => {
    expect(isMissingMerchant(missing())).toBe(true);
    expect(isMissingMerchant(new Error('Supabase 400 on transactions: {"code":"42703","message":"column transactions.merchant does not exist"}'))).toBe(true);
    expect(isMissingMerchant(new Error('Supabase 503 on transactions?select=merchant: upstream'))).toBe(false);
    expect(isMissingMerchant(new Error('Supabase 400 on transactions: tx_merchant_len'))).toBe(false);
  });
});

describe('finding by merchant', () => {
  const rows = [
    tx({ merchant: 'K K Bakery', remarks: 'Tea' }), tx({ merchant: 'k.k. bakery', remarks: 'Bun' }),
    tx({ merchant: 'Book Shop', remarks: 'Pens' }), tx({ remarks: 'K K Bakery' }),
  ];
  it('filters whatever the casing, alone or several, and counts as narrowing', () => {
    const run = (merchant: string) => applyFilters(rows, readFilters({ merchant }), '2026-12-01T00:00:00').map((t) => t.remarks).sort();
    expect(run('K K Bakery')).toEqual(['Bun', 'Tea']);
    expect(run('K K Bakery,Book Shop')).toEqual(['Bun', 'Pens', 'Tea']);
    expect(isNarrowed(readFilters({ merchant: 'Book Shop' }))).toBe(true);
    expect(queryString({ merchant: 'Book Shop' }, {})).toContain('merchant=');
  });
  it('the search box looks in it too', () => {
    expect(applyFilters(rows, readFilters({ q: 'book' }), '2026-12-01T00:00:00')).toHaveLength(1);
  });
  it('one line per merchant, most used first', () => {
    expect(merchantsUsed(rows).map((m) => [m.name, m.used])).toEqual([['K K Bakery', 2], ['Book Shop', 1]]);
    expect(normaliseMerchant('a,b')).toBe('a b');
  });
});

describe('where a merchant comes from', () => {
  it('a labelled last column in a paste; a description with a pipe keeps its words', () => {
    const paste = (line: string) => parseImport(line, {}).rows[0]!;
    expect(paste('25/11/2026 13:00 | 90 | Fi | Food | Tea | merchant: K K Bakery')).toMatchObject({ remarks: 'Tea', merchant: 'K K Bakery' });
    expect(paste('25/11/2026 13:00 | 90 | Fi | Food | Tea | and a bun')).toMatchObject({ remarks: 'Tea | and a bun', merchant: '' });
    expect(paste('25/11/2026 13:00 | 90 | Fi | Food | Tea | merchant: UNREADABLE').merchant).toBe('');
  });
  it('the Shortcut can send one, and it does not change the entry’s id', async () => {
    const plain = await normaliseEntry(input);
    const named = await normaliseEntry({ ...input, merchant: 'K K Bakery' });
    expect(named.id).toBe(plain.id);
    expect(toRow(named)).toMatchObject({ merchant: 'K K Bakery' });
    expect(toRow(plain)).not.toHaveProperty('merchant');
  });
  it('a rule looks at the merchant first, and a name a rule knows is the merchant', () => {
    const rules = [{ words: 'kkbakery@okaxis', category: 'Food', description: 'Bakery' }];
    expect(withRuleFor({ remarks: 'Tea', category: '', merchant: 'kkbakery@okaxis' }, rules)).toMatchObject({ category: 'Food', merchant: 'kkbakery@okaxis' });
    expect(withRuleFor({ remarks: 'kkbakery@okaxis', category: '', merchant: '' }, rules)).toMatchObject({ category: 'Food', remarks: 'Bakery (kkbakery@okaxis)', merchant: 'kkbakery@okaxis' });
    expect(withRuleFor({ remarks: 'Tea from kkbakery@okaxis', category: '', merchant: '' }, rules)).toMatchObject({ category: 'Food', merchant: '' });
    expect(withRuleFor({ remarks: 'Tea', category: '', merchant: '' }, rules)).toMatchObject({ rule: null, merchant: '' });
  });
  it('an earlier entry to the same merchant suggests the category', () => {
    const before = tx({ merchant: 'Some Clinic', remarks: 'Checkup', category: 'Medicine', ts: '2026-05-01T10:00:00' });
    const now = tx({ merchant: 'Some Clinic', remarks: 'Visit', category: '', ts: '2026-06-01T10:00:00' });
    expect(payeeHint(now, [before, now])).toMatchObject({ category: { value: 'Medicine' } });
  });
});

describe('who pays back', () => {
  it('whole words, the most specific name winning', () => {
    const s = sendersFrom({ return_senders: [{ words: 'anu', person: 'Anu' }, { words: 'anu k@okaxis', person: 'Anu K' }, { words: '', person: 'x' }, 7] });
    expect(s).toHaveLength(2);
    expect(senderFor('anu', s)?.person).toBe('Anu');
    expect(senderFor('ANU K@okaxis', s)?.person).toBe('Anu K');
    expect(senderFor('anumol@ybl', s)).toBeNull();
    expect(withSender(s, { words: 'ANU', person: 'Other' })).toHaveLength(2);
    expect(senderErrors([{ words: ' ', person: 'x' }])).toMatch(/needs the name/);
  });
});
