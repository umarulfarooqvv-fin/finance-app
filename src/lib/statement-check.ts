import { creditLedger } from '@/lib/credit';
import { cycleOf, cycleOverridesFrom, recentCycles, type Cycle } from '@/lib/cycles';
import { misfiledCandidates } from '@/lib/misfiled';
import { cardStatement } from '@/lib/statement';
import {
  findDate, parseStatement, parseStatementSummary, type StatementLine, type StatementSummary,
} from '@/lib/statement-parse';
import { findOnOtherMethods, reconcileStatement, type AppEntry } from '@/lib/statement-match';
import { foldForSearch } from '@/lib/search-text';
import { dayOf, daysBetween, endOfDay, startOfDay, type Day } from '@/lib/time';
import type { Card, Snapshot } from '@/lib/types';

/* ===========================================================================
   Checking a whole statement — or a year of them — against the app.

   The statement checker page answers "which lines match" for one statement
   pasted by hand. This answers the question asked of a pile of statement
   PDFs: does each bill AGREE with the app, and if not, exactly why. It is the
   same engine — parseStatement, reconcileStatement, findOnOtherMethods, and
   the card's own bill arithmetic — run once per statement, plus the things a
   person otherwise works out by hand:

     - WHICH BILL a statement is. A bank's printed period need not match the
       app's ("16 Sep – 15 Oct" for a card that cuts on the 14th), so the
       statement is matched to the app cycle whose period ENDS nearest.
     - CHARGES THAT CANCEL. A fuel surcharge refunded as a waiver, an order
       charged and refunded the next day: on the statement, net zero, and
       nothing to record. Only pairs the app has NOT recorded are netted — a
       pair the app has is matched like any other line.
     - THE BANK'S OWN ROUNDING. A statement whose lines do not add up to its
       own printed totals carries paise no entry can explain.

   Pure: a snapshot and the statement text in, a verdict out. Nothing is
   written; saving the bank's figures is a separate, guarded action.
   =========================================================================== */

export type BankPeriod = {
  from: Day | null;
  to: Day | null;
  statementDate: Day | null;
  dueDate: Day | null;
};

export type CheckVerdict =
  /** The app's bill equals the bank's, and every line is accounted for. */
  | 'match'
  /** Within a rupee — paise of drift, usually the bank's own rounding. */
  | 'close'
  /** A real difference, explained below it. */
  | 'differs'
  /** No summary box was found, so there is no bank total to compare with. */
  | 'no-total'
  /** No app bill could be identified for this statement. */
  | 'no-cycle';

export type StatementCheck = {
  name: string;
  period: BankPeriod;
  summary: StatementSummary | null;
  cycle: Pick<Cycle, 'statementEnd' | 'cycleStart' | 'periodEnd'> | null;
  app: { opening: number; charges: number; payments: number; closing: number } | null;
  /** App bill minus the bank's total due. Positive: the app says more is owed. */
  difference: number | null;
  /** App opening minus the bank's previous balance: a difference inherited from before. */
  openingDifference: number | null;
  /** The bank's printed totals minus the sum of its own lines. */
  rounding: { charges: number; payments: number };
  counts: { lines: number; skipped: number; matched: number; grouped: number };
  /** On the statement, not in the app (cancelling pairs taken out). */
  bankOnly: StatementLine[];
  /** In the app, not on the statement. */
  appOnly: AppEntry[];
  /** A bank-only line found filed under another payment method. */
  elsewhere: { line: StatementLine; entryId: string; method: string; description: string }[];
  /** Charges the statement itself refunded, which the app never recorded. */
  cancelled: { charge: StatementLine; refund: StatementLine }[];
  verdict: CheckVerdict;
};

const paise = (n: number) => Math.round(n * 100);
const r2 = (n: number) => Math.round(n * 100) / 100;

/* --- The statement's own dates ----------------------------------------------- */

const DATE_WORDS = String.raw`\d{1,2}[\s-]?[A-Za-z]{3,9}[\s-]?\d{2,4}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}-\d{2}-\d{2}`;

function dateAfter(text: string, label: RegExp): Day | null {
  const m = text.match(new RegExp(`${label.source}[\\s:\\-]*\\n?\\s*(${DATE_WORDS})`, 'i'));
  return m ? findDate(m[1]!, { dateOrder: 'dmy' })?.day ?? null : null;
}

/** The period, statement date and due date, wherever the statement prints them. */
export function readPeriod(text: string): BankPeriod {
  const range = text.match(
    new RegExp(`(?:billing\\s*cycle|statement\\s*period|billing\\s*period|period)[\\s:]*\\n?\\s*(${DATE_WORDS})\\s*(?:-|–|to)\\s*(${DATE_WORDS})`, 'i'),
  );
  const read = (s?: string) => (s ? findDate(s, { dateOrder: 'dmy' })?.day ?? null : null);
  return {
    from: read(range?.[1]),
    to: read(range?.[2]),
    statementDate: dateAfter(text, /statement\s*date/),
    dueDate: dateAfter(text, /(?:payment\s*)?due\s*date/),
  };
}

/* --- Which app bill a statement is ------------------------------------------- */

const NEAR_DAYS = 4;

export function pickCycle(
  card: Card,
  today: Day,
  overrides: ReturnType<typeof cycleOverridesFrom>,
  period: BankPeriod,
  lines: StatementLine[],
): Cycle | null {
  const cycles = recentCycles(card, today, 36, overrides);
  const nearest = (target: Day, of: (c: Cycle) => Day) => {
    let best: Cycle | null = null;
    let gap = Infinity;
    for (const c of cycles) {
      const g = Math.abs(daysBetween(of(c), target));
      if (g < gap) { gap = g; best = c; }
    }
    return gap <= NEAR_DAYS ? best : null;
  };
  // The printed period's end is the best guide; then the statement's date.
  const byPeriod = period.to ? nearest(period.to, (c) => c.periodEnd) : null;
  if (byPeriod) return byPeriod;
  const byDate = period.statementDate ? nearest(period.statementDate, (c) => c.statementEnd) : null;
  if (byDate) return byDate;
  // Otherwise the bill most of the statement's charges fall into.
  const votes = new Map<string, { c: Cycle; n: number }>();
  for (const l of lines.filter((x) => x.direction === 'debit')) {
    const c = cycleOf(card, `${l.day}T12:00:00`, overrides);
    const v = votes.get(c.statementEnd) ?? { c, n: 0 };
    v.n += 1;
    votes.set(c.statementEnd, v);
  }
  const top = [...votes.values()].sort((a, b) => b.n - a.n)[0];
  return top ? cycles.find((c) => c.statementEnd === top.c.statementEnd) ?? top.c : null;
}

/* --- Charges the statement itself cancelled ---------------------------------- */

const REFUNDISH = /refund|waiver|reversal|reversed|cashback|cancel/i;
const STOP = new Set(['the', 'and', 'for', 'refund', 'waiver', 'payment', 'india', 'pvt', 'ltd']);
const nameWords = (s: string) =>
  new Set(foldForSearch(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w)));

/**
 * Pair a charge with a later credit of the same amount that undoes it — a
 * waiver, a refund — when NEITHER is in the app. Within ten days, and only
 * when the credit says it is a refund or shares a word with the charge, so
 * two unrelated lines that happen to be equal are not netted away.
 */
export function cancellingPairs(lines: StatementLine[]): {
  pairs: { charge: StatementLine; refund: StatementLine }[];
  rest: StatementLine[];
} {
  const used = new Set<StatementLine>();
  const pairs: { charge: StatementLine; refund: StatementLine }[] = [];
  const charges = lines.filter((l) => l.direction === 'debit').sort((a, b) => (a.day < b.day ? -1 : 1));
  for (const c of charges) {
    const words = nameWords(c.description);
    const refund = lines.find(
      (l) =>
        !used.has(l) &&
        l.direction === 'credit' &&
        paise(l.amount) === paise(c.amount) &&
        Math.abs(daysBetween(c.day, l.day)) <= 10 &&
        (REFUNDISH.test(l.description) || [...nameWords(l.description)].some((w) => words.has(w))),
    );
    if (refund) {
      used.add(c);
      used.add(refund);
      pairs.push({ charge: c, refund });
    }
  }
  return { pairs, rest: lines.filter((l) => !used.has(l)) };
}

/* --- The check ---------------------------------------------------------------- */

export function checkStatement(
  snap: Snapshot,
  cardName: string,
  text: string,
  name = 'Statement',
): StatementCheck | null {
  const card = snap.cards.find((c) => c.name === cardName);
  if (!card) return null;

  const today = dayOf(snap.loadedAt);
  const overrides = cycleOverridesFrom(snap.config);
  const period = readPeriod(text);
  const year = Number((period.to ?? period.statementDate ?? today).slice(0, 4));
  const parsed = parseStatement(text, { dateOrder: 'dmy', assumeYear: year });
  const summary = parseStatementSummary(text);

  const sum = (dir: 'debit' | 'credit') =>
    r2(parsed.lines.filter((l) => l.direction === dir).reduce((a, l) => a + l.amount, 0));
  const rounding = summary
    ? { charges: r2(summary.charges - sum('debit')), payments: r2(summary.payments - sum('credit')) }
    : { charges: 0, payments: 0 };

  const cycle = pickCycle(card, today, overrides, period, parsed.lines);
  const empty: StatementCheck = {
    name, period, summary, cycle: null, app: null, difference: null, openingDifference: null,
    rounding,
    counts: { lines: parsed.lines.length, skipped: parsed.skipped.length, matched: 0, grouped: 0 },
    bankOnly: [], appOnly: [], elsewhere: [], cancelled: [], verdict: 'no-cycle',
  };
  if (!cycle) return empty;

  // The same window, and the same entries, the statement checker page uses.
  const lo = startOfDay(cycle.cycleStart);
  const hi = endOfDay(cycle.periodEnd);
  const entries: AppEntry[] = snap.transactions
    .filter((t) => !t.deleted && t.ts && t.amount != null && t.cardAffected === card.name && t.ts >= lo && t.ts <= hi)
    .map((t) => ({
      id: t.id,
      ts: t.ts!,
      day: dayOf(t.ts!),
      amount: t.amount ?? 0,
      description: t.remarks || t.category,
      direction: t.cardDirection === 'debt-' ? ('credit' as const) : ('debit' as const),
      verified: t.verified,
    }));

  const run = reconcileStatement(parsed.lines, entries);
  const { pairs, rest } = cancellingPairs(run.statementOnly);

  // A line still unexplained may have been filed under another payment method.
  const candidates = misfiledCandidates(snap, card, cycle, overrides).elsewhere;
  const byId = new Map(candidates.map((c) => [c.id, c]));
  const elsewhere = findOnOtherMethods(rest, candidates).map((r) => ({
    line: r.line,
    entryId: r.entryId,
    method: byId.get(r.entryId)?.method ?? '',
    description: byId.get(r.entryId)?.description ?? '',
  }));

  const m = cardStatement(snap, card, cycle.statementEnd, creditLedger(snap).outstandingByTx, overrides).cycleMath;
  const app = { opening: m.openingBalance, charges: m.cycleSpends, payments: m.cycleRepayments, closing: m.closingBalance };
  const difference = summary ? r2(app.closing - summary.totalDue) : null;

  const unexplained = rest.length + run.appOnly.length;
  const verdict: CheckVerdict = difference === null
    ? 'no-total'
    : Math.abs(difference) < 0.005 && unexplained === 0
      ? 'match'
      : Math.abs(difference) <= 1 && unexplained === 0
        ? 'close'
        : 'differs';

  return {
    name,
    period,
    summary,
    cycle: { statementEnd: cycle.statementEnd, cycleStart: cycle.cycleStart, periodEnd: cycle.periodEnd },
    app,
    difference,
    openingDifference: summary ? r2(app.opening - summary.previousBalance) : null,
    rounding,
    counts: {
      lines: parsed.lines.length,
      skipped: parsed.skipped.length,
      matched: run.matches.length,
      grouped: run.matches.filter((x) => x.kind === 'grouped').length,
    },
    bankOnly: rest,
    appOnly: run.appOnly,
    elsewhere,
    cancelled: pairs,
    verdict,
  };
}
