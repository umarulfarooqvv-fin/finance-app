import { describe, expect, it } from 'vitest';
import { cancellingPairs, checkStatement, readPeriod } from '@/lib/statement-check';
import { parseStatement } from '@/lib/statement-parse';
import { makeSnapshot, tx } from './helpers';
import { DEFAULT_CARDS } from '@/lib/defaults';

/* Coral cuts its bills on the 25th (26 Jun – 25 Jul). The bank prints its
   period a day later, as Scapia does, so the check has to find the bill. */
const coral = { ...DEFAULT_CARDS.find((c) => c.name === 'Coral')!, openingBalance: 0 };
const on = (over: Parameters<typeof tx>[0]) => tx({ method: 'Coral', category: 'Food', ...over });

const header = (charges: string, payments: string, due: string) => `Billing Cycle
27 Jun 2026 - 26 Jul 2026
Total Due
₹${due}
Statement Date
27 Jul 2026
Due Date
14 Aug 2026
Account summary
Previous balance ₹0.00
Payments and refunds -₹${payments}
Transactions +₹${charges}
New balance ₹${due}
Your Transactions`;

const STATEMENT = `${header('2,529.40', '5.40', '2,524.00')}
02-07-2026 · 10:00 Cafe ₹500.00
05-07-2026 · 10:00 Zudio ₹1,697.00 85
06-07-2026 · 14:00 Fuel Surcharge - City Fuels ₹5.40
07-07-2026 · 12:00 Fuel surcharge waiver Refund +₹5.40
08-07-2026 · 18:00 Hotel Samco ₹250.00
09-07-2026 · 11:00 Corner Shop ₹77.00`;

const snap = makeSnapshot({
  cards: [coral],
  loadedAt: '2026-08-10T12:00:00',
  transactions: [
    on({ amount: 500, ts: '2026-07-02T10:00:00', remarks: 'Tea' }),
    on({ amount: 1298, ts: '2026-07-05T10:00:00', remarks: 'Shirt' }),       // the Zudio bill,
    on({ amount: 399, ts: '2026-07-05T10:00:00', remarks: 'Kid dress' }),    // split in two
    on({ amount: 120, ts: '2026-07-10T10:00:00', remarks: 'Never charged' }),
    tx({ method: 'Fi', category: 'Food', amount: 250, ts: '2026-07-08T18:00:00', remarks: 'Lunch' }), // wrong account
  ],
});

describe('readPeriod', () => {
  it('reads the printed period, statement date and due date', () => {
    expect(readPeriod(STATEMENT)).toEqual({
      from: '2026-06-27', to: '2026-07-26', statementDate: '2026-07-27', dueDate: '2026-08-14',
    });
  });
});

describe('cancellingPairs', () => {
  it('nets a charge against the refund that undoes it, and nothing unrelated', () => {
    const { lines } = parseStatement(STATEMENT, { dateOrder: 'dmy' });
    const { pairs, rest } = cancellingPairs(lines);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]!.charge.amount).toBe(5.4);
    expect(rest).toHaveLength(lines.length - 2);
  });
});

describe('checkStatement', () => {
  const c = checkStatement(snap, 'Coral', STATEMENT, 'Jul.pdf')!;

  it('finds the app bill even though the bank prints its period a day later', () => {
    expect(c.cycle?.statementEnd).toBe('2026-07-25');
  });

  it('matches a bill entered as two entries', () => {
    expect(c.counts.grouped).toBe(1);
  });

  it('nets out a surcharge the bank refunded, instead of calling it missing', () => {
    expect(c.cancelled.map((p) => p.charge.amount)).toEqual([5.4]);
    expect(c.bankOnly.map((l) => l.amount)).not.toContain(5.4);
  });

  it('lists what is missing on each side, and a charge filed on another account', () => {
    expect(c.bankOnly.map((l) => l.amount).sort()).toEqual([250, 77]);
    expect(c.appOnly.map((e) => e.amount)).toEqual([120]);
    expect(c.elsewhere).toMatchObject([{ method: 'Fi', description: 'Lunch' }]);
  });

  it('compares the bills and says they differ', () => {
    expect(c.summary?.totalDue).toBe(2524);
    expect(c.app?.closing).toBe(2317);
    expect(c.difference).toBe(-207);
    expect(c.verdict).toBe('differs');
    expect(c.rounding).toEqual({ charges: 0, payments: 0 });
  });

  it('calls a statement that agrees a match', () => {
    const clean = makeSnapshot({
      cards: [coral],
      loadedAt: '2026-08-10T12:00:00',
      transactions: [on({ amount: 500, ts: '2026-07-02T10:00:00' })],
    });
    const text = `${header('505.40', '5.40', '500.00')}
02-07-2026 · 10:00 Cafe ₹500.00
06-07-2026 · 14:00 Fuel Surcharge - City Fuels ₹5.40
07-07-2026 · 12:00 Fuel surcharge waiver Refund +₹5.40`;
    expect(checkStatement(clean, 'Coral', text)!.verdict).toBe('match');
  });

  it('spots the bank’s own rounding: lines that do not add up to its printed total', () => {
    const clean = makeSnapshot({ cards: [coral], loadedAt: '2026-08-10T12:00:00', transactions: [on({ amount: 500, ts: '2026-07-02T10:00:00' })] });
    const text = `${header('500.01', '0.00', '500.01')}
02-07-2026 · 10:00 Cafe ₹500.00`;
    const r = checkStatement(clean, 'Coral', text)!;
    expect(r.rounding.charges).toBe(0.01);
    expect(r.verdict).toBe('close');
  });

  it('answers null for a card that does not exist', () => {
    expect(checkStatement(snap, 'Nope', STATEMENT)).toBeNull();
  });
});
