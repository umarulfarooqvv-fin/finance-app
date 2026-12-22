import Link from 'next/link';
import { currentSnapshot } from '@/lib/views';
import { photosByTransaction } from '@/lib/captures';
import { loadPlaces } from '@/lib/places';
import type { DraftEntry } from '@/lib/draft-entries';
import { autoAddedForPage, autoAddOn, loadDrafts, photoEntries, photoLinks } from '@/lib/draft-auto';
import { PhotoEntries } from '@/components/photo-entries';
import { MoneyInNotice } from '@/components/money-in';
import { moneyInAccounts, peopleOf } from '@/lib/money-in-view';
import { after } from 'next/server';
import { smsForPage, sweepSms } from '@/lib/sms-inbox';
import { DraftEntries } from './draft-entries';
import { photoNoticesForPage } from '@/lib/photo-check';
import { merchantsUsed } from '@/lib/merchant';
import { tagNames } from '@/lib/tag-summary';
import { getSnapshot } from '@/lib/snapshot';
import { PhotoCorrections } from '@/components/photo-corrections';
import { isSpend, upcomingRows } from '@/lib/analytics';
import { endOfDay, formatDay, monthKey, nowIST } from '@/lib/time';
import { round2 } from '@/lib/money';
import { Page, PageHeader } from '@/components/layout/page-header';
import { Panel } from '@/components/ui/primitives';
import { applyFilters, isNarrowed, queryString, readFilters, type RawParams } from './filters';
import { FilterBar } from './filter-bar';
import { TransactionsClient, type DayGroup, type Row } from './transactions-client';

export const dynamic = 'force-dynamic';
/* For the server actions on this page: adding a backlog of photo drafts
   (autoAddDraftsAction) took about three seconds a row against the remote
   database, and its batches must not be cut off half-way. */
export const maxDuration = 60;

/* Whole days per page, never a split one. A day header states that day's
   total, and a total computed from half a day is simply a wrong number on
   screen — so the page boundary moves to the day boundary instead. */
const TARGET_ROWS = 100;

/* ===========================================================================
   Guard, fetch, filter, group, strip, render.

   "Strip" matters even in a single-user app: whatever this passes down ships
   in the RSC payload and is readable in the browser. So the client gets the
   fields the table needs and nothing else - no internal ids beyond the row
   key, no source, no tag blobs.
   =========================================================================== */

export default async function TransactionsPage({
  searchParams,
}: {
  searchParams: Promise<RawParams>;
}) {
  const sp = await searchParams;
  /* All three at once. A correction made moments ago makes the notices drop
     the cached snapshot, and currentSnapshot then loads again — so the rows
     still include it. Usually nothing is dropped and the warm one is reused. */
  const [{ corrections, questions }, autoAdded, , photos, sms] = await Promise.all([
    photoNoticesForPage(),
    // Entries made from photos without being asked — never quiet.
    autoAddedForPage(),
    getSnapshot(),
    photosByTransaction(),
    smsForPage(),
  ]);
  // Bank SMS whose wait is over become entries (or are matched/held) after this page is sent.
  after(() => sweepSms({ actor: 'sms-auto', via: 'session' }).catch(() => {}));
  const { snap, today } = await currentSnapshot();
  // Apart from the snapshot, which never carries places — see lib/places.
  const places = await loadPlaces(snap.version);
  const now = endOfDay(today);

  const f = readFilters(sp);

  /* Rows the AI read off inbox photos. Most are made into entries by
     themselves; what is listed at the top of the first page is what was held
     back for a person — only when nothing is filtered, since a filter
     describes the ledger and a draft is not in it yet. */
  let drafts: DraftEntry[] = [];
  let stale = 0;
  if (f.page === 1 && !f.deleted && !isNarrowed(f)) {
    const loaded = await loadDrafts(snap, today);
    drafts = loaded.drafts;
    stale = loaded.stale.length;
  }
  const fromPhotos = photoEntries(snap, autoAdded, await photoLinks(snap, autoAdded, { used: photos, places }));
  const matched = applyFilters(snap.transactions, f, now).sort((a, b) => (a.ts! < b.ts! ? 1 : -1));

  // Group first, then page over whole days.
  const groups: { day: string; rows: typeof matched }[] = [];
  for (const t of matched) {
    const d = t.ts!.slice(0, 10);
    const last = groups.at(-1);
    if (last && last.day === d) last.rows.push(t);
    else groups.push({ day: d, rows: [t] });
  }

  const pageBuckets: (typeof groups)[] = [];
  let bucket: typeof groups = [];
  let count = 0;
  for (const g of groups) {
    bucket.push(g);
    count += g.rows.length;
    if (count >= TARGET_ROWS) { pageBuckets.push(bucket); bucket = []; count = 0; }
  }
  if (bucket.length) pageBuckets.push(bucket);

  const pages = Math.max(1, pageBuckets.length);
  const page = Math.min(f.page, pages);
  const visible = pageBuckets[page - 1] ?? [];

  const dayGroups: DayGroup[] = visible.map((g) => ({
    day: g.day,
    /* The day's SPEND, by the same definition the rest of the app uses: bill
       payments, money lent and transfers are excluded. A day whose only row is
       a bill payment therefore reads 0 spent, which is the honest answer - the
       charge was counted when it was made. */
    spent: round2(g.rows.filter(isSpend).reduce((a, t) => a + (t.amount ?? 0), 0)),
    rows: g.rows.map(
      (t): Row => ({
        id: t.id,
        ts: t.ts!,
        amount: t.amount ?? 0,
        method: t.method,
        category: t.category,
        remarks: t.remarks,
        merchant: t.merchant ?? '',
        tags: t.userTags,
        source: t.source,
        kind: t.kind,
        verified: t.verified,
        deleted: t.deleted,
        isFuture: t.ts! > now,
        photoId: photos.get(t.id) ?? null,
        place: places[t.id] ?? null,
      }),
    ),
  }));

  const hiddenUpcoming = f.upcoming ? 0 : upcomingRows(snap, today).length;
  const qs = (over: Record<string, string | undefined>) => queryString(sp, over);

  // Offered months come from the data, so a month that holds nothing is never
  // offered as a choice.
  const months = [...new Set(snap.transactions.filter((t) => t.ts).map((t) => monthKey(t.ts!)))]
    .sort()
    .reverse();

  const tagList = tagNames(snap);
  const merchants = snap.merchants ? merchantsUsed(snap.transactions).map((m) => m.name) : null;

  const totalShown = round2(matched.reduce((a, t) => a + (t.amount ?? 0), 0));
  const spendShown = round2(matched.filter(isSpend).reduce((a, t) => a + (t.amount ?? 0), 0));

  return (
    <Page>
      <PageHeader
        title="Transactions"
        subtitle={`${matched.length.toLocaleString('en-IN')} ${matched.length === 1 ? 'entry' : 'entries'}${f.deleted ? ' · deleted' : ''}`}
      />

      <PhotoCorrections corrections={corrections} questions={questions} />

      <PhotoEntries {...fromPhotos} sms={sms} />

      <MoneyInNotice {...sms.moneyIn} accounts={moneyInAccounts(sms.moneyIn.held, snap)} people={peopleOf(sms.moneyIn.held, snap)} />

      <DraftEntries drafts={drafts} defaultTs={nowIST()} auto={autoAddOn()} stale={stale} />

      {/* Search, filters and New entry live INSIDE this panel now, in a bar
          frozen to the top of it — they were a separate panel above, which
          scrolled away on a list thousands of rows long. */}
      <Panel padded={false}>
        {/* No top padding here: the frozen bar supplies its own, so the spacing
            above the search field survives the panel scrolling away. */}
        <div className="px-4 pb-4 sm:px-5 sm:pb-5">
          <TransactionsClient
            groups={dayGroups}
            tagList={tagList}
            merchants={merchants}
            matchedIds={matched.filter((t) => !t.deleted).slice(0, 1000).map((t) => t.id)}
            defaultTs={nowIST()}
            nowIso={now}
            toolbar={
              <>
                <FilterBar
                  months={months}
                  tags={tagList}
                  merchants={merchants}
                  initial={{
                    q: sp['q'] as string | undefined,
                    month: f.month,
                    day: f.day,
                    category: f.category,
                    method: f.method,
                    tag: f.tag,
                    merchant: f.merchant,
                    from: f.from,
                    to: f.to,
                    min: sp['min'] as string | undefined,
                    max: sp['max'] as string | undefined,
                    upcoming: f.upcoming,
                    deleted: f.deleted,
                  }}
                  narrowed={isNarrowed(f)}
                  matched={matched.length}
                  total={totalShown}
                  spend={spendShown}
                />

                <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--color-ink-3)]">
                  {hiddenUpcoming > 0 || f.upcoming ? (
                    <span className="flex items-center gap-2">
                      {f.upcoming
                        ? 'Including rows dated in the future.'
                        : `${hiddenUpcoming} pre-logged future ${hiddenUpcoming === 1 ? 'row is' : 'rows are'} hidden.`}
                      <Link
                        href={qs({ upcoming: f.upcoming ? undefined : '1', page: undefined })}
                        className="font-medium text-[var(--color-accent)]"
                      >
                        {f.upcoming ? 'Hide' : 'Show'}
                      </Link>
                    </span>
                  ) : null}
                  <Link
                    href={qs({ deleted: f.deleted ? undefined : '1', page: undefined })}
                    className="font-medium text-[var(--color-accent)]"
                  >
                    {f.deleted ? 'Back to active entries' : 'View deleted'}
                  </Link>
                </div>
              </>
            }
          />
        </div>
      </Panel>

      {pages > 1 ? (
        <div className="mt-4 flex items-center justify-between gap-3 text-xs">
          {page > 1 ? (
            <Link href={qs({ page: String(page - 1) })} className="font-medium text-[var(--color-accent)]">
              ← Newer
            </Link>
          ) : (
            <span />
          )}
          <span className="text-[var(--color-ink-3)]">
            Page {page} of {pages}
          </span>
          {page < pages ? (
            <Link href={qs({ page: String(page + 1) })} className="font-medium text-[var(--color-accent)]">
              Older →
            </Link>
          ) : (
            <span />
          )}
        </div>
      ) : null}

      <p className="mt-4 text-center text-[11px] text-[var(--color-ink-3)]">As of {formatDay(today)}</p>
    </Page>
  );
}
