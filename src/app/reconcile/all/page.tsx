import Link from 'next/link';
import { getSnapshot } from '@/lib/snapshot';
import { nowIST } from '@/lib/time';
import { Page, PageHeader } from '@/components/layout/page-header';
import { cx } from '@/components/ui/primitives';
import { CheckAllClient } from './check-all-client';

export const dynamic = 'force-dynamic';

/* ===========================================================================
   Check all statements — a pile of a card's statement PDFs, each checked
   against the app at once (lib/statement-check, /api/reconcile/check).

   The single-statement checker is for working one bill line by line. This is
   for the question "does the app agree with the bank, month after month — and
   where it does not, what exactly is wrong", with the fix beside each answer.
   =========================================================================== */

export default async function CheckAllPage({
  searchParams,
}: {
  searchParams: Promise<{ card?: string }>;
}) {
  const sp = await searchParams;
  const snap = await getSnapshot();
  const cards = snap.cards.filter((c) => c.active).map((c) => c.name);
  const card = cards.find((c) => c === sp.card) ?? cards[0] ?? '';

  return (
    <Page>
      <PageHeader title="Check all statements" subtitle="Drop in a card's statement PDFs — every bill is checked against the app" />
      <div className="mb-4 flex flex-wrap items-center gap-1.5">
        {cards.map((c) => (
          <Link
            key={c}
            href={`/reconcile/all?card=${encodeURIComponent(c)}`}
            className={cx(
              'rounded-full border px-3 py-1 text-xs font-medium transition-colors',
              c === card
                ? 'border-[var(--color-accent)] bg-[var(--color-accent-soft)] text-[var(--color-accent)]'
                : 'border-[var(--color-line)] text-[var(--color-ink-2)] hover:border-[var(--color-line-strong)]',
            )}
          >
            {c}
          </Link>
        ))}
      </div>
      {card ? <CheckAllClient key={card} card={card} defaultTs={nowIST()} /> : null}
    </Page>
  );
}
