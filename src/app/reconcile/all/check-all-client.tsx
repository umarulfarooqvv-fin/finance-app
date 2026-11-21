'use client';

import { useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  ArrowRight, CheckCircle2, ChevronDown, FileText, Loader2, MoveRight, Plus, RefreshCw, Save, X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { inputClass } from '@/components/ui/field';
import { Badge, Empty, Money, Panel, SectionTitle, cx } from '@/components/ui/primitives';
import { Private } from '@/contexts/privacy-context';
import { useToast } from '@/components/ui/toast';
import { InfoTip } from '@/components/ui/info-tip';
import { EditEntryButton } from '@/components/entry/entry-editor';
import { TransactionDialog } from '@/app/transactions/transaction-dialog';
import { reassignMethodAction } from '@/app/reconcile/actions';
import { recordSummaryAction } from '@/app/cards/[name]/actions';
import { pdfText, RECONCILE_HANDOFF_KEY } from '@/components/statement/pdf-text';
import { formatDay, formatDayShort } from '@/lib/time';
import type { StatementCheck } from '@/lib/statement-check';
import type { StatementLine } from '@/lib/statement-parse';

/* ===========================================================================
   The page's working part: read the PDFs, check them, show each verdict with
   the fix beside it.

   Every fix goes through the app's ordinary guarded actions — a missing charge
   is added through the normal entry form, a charge filed on the wrong account
   is moved with the statement checker's own action, the bank's figures are
   saved with the card page's own action — and the check is run again after,
   so what is on screen is always the state of the books, not a to-do list.
   =========================================================================== */

type Item = {
  id: string;
  name: string;
  file?: File;
  text?: string;
  status: 'reading' | 'ready' | 'locked' | 'error';
  error?: string;
};

const VERDICT: Record<StatementCheck['verdict'], { label: string; tone: 'good' | 'warn' | 'bad' | 'neutral' }> = {
  match: { label: 'Matches', tone: 'good' },
  close: { label: 'Within a rupee', tone: 'good' },
  differs: { label: 'Differs', tone: 'bad' },
  'no-total': { label: 'No total found', tone: 'neutral' },
  'no-cycle': { label: 'Bill not found', tone: 'warn' },
};

const label = (c: StatementCheck) =>
  c.period.from && c.period.to
    ? `${formatDayShort(c.period.from).split(',')[0]} – ${formatDay(c.period.to)}`
    : c.cycle
      ? `Bill of ${formatDay(c.cycle.statementEnd)}`
      : c.name;

export function CheckAllClient({ card, defaultTs }: { card: string; defaultTs: string }) {
  const router = useRouter();
  const { notify } = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [password, setPassword] = useState('');
  const [paste, setPaste] = useState('');
  const [results, setResults] = useState<StatementCheck[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ line: StatementLine } | null>(null);
  const [busy, start] = useTransition();

  const patch = (id: string, over: Partial<Item>) =>
    setItems((xs) => xs.map((x) => (x.id === id ? { ...x, ...over } : x)));

  async function read(item: Item, pw?: string) {
    patch(item.id, { status: 'reading', error: undefined });
    const r = await pdfText(item.file!, pw);
    if (r.ok) patch(item.id, { status: 'ready', text: r.text });
    else patch(item.id, { status: r.locked ? 'locked' : 'error', error: r.error });
  }

  function addFiles(files: FileList | null) {
    if (!files?.length) return;
    const added: Item[] = [...files].map((file) => ({
      id: `${file.name}-${file.size}-${Math.random().toString(36).slice(2, 7)}`,
      name: file.name,
      file,
      status: 'reading',
    }));
    setItems((xs) => [...xs, ...added]);
    for (const it of added) void read(it, password || undefined);
    if (input.current) input.current.value = '';
  }

  function addPaste() {
    if (!paste.trim()) return;
    setItems((xs) => [...xs, { id: `paste-${Date.now()}`, name: `Pasted statement ${xs.length + 1}`, text: paste, status: 'ready' }]);
    setPaste('');
  }

  const ready = items.filter((i) => i.status === 'ready' && i.text);
  const locked = items.filter((i) => i.status === 'locked');
  const reading = items.some((i) => i.status === 'reading');

  async function check() {
    if (ready.length === 0) return;
    setChecking(true);
    try {
      const res = await fetch('/api/reconcile/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ card, statements: ready.map((i) => ({ name: i.name, text: i.text })) }),
      });
      const json = (await res.json()) as { ok: boolean; results?: StatementCheck[]; error?: string };
      if (!json.ok || !json.results) { notify('error', json.error ?? 'Could not check those statements.'); return; }
      setResults(json.results);
    } catch {
      notify('error', 'Could not reach the server to check the statements.');
    } finally {
      setChecking(false);
    }
  }

  // After a fix, the books changed: check again so the screen tells the truth.
  const recheck = () => { router.refresh(); void check(); };

  function move(entryId: string, what: string) {
    start(async () => {
      const r = await reassignMethodAction({ id: entryId, method: card });
      if (!r.ok) { notify('error', r.error); return; }
      notify('success', `${what} moved to ${card}.`);
      recheck();
    });
  }

  function saveFigures() {
    const withTotals = (results ?? []).filter((r) => r.summary && r.cycle);
    start(async () => {
      let saved = 0;
      for (const r of withTotals) {
        const s = r.summary!;
        const res = await recordSummaryAction({
          card, statementDate: r.cycle!.statementEnd,
          previousBalance: s.previousBalance, charges: s.charges, payments: s.payments, totalDue: s.totalDue,
        });
        if (res.ok) saved += 1;
      }
      notify(saved === withTotals.length ? 'success' : 'error',
        `Saved the bank's figures for ${saved} of ${withTotals.length} ${withTotals.length === 1 ? 'statement' : 'statements'}. ${card}'s statement history now shows them beside the app's.`);
      router.refresh();
    });
  }

  function openInChecker(r: StatementCheck) {
    const item = ready.find((i) => i.name === r.name);
    if (!item?.text || !r.cycle) return;
    try {
      sessionStorage.setItem(RECONCILE_HANDOFF_KEY, JSON.stringify({ card, cycle: r.cycle.statementEnd, text: item.text }));
    } catch { /* private mode: the checker opens empty instead */ }
    router.push(`/reconcile?card=${encodeURIComponent(card)}&cycle=${r.cycle.statementEnd}`);
  }

  const counts = results
    ? {
        ok: results.filter((r) => r.verdict === 'match' || r.verdict === 'close').length,
        off: results.filter((r) => r.verdict === 'differs').length,
        other: results.filter((r) => r.verdict === 'no-total' || r.verdict === 'no-cycle').length,
      }
    : null;

  return (
    <>
      {/* ---- 1. The statements ------------------------------------------ */}
      <Panel>
        <SectionTitle>Statements</SectionTitle>
        <input ref={input} type="file" multiple accept="application/pdf,.pdf" className="hidden" onChange={(e) => addFiles(e.target.files)} />
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={() => input.current?.click()}>
            <FileText className="h-4 w-4" aria-hidden="true" /> Choose statement PDFs
          </Button>
          <span className="text-xs text-[var(--color-ink-3)]">As many {card} statements as you like — a year at once is fine.</span>
        </div>

        {items.length > 0 ? (
          <ul className="mt-3 flex flex-col divide-y divide-[var(--color-line)] rounded-[var(--radius-field)] border border-[var(--color-line)]">
            {items.map((i) => (
              <li key={i.id} className="flex items-center gap-2 px-3 py-2 text-xs">
                {i.status === 'reading' ? <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--color-ink-3)]" aria-hidden="true" />
                  : i.status === 'ready' ? <CheckCircle2 className="h-3.5 w-3.5 text-[var(--color-pos)]" aria-hidden="true" />
                    : <X className="h-3.5 w-3.5 text-[var(--color-warn)]" aria-hidden="true" />}
                <span className="min-w-0 flex-1 truncate">{i.name}</span>
                <span className="text-[var(--color-ink-3)]">
                  {i.status === 'reading' ? 'Reading…' : i.status === 'ready' ? 'Read' : i.status === 'locked' ? 'Locked' : i.error}
                </span>
                <button type="button" aria-label={`Remove ${i.name}`} onClick={() => setItems((xs) => xs.filter((x) => x.id !== i.id))}
                  className="grid h-6 w-6 place-items-center rounded-full text-[var(--color-ink-3)] hover:bg-[var(--color-raised)]">
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        {locked.length > 0 ? (
          <form
            className="mt-3 flex flex-wrap items-end gap-2 rounded-[var(--radius-field)] border border-[var(--color-warn)] bg-[var(--color-warn-soft)] p-3"
            onSubmit={(e) => { e.preventDefault(); if (password) locked.forEach((i) => void read(i, password)); }}
          >
            <label className="flex min-w-[12rem] flex-1 flex-col gap-1 text-xs">
              <span className="font-medium">{locked.length} {locked.length === 1 ? 'PDF is' : 'PDFs are'} locked. Enter the password to open {locked.length === 1 ? 'it' : 'them'}.</span>
              <input type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} aria-label="PDF password" className={inputClass()} />
            </label>
            <Button type="submit" size="sm" disabled={!password}>Open</Button>
            <span className="w-full text-[10px] text-[var(--color-ink-3)]">Used only to open these files — never saved.</span>
          </form>
        ) : null}

        <details className="mt-3 text-xs">
          <summary className="cursor-pointer text-[var(--color-ink-2)]">Or paste a statement&rsquo;s text</summary>
          <textarea value={paste} onChange={(e) => setPaste(e.target.value)} rows={5} spellCheck={false}
            className={cx(inputClass(), 'mt-2 font-mono text-[11px]')} aria-label="Statement text" />
          <Button size="sm" variant="secondary" className="mt-2" onClick={addPaste} disabled={!paste.trim()}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add this statement
          </Button>
        </details>

        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-[var(--color-line)] pt-3">
          <Button onClick={() => void check()} disabled={ready.length === 0 || reading || checking}>
            {checking ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <ArrowRight className="h-4 w-4" aria-hidden="true" />}
            Check {ready.length || ''} {ready.length === 1 ? 'statement' : 'statements'} against the app
          </Button>
          {results ? (
            <Button variant="ghost" size="sm" onClick={() => void check()} disabled={checking}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Check again
            </Button>
          ) : null}
        </div>
      </Panel>

      {/* ---- 2. The verdicts --------------------------------------------- */}
      {results ? (
        <Panel className="mt-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <SectionTitle>
              {results.length} {results.length === 1 ? 'statement' : 'statements'} · {counts!.ok} agree
              {counts!.off ? ` · ${counts!.off} differ` : ''}{counts!.other ? ` · ${counts!.other} unclear` : ''}
            </SectionTitle>
            <span className="inline-flex items-center gap-1">
              <Button size="sm" variant="secondary" onClick={saveFigures} disabled={busy || !results.some((r) => r.summary && r.cycle)}>
                <Save className="h-3.5 w-3.5" aria-hidden="true" /> Save the bank&rsquo;s figures
              </Button>
              <InfoTip label="What does this save?">
                Each statement&rsquo;s summary box — previous balance, charges, payments and total due — against
                its bill in the app, so {card}&rsquo;s statement history shows the bank&rsquo;s figure beside the
                app&rsquo;s every month. It changes no entries.
              </InfoTip>
            </span>
          </div>

          {results.length === 0 ? <Empty title="Nothing could be read from those files" /> : null}

          <ul className="flex flex-col gap-2">
            {results.map((r) => {
              const isOpen = open === r.name;
              const v = VERDICT[r.verdict];
              const issues = r.bankOnly.length + r.appOnly.length;
              return (
                <li key={r.name} className="rounded-[var(--radius-card)] border border-[var(--color-line)]">
                  <button type="button" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : r.name)}
                    className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-3 text-left">
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium">{label(r)}</span>
                      <span className="block text-[11px] text-[var(--color-ink-3)]">
                        {r.counts.lines} lines · {r.counts.matched} matched
                        {r.counts.grouped ? ` · ${r.counts.grouped} split or combined` : ''}
                        {r.cancelled.length ? ` · ${r.cancelled.length} cancelled by the bank` : ''}
                        {issues ? ` · ${issues} to look at` : ''}
                      </span>
                    </span>
                    <span className="flex items-center gap-3 text-right text-xs">
                      {r.summary ? <span><span className="block text-[10px] text-[var(--color-ink-3)]">Bank</span><Money value={r.summary.totalDue} size="sm" /></span> : null}
                      {r.app ? <span><span className="block text-[10px] text-[var(--color-ink-3)]">App</span><Money value={r.app.closing} size="sm" /></span> : null}
                      {r.difference !== null && Math.abs(r.difference) >= 0.005 ? (
                        <span><span className="block text-[10px] text-[var(--color-ink-3)]">Off by</span><Money value={Math.abs(r.difference)} size="sm" tone="debt" className="font-semibold" /></span>
                      ) : null}
                      <Badge tone={v.tone}>{v.label}</Badge>
                      <ChevronDown className={cx('h-4 w-4 text-[var(--color-ink-3)] transition-transform', isOpen && 'rotate-180')} aria-hidden="true" />
                    </span>
                  </button>

                  {isOpen ? (
                    <Details
                      r={r}
                      card={card}
                      busy={busy}
                      onAdd={(line) => setAdding({ line })}
                      onMove={move}
                      onOpenChecker={() => openInChecker(r)}
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>
        </Panel>
      ) : null}

      <TransactionDialog
        open={adding !== null}
        onOpenChange={(o) => !o && setAdding(null)}
        editing={null}
        defaultTs={adding ? `${adding.line.day}T12:00:00` : defaultTs}
        draft={adding ? {
          ts: `${adding.line.day}T12:00:00`,
          amount: adding.line.amount,
          // A charge was made ON the card; a credit is the card being paid or refunded.
          ...(adding.line.direction === 'debit' ? { method: card } : { category: card }),
          remarks: adding.line.description,
        } : null}
        note={adding ? `From the ${card} statement: ${adding.line.description}. Check the category${adding.line.direction === 'credit' ? ' and which account paid' : ''} before adding.` : null}
        onSaved={() => { setAdding(null); recheck(); }}
      />
    </>
  );
}

function Details({
  r, card, busy, onAdd, onMove, onOpenChecker,
}: {
  r: StatementCheck;
  card: string;
  busy: boolean;
  onAdd: (line: StatementLine) => void;
  onMove: (entryId: string, what: string) => void;
  onOpenChecker: () => void;
}) {
  const movedLines = new Set(r.elsewhere.map((e) => `${e.line.line}`));
  const missing = r.bankOnly.filter((l) => !movedLines.has(`${l.line}`));
  const roundingTotal = Math.round((r.rounding.charges - r.rounding.payments) * 100) / 100;

  return (
    <div className="flex flex-col gap-4 border-t border-[var(--color-line)] px-3.5 py-3 text-xs">
      {r.verdict === 'match' || r.verdict === 'close' ? (
        <p className="text-[var(--color-pos)]">
          This bill agrees with the bank{r.verdict === 'close' ? ' to within a rupee' : ' to the paisa'}. Every line on the statement is accounted for.
        </p>
      ) : null}
      {r.verdict === 'no-total' ? (
        <p className="text-[var(--color-ink-3)]">No summary box (previous balance, payments, total due) was found, so only the lines could be checked.</p>
      ) : null}
      {r.verdict === 'no-cycle' ? (
        <p className="text-[var(--color-warn)]">No {card} bill in the app lines up with this statement&rsquo;s dates. Is it a statement for a different card?</p>
      ) : null}

      {r.elsewhere.length > 0 ? (
        <section>
          <h4 className="mb-1.5 font-semibold">Recorded on another account</h4>
          <ul className="flex flex-col gap-1.5">
            {r.elsewhere.map((e) => (
              <li key={`${e.line.line}-${e.entryId}`} className="flex flex-wrap items-center gap-2">
                <span className="w-14 shrink-0 text-[var(--color-ink-3)]">{formatDayShort(e.line.day).split(',')[0]}</span>
                <span className="min-w-0 flex-1 truncate"><Private>{e.description || e.line.description}</Private> <span className="text-[var(--color-ink-3)]">is filed under {e.method}</span></span>
                <Money value={e.line.amount} size="sm" />
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => onMove(e.entryId, e.description || e.line.description)}>
                  <MoveRight className="h-3 w-3" aria-hidden="true" /> Move to {card}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {missing.length > 0 ? (
        <section>
          <h4 className="mb-1.5 font-semibold">On the statement, not in the app · {missing.length}</h4>
          <ul className="flex flex-col gap-1.5">
            {missing.map((l) => (
              <li key={l.line} className="flex flex-wrap items-center gap-2">
                <span className="w-14 shrink-0 text-[var(--color-ink-3)]">{formatDayShort(l.day).split(',')[0]}</span>
                <span className="min-w-0 flex-1 truncate"><Private>{l.description || '—'}</Private></span>
                <Money value={l.amount} size="sm" tone={l.direction === 'credit' ? 'credit' : 'neutral'} />
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => onAdd(l)}>
                  <Plus className="h-3 w-3" aria-hidden="true" /> Add
                </Button>
              </li>
            ))}
          </ul>
          <p className="mt-1.5 text-[10px] text-[var(--color-ink-3)]">
            If you entered one of these as several entries, or under a different amount, open the full checker to pair them by hand instead.
          </p>
        </section>
      ) : null}

      {r.appOnly.length > 0 ? (
        <section>
          <h4 className="mb-1.5 font-semibold">In the app, not on the statement · {r.appOnly.length}</h4>
          <ul className="flex flex-col gap-1.5">
            {r.appOnly.map((e) => (
              <li key={e.id} className="flex items-center gap-2">
                <span className="w-14 shrink-0 text-[var(--color-ink-3)]">{formatDayShort(e.day).split(',')[0]}</span>
                <span className="min-w-0 flex-1 truncate"><Private>{e.description}</Private></span>
                <Money value={e.amount} size="sm" tone={e.direction === 'credit' ? 'credit' : 'neutral'} />
                <EditEntryButton id={e.id} label={`Edit ${e.description}`} />
              </li>
            ))}
          </ul>
          <p className="mt-1.5 text-[10px] text-[var(--color-ink-3)]">
            Usually a wrong date or card, a duplicate, or something the bank has not charged yet. Edit it, or leave it if it is right.
          </p>
        </section>
      ) : null}

      {r.cancelled.length > 0 ? (
        <details>
          <summary className="cursor-pointer font-semibold">
            Cancelled by the bank — nothing to record · {r.cancelled.length}
          </summary>
          <ul className="mt-1.5 flex flex-col gap-1 text-[var(--color-ink-2)]">
            {r.cancelled.map((p) => (
              <li key={`${p.charge.line}-${p.refund.line}`} className="flex items-center gap-2">
                <span className="w-14 shrink-0 text-[var(--color-ink-3)]">{formatDayShort(p.charge.day).split(',')[0]}</span>
                <span className="min-w-0 flex-1 truncate"><Private>{p.charge.description}</Private> → refunded</span>
                <Money value={p.charge.amount} size="sm" tone="muted" />
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {Math.abs(roundingTotal) >= 0.005 ? (
        <p className="text-[var(--color-ink-3)]">
          The bank&rsquo;s own lines add up to <Money value={Math.abs(roundingTotal)} size="sm" /> {roundingTotal > 0 ? 'less' : 'more'} than the
          total it printed — its rounding, not a missing entry.
        </p>
      ) : null}

      {r.openingDifference !== null && Math.abs(r.openingDifference) >= 0.005 ? (
        <p className="text-[var(--color-ink-3)]">
          The app started this bill <Money value={Math.abs(r.openingDifference)} size="sm" /> {r.openingDifference > 0 ? 'higher' : 'lower'} than
          the bank&rsquo;s previous balance — a difference carried in from an earlier bill, not one made in this one.
        </p>
      ) : null}

      {r.cycle ? (
        <button type="button" onClick={onOpenChecker} className="self-start text-[11px] font-medium text-[var(--color-accent)]">
          Open this statement in the full checker →
        </button>
      ) : null}
    </div>
  );
}
