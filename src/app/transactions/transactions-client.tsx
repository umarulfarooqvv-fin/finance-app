'use client';

import { useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { Camera, CheckSquare, MapPin, Pencil, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import { captureSrc, SafeImage } from '@/components/capture-image';
import { formatDayShort } from '@/lib/time';
import { money } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { useToast } from '@/components/ui/toast';
import { Badge, cx, Empty, Money } from '@/components/ui/primitives';
import { TransactionDialog, type EditableTransaction } from './transaction-dialog';
import { mapsUrl } from '@/lib/place';
import { PlaceText } from '@/components/place-name';
import { deleteTransactionAction, restoreTransactionAction, setMerchantAction } from './actions';
import { inputClass } from '@/components/ui/field';
import { tagEntriesAction } from '@/app/tags/actions';
import { TagChips, TagInput } from '@/components/entry/tag-input';
import { SelectBox, SelectionControls, useSelection } from '@/components/ui/selection';

/* ===========================================================================
   The client island for the transaction list.

   The server component fetches, filters and strips; this owns interaction —
   the add/edit dialog, the delete confirmation, and the outcome messaging.
   =========================================================================== */

export type Row = EditableTransaction & {
  kind: string;
  verified: boolean;
  isFuture: boolean;
  deleted: boolean;
  /** The capture id, when a photo is attached — for the viewer, not editing. */
  photoId: string | null;
};

/** One calendar day's rows, with what that day actually cost. */
export type DayGroup = {
  day: string;
  /** Spend only - bill payments, lending and transfers are excluded. */
  spent: number;
  rows: Row[];
};

export function TransactionsClient({
  groups, defaultTs, nowIso, toolbar, tagList, merchants, matchedIds,
}: {
  /** Merchants in use, most used first; null when the database has no merchant column yet. */
  merchants: string[] | null;
  /** Tags in use, most used first — offered when tagging a selection. */
  tagList: string[];
  /** Every entry the current filters match, across all pages — so a whole
      trip can be selected at once, not just the page on screen. */
  matchedIds: string[];
  /** Search, filters and the row-visibility links, rendered inside the frozen
      bar rather than in a panel of their own. They belong with New entry: one
      strip of controls that stays put over a list thousands of rows long. */
  toolbar?: ReactNode;
  groups: DayGroup[];
  defaultTs: string;
  nowIso: string;
}) {
  const router = useRouter();
  const { notify } = useToast();
  const [pending, startTransition] = useTransition();

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<EditableTransaction | null>(null);
  const [confirming, setConfirming] = useState<Row | null>(null);
  const [zoomedPhoto, setZoomedPhoto] = useState<string | null>(null);

  /* Selecting, to tag many entries at once: filter to a trip's days, tick
     what belonged to it, tag them in one go. */
  const [selecting, setSelecting] = useState(false);
  const [toAdd, setToAdd] = useState<string[]>([]);
  const [merchantFor, setMerchantFor] = useState('');
  // The rows in the order shown, which is what a Shift-click range runs along.
  const order = useMemo(() => groups.flatMap((g) => g.rows.filter((r) => !r.deleted).map((r) => r.id)), [groups]);
  // Scoped to what the filters match: change the filter and anything ticked
  // that it no longer shows is unticked, so no action reaches hidden rows.
  const sel = useSelection(order, { keys: selecting, scope: matchedIds });
  const selected = sel.selected;
  const toggle = sel.set;
  const stopSelecting = () => { setSelecting(false); sel.deselectAll(); setToAdd([]); setMerchantFor(''); };

  // The tags already on what is ticked — the ones that can be taken off.
  const selectedTags = (() => {
    const seen = new Map<string, string>();
    for (const g of groups) for (const r of g.rows) {
      if (selected.has(r.id)) for (const t of r.tags) seen.set(t.toLowerCase(), t);
    }
    return [...seen.values()];
  })();

  function applyTags(tags: string[], remove: boolean) {
    const ids = [...selected];
    if (ids.length === 0 || tags.length === 0) return;
    startTransition(async () => {
      let changed = 0;
      for (const tag of tags) {
        const r = await tagEntriesAction({ ids, tag, remove });
        if (!r.ok) { notify('error', r.error); return; }
        changed += r.data.changed;
        if (r.data.tooLong) notify('error', `${r.data.tooLong} entries were left as they were: their remarks would pass 500 characters.`);
      }
      const what = tags.map((t) => `“${t}”`).join(', ');
      notify('success', remove
        ? `Took ${what} off ${changed} ${changed === 1 ? 'entry' : 'entries'}.`
        : `Tagged ${changed} ${changed === 1 ? 'entry' : 'entries'} ${what}.`);
      setToAdd([]);
      router.refresh();
    });
  }

  function applyMerchant() {
    const ids = [...selected];
    const name = merchantFor.trim();
    if (ids.length === 0 || !name) return;
    startTransition(async () => {
      const r = await setMerchantAction({ ids, merchant: name });
      if (!r.ok) { notify('error', r.error); return; }
      notify('success', `“${name}” set on ${r.data.changed} ${r.data.changed === 1 ? 'entry' : 'entries'}.`);
      setMerchantFor('');
      router.refresh();
    });
  }

  const openAdd = () => { setEditing(null); setFormOpen(true); };
  const openEdit = (r: Row) => { setEditing(r); setFormOpen(true); };

  function remove(row: Row) {
    startTransition(async () => {
      const result = await deleteTransactionAction({ id: row.id });
      if (!result.ok) { notify('error', result.error); return; }
      setConfirming(null);
      // Deleting money is worth an undo path, so the toast says what happened
      // and the row remains restorable — nothing is destroyed.
      notify('success', 'Entry deleted. It is kept in history and can be restored.');
      router.refresh();
    });
  }

  function restore(row: Row) {
    startTransition(async () => {
      const result = await restoreTransactionAction({ id: row.id });
      if (!result.ok) { notify('error', result.error); return; }
      notify('success', 'Entry restored.');
      router.refresh();
    });
  }

  /* The day headers stick UNDER the bar, not beneath the viewport's top, so
     they need its height — which changes with the viewport: the controls wrap
     onto more rows on a phone, and the "future rows are hidden" line comes and
     goes. Measured rather than guessed, because a hardcoded offset is wrong at
     every width except the one it was written for. */
  const rootRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const bar = barRef.current;
    const root = rootRef.current;
    if (!bar || !root) return;
    const sync = () => root.style.setProperty('--tx-bar-h', `${bar.offsetHeight}px`);
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(bar);
    return () => ro.disconnect();
  }, []);

  return (
    <div ref={rootRef}>
      {/* Frozen. Scrolling a list this long used to mean scrolling all the way
          back up to change a filter or add an entry. */}
      <div
        ref={barRef}
        /* The bar owns its own vertical padding rather than sitting inside the
           panel's. Once stuck, the panel's top padding has scrolled away with
           the panel, and a search field flush against the top of the screen is
           the result. Owning it means the same breathing room in both states.

           Rounded at the top to match the panel it is flush with, which also
           reads correctly once it detaches and floats. */
        className="sticky top-[var(--app-top)] z-30 -mx-4 mb-3 rounded-t-[var(--radius-card)] border-b border-[var(--color-line)] bg-[var(--color-surface)] px-4 pb-3 pt-4 sm:-mx-5 sm:px-5 sm:pt-5"
      >
        {toolbar}

        {selecting ? (
          <div className="mt-3 flex flex-col gap-2 rounded-[var(--radius-field)] border border-[var(--color-accent)] bg-[var(--color-accent-soft)] p-2.5">
            <div className="flex flex-wrap items-start gap-2">
              <SelectionControls
                sel={sel}
                total={order.length}
                noun="entry"
                nouns="entries"
                shortcuts
                className="min-w-0 flex-1"
                extra={matchedIds.length > order.length && selected.size < matchedIds.length ? (
                  <button
                    type="button"
                    onClick={() => toggle(matchedIds, true)}
                    className="font-medium text-[var(--color-accent)]"
                  >
                    Select all {matchedIds.length.toLocaleString('en-IN')} matching
                  </button>
                ) : null}
              />
              <button
                type="button"
                onClick={stopSelecting}
                className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-[var(--color-ink-2)]"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" /> Done
              </button>
            </div>
            <div className="flex flex-wrap items-start gap-2">
              <div className="min-w-0 flex-1 basis-56">
                <TagInput value={toAdd} onChange={setToAdd} suggestions={tagList} compact placeholder="Tag to add — pick or type one" />
              </div>
              <Button
                size="sm"
                disabled={pending || selected.size === 0 || toAdd.length === 0}
                onClick={() => applyTags(toAdd, false)}
              >
                Tag {selected.size || ''}
              </Button>
            </div>
            {merchants ? (
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={(e) => { e.preventDefault(); applyMerchant(); }}
              >
                <input
                  value={merchantFor}
                  onChange={(e) => setMerchantFor(e.target.value)}
                  list="merchants-in-use"
                  maxLength={120}
                  placeholder="Merchant for all of these"
                  aria-label="Merchant for the selected entries"
                  className={cx(inputClass(), 'h-9 min-w-0 flex-1 basis-56 py-1 text-xs')}
                />
                <datalist id="merchants-in-use">
                  {merchants.slice(0, 300).map((m) => <option key={m} value={m} />)}
                </datalist>
                <Button size="sm" type="submit" disabled={pending || selected.size === 0 || !merchantFor.trim()}>
                  Set merchant
                </Button>
              </form>
            ) : null}
            {selectedTags.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--color-ink-2)]">
                Take off:
                {selectedTags.map((t) => (
                  <button
                    key={t}
                    type="button"
                    disabled={pending}
                    onClick={() => applyTags([t], true)}
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--color-line)] bg-[var(--color-surface)] px-2 py-0.5 hover:border-[var(--color-bad,#e5484d)]"
                  >
                    {t} <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="mt-2 flex justify-end">
            <button
              type="button"
              onClick={() => setSelecting(true)}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--color-accent)]"
            >
              <CheckSquare className="h-3.5 w-3.5" aria-hidden="true" />
              {merchants ? 'Select to tag or name' : 'Select to tag'}
            </button>
          </div>
        )}

        {/* Desktop only. On a phone this row is 48px of PERMANENTLY frozen
            height for one button, and it puts that button in the hardest
            corner of the screen to reach — so there it lives above the thumb
            instead, at the foot of the page. */}
        <div className="mt-3 hidden justify-end lg:flex">
          <Button size="sm" onClick={openAdd}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            New entry
          </Button>
        </div>
      </div>

      {groups.length === 0 ? (
        <Empty title="Nothing matches" hint="Try a different search, or add an entry." />
      ) : (
        <div className="flex flex-col">
          {/* Column labels only where there are columns. On a phone each row
              carries its own labels in a second line instead. */}
          <div className="hidden items-center gap-x-3 border-b border-[var(--color-line)] px-3 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--color-ink-3)] sm:flex">
            <span className="w-11 shrink-0">Time</span>
            <span className="min-w-0 flex-1">Description</span>
            {merchants ? <span className="hidden w-36 shrink-0 lg:block">Merchant</span> : null}
            <span className="w-28 shrink-0">Category</span>
            <span className="w-20 shrink-0">Method</span>
            <span className="w-24 shrink-0 text-right">Amount</span>
            <span className="w-[68px] shrink-0" />
          </div>

          {/* One section per day.

              This is a list, not a table, because the table could not be read
              on the device this app is actually used on: at 375px the columns
              ran past the edge and the day's total - the whole point of
              grouping - sat in a strip you could only reach by scrolling
              sideways. Fixed widths from `sm` up line the fields into columns
              again, so nothing is lost on a desktop. */}
          {groups.map((g) => (
            <section key={g.day}>
              <h3 className="sticky top-[calc(var(--app-top)_+_var(--tx-bar-h,0px))] z-10 -mx-4 flex items-baseline justify-between gap-3 border-y border-[var(--color-line)] bg-[var(--color-raised)] px-4 py-1.5 sm:-mx-5 sm:px-5">
                <span className="flex items-center gap-2 text-xs font-semibold">
                  {selecting ? (
                    <input
                      type="checkbox"
                      aria-label={`Select every entry on ${formatDayShort(g.day)}`}
                      checked={g.rows.filter((r) => !r.deleted).every((r) => selected.has(r.id))}
                      onChange={(e) => toggle(g.rows.filter((r) => !r.deleted).map((r) => r.id), e.target.checked)}
                      className="h-4 w-4 accent-[var(--color-accent)]"
                    />
                  ) : null}
                  {formatDayShort(g.day)}
                  <span className="ml-2 font-normal text-[var(--color-ink-3)]">
                    {g.rows.length} {g.rows.length === 1 ? 'entry' : 'entries'}
                  </span>
                </span>
                {g.spent > 0 ? (
                  <span className="text-xs text-[var(--color-ink-3)]">
                    <span className="sensitive num font-semibold text-[var(--color-ink-2)]">
                      {money(g.spent)}
                    </span>{' '}
                    spent
                  </span>
                ) : (
                  // Nothing consumed: every row that day was a transfer.
                  <span className="text-xs text-[var(--color-ink-3)]">no spending</span>
                )}
              </h3>

              <ul>
                {g.rows.map((t) => (
                  <li
                    key={t.id}
                    /* While selecting, the whole row is a target — a Shift-click
                       anywhere on it extends the range, not just on the box. */
                    onMouseDown={selecting ? sel.noTextSelect : undefined}
                    onClick={selecting && !t.deleted ? (e) => {
                      if ((e.target as HTMLElement).closest('button,a,input,select,label')) return;
                      sel.click(t.id, e);
                    } : undefined}
                    className={cx(
                      'flex flex-wrap items-center gap-x-3 gap-y-0.5 border-b border-[var(--color-line)] px-3 py-2.5 last:border-b-0',
                      t.deleted && 'opacity-50',
                      selecting && !t.deleted && 'cursor-pointer select-none',
                      selecting && selected.has(t.id) && 'bg-[var(--color-accent-soft)]',
                    )}
                  >
                    {selecting && !t.deleted ? (
                      <SelectBox sel={sel} k={t.id} label={`Select ${t.remarks || t.category}`} />
                    ) : null}
                    <span className="num hidden w-11 shrink-0 text-xs text-[var(--color-ink-3)] sm:block">
                      {t.ts.slice(11, 16)}
                    </span>

                    {/* Wraps: tags go onto a second line rather than squeezing
                        the description to nothing or running into the next
                        column. */}
                    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                      <span className="min-w-0 max-w-full truncate">{t.remarks || t.category}</span>
                      {t.merchant && !t.remarks.includes(t.merchant) ? (
                        <span className="min-w-0 max-w-full truncate text-[11px] text-[var(--color-ink-3)] lg:hidden">{t.merchant}</span>
                      ) : null}
                      <TagChips tags={t.tags} className="min-w-0 max-w-full" />
                      {t.deleted ? <Badge tone="bad">deleted</Badge> : null}
                      {t.isFuture ? <Badge tone="neutral">upcoming</Badge> : null}
                      {t.kind === 'card_payment' ? <Badge tone="good">bill paid</Badge> : null}
                      {t.kind === 'credit_given' ? <Badge tone="accent">lent</Badge> : null}
                      {t.verified ? (
                        <span className="text-[var(--color-pos)]" title="Matched against the statement">
                          &#10003;
                        </span>
                      ) : null}
                      {t.place ? (
                        <a
                          href={mapsUrl(t.place)}
                          target="_blank"
                          rel="noopener noreferrer"
                          title="Open in Google Maps"
                          className="flex w-full min-w-0 items-center gap-1 text-[11px] text-[var(--color-ink-3)] hover:text-[var(--color-accent)]"
                        >
                          <MapPin className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span className="sensitive truncate"><PlaceText place={t.place} /></span>
                        </a>
                      ) : null}
                      {t.photoId ? (
                        <button
                          type="button"
                          onClick={() => setZoomedPhoto(t.photoId)}
                          className="shrink-0 text-[var(--color-ink-3)] transition-colors hover:text-[var(--color-accent)]"
                          aria-label="View the attached photo"
                          title="Photo attached"
                        >
                          <Camera className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      ) : null}
                    </span>

                    {merchants ? (
                      <span className="hidden w-36 shrink-0 truncate text-xs text-[var(--color-ink-2)] lg:block" title={t.merchant || undefined}>
                        {t.merchant || '\u2014'}
                      </span>
                    ) : null}
                    <span className="hidden w-28 shrink-0 truncate text-xs text-[var(--color-ink-3)] sm:block">
                      {t.category}
                    </span>
                    <span className="hidden w-20 shrink-0 truncate text-xs text-[var(--color-ink-3)] sm:block">
                      {t.method || '\u2014'}
                    </span>

                    <span className="w-24 shrink-0 text-right">
                      <Money
                        value={t.amount}
                        size="sm"
                        tone={t.kind === 'card_payment' ? 'credit' : 'neutral'}
                      />
                    </span>

                    <span className="flex w-[68px] shrink-0 justify-end gap-0.5">
                      {t.deleted ? (
                        <Button
                          variant="ghost" size="icon" disabled={pending}
                          onClick={() => restore(t)} aria-label={`Restore entry of ${money(t.amount)}`}
                        >
                          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      ) : (
                        <>
                          <Button
                            variant="ghost" size="icon" disabled={pending}
                            onClick={() => openEdit(t)} aria-label={`Edit entry of ${money(t.amount)}`}
                          >
                            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                          </Button>
                          <Button
                            variant="ghost" size="icon" disabled={pending}
                            onClick={() => setConfirming(t)} aria-label={`Delete entry of ${money(t.amount)}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </Button>
                        </>
                      )}
                    </span>

                    {/* The phone's version of the Category and Method columns. */}
                    <span className="w-full text-[11px] text-[var(--color-ink-3)] sm:hidden">
                      <span className="num">{t.ts.slice(11, 16)}</span>
                      {' · '}{t.category}
                      {t.method ? ` · ${t.method}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      {/* Full size, because the amount on a receipt is unreadable in a
          thumbnail — same viewer the capture inbox uses. */}
      {zoomedPhoto ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Photo"
          onClick={() => setZoomedPhoto(null)}
        >
          <SafeImage
            src={captureSrc(zoomedPhoto)}
            className="max-h-full max-w-full rounded-[var(--radius-card)] object-contain"
          />
          <button
            type="button"
            onClick={() => setZoomedPhoto(null)}
            aria-label="Close"
            className="absolute right-4 top-4 rounded-full bg-black/60 p-2 text-white"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      <TransactionDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        editing={editing}
        defaultTs={defaultTs}
        onSaved={() => router.refresh()}
      />

      {/* Deleting changes a balance, so it is confirmed against the actual
          figures rather than a generic "are you sure?". */}
      <Dialog
        open={confirming !== null}
        onOpenChange={(o) => !o && setConfirming(null)}
        title="Delete this entry?"
        description="It is kept in history and can be restored, but it will stop counting towards your balances immediately."
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirming(null)} disabled={pending}>
              Cancel
            </Button>
            <Button variant="danger" pending={pending} onClick={() => confirming && remove(confirming)}>
              Delete
            </Button>
          </>
        }
      >
        {confirming ? (
          <dl className="flex flex-col gap-1.5 rounded-[var(--radius-field)] bg-[var(--color-raised)] px-3 py-2.5 text-sm">
            <div className="flex justify-between gap-4">
              <dt className="text-[var(--color-ink-3)]">Amount</dt>
              <dd><Money value={confirming.amount} size="sm" className="font-semibold" /></dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-[var(--color-ink-3)]">Date</dt>
              <dd className="num text-xs">{formatDayShort(confirming.ts.slice(0, 10))}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-[var(--color-ink-3)]">Details</dt>
              <dd className="truncate text-xs">
                {confirming.remarks || confirming.category} · {confirming.method || 'no method'}
              </dd>
            </div>
          </dl>
        ) : null}
      </Dialog>

      {/* Clear of the tab bar — 52px of row plus its own padding, plus the
          home indicator underneath it — so it never sits on a destination.
          `main` already reserves pb-24, so it covers no row either. */}
      <button
        type="button"
        onClick={openAdd}
        aria-label="New entry"
        className="fixed right-4 z-30 grid h-14 w-14 place-items-center rounded-full bg-[var(--color-accent)] text-[var(--color-accent-ink)] shadow-[var(--shadow-pop)] transition-transform active:scale-95 lg:hidden"
        style={{ bottom: 'calc(env(safe-area-inset-bottom) + 4.75rem)' }}
      >
        <Plus className="h-6 w-6" strokeWidth={2.25} aria-hidden="true" />
      </button>

      <span className="sr-only" aria-hidden="true" data-now={nowIso} />
    </div>
  );
}
