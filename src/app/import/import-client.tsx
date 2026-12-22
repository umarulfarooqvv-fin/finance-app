'use client';

import { joinTags, uniqueTags } from '@/lib/user-tags';
import { TagInput } from '@/components/entry/tag-input';
import { SelectBox, SelectionControls, useSelection } from '@/components/ui/selection';
import { guessDebtor, type Debtor } from '@/lib/repayment-guess';
import { senderFor, type ReturnSender } from '@/lib/return-senders';
import { matchIncome } from '@/lib/income-match';
import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { AlertTriangle, ArrowDownLeft, Camera, Check, Columns2, Copy, FileText, FileWarning, History, Sparkles, Trash2, X } from 'lucide-react';
import { parseImport, readyToImport, unsortedCount, type ImportRow } from '@/lib/import-parse';
import type { BankMethods } from '@/lib/bank-methods';
import { IMPORT_EXAMPLE, IMPORT_PROMPT } from '@/lib/import-prompt';
import { formatDayShort } from '@/lib/time';
import { Empty, Money, Panel, SectionTitle, cx } from '@/components/ui/primitives';
import { Button } from '@/components/ui/button';
import { inputClass } from '@/components/ui/field';
import { cn } from '@/lib/cn';
import { useToast } from '@/components/ui/toast';
import { importEntriesAction } from './actions';
import { retireCapturesAction } from '@/app/inbox/actions';
import { IMPORT_DRAFT_KEY, type HandedOver } from '@/lib/import-handoff';
import type { UsageLine } from '@/lib/ai/usage';
import { AiUsageNote } from '@/components/ai-usage-note';
import { CollapsiblePanel } from '@/components/ui/collapsible-panel';

/* ===========================================================================
   The table between a paste and the ledger.

   NOTHING IMPORTS UNTIL EVERY ROW IS COMPLETE. A method or category the
   assistant could not judge comes through blank, and the Import button stays
   off until those are filled — because a batch of forty rows is exactly where
   a single "Uncategorised" disappears for good.

   THE BULK EDIT IS THE POINT, not a convenience. A day at a hospital is one
   occasion with one wording and half a dozen categories: canteen under Food,
   pharmacy under Medicine, parking under Family. Retyping the wording six
   times is where it becomes six different wordings, and then it can never be
   totalled as one occasion again. So: tick the rows, set the description once.
   =========================================================================== */

type MatchLevel = 'exact' | 'likely' | 'new';

/** An entry the ledger already holds. */
type Ledger = {
  id: string; ts: string; amount: number; method: string; category: string; remarks: string;
};

type Existing = Ledger | null;

type Draft = ImportRow & {
  key: string;
  /** How many identical rows came before this one in the paste. Two ₹100
      payments from one person on one day are two payments: each copy after
      the first gets its own save key, or the second would be taken for a
      retry of the first and silently dropped. */
  copy: number;
  /** Money received only: who it repaid — a debtor's name, '' for "not a
      repayment", or null to leave it to the ledger's reading of the words. */
  person: string | null;
  time: string;
  /** What the ledger says about this row. 'new' until the check has answered. */
  level: MatchLevel;
  existing: Existing;
  /** Ticked rows are the ones that will be saved. */
  include: boolean;
};

export function ImportClient({
  methods, categories, serverNow, entryCount, bankMethods, visionEnabled, visionLabel, aiUsage, tagList,
  incomeAccounts, incomeSources, debtors, existingIncome, merchantsOn, senders,
}: {
  /** The database has the merchant column (004). */
  merchantsOn: boolean;
  /** Who pays the owner back, by the name their bank prints (lib/return-senders). */
  senders: ReturnSender[];
  /** Where money received can land, and what it can be filed as. */
  incomeAccounts: string[];
  incomeSources: string[];
  /** Everyone who still owes money, from the credit ledger. */
  debtors: Debtor[];
  /** Income already recorded, to spot a received payment imported twice. */
  existingIncome: { day: string; amount: number; account: string; source: string; remarks: string }[];
  /** Tags already in use, most used first. */
  tagList: string[];
  methods: string[];
  categories: string[];
  serverNow: string;
  entryCount: number;
  /** Bank labels this ledger knows, so a pasted "Federal 2788" fills itself. */
  bankMethods: BankMethods;
  /** Whether IMPORT_AI is configured to read a photo directly. */
  visionEnabled: boolean;
  visionLabel: string;
  /** The provider's allowance as of its last reply, when it reports one. */
  aiUsage: UsageLine | null;
}) {
  const router = useRouter();
  const { notify } = useToast();
  const [pending, startTransition] = useTransition();

  const [text, setText] = useState('');
  const [dateOrder, setDateOrder] = useState<'dmy' | 'mdy'>('dmy');
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [skipped, setSkipped] = useState<{ line: number; raw: string; why: string }[]>([]);
  /* Rows in the order the table shows them — by day, then as pasted — which
     is what a Shift-click range runs along. */
  const importOrder = useMemo(
    () => (drafts ?? [])
      .map((r, i) => ({ r, i }))
      .sort((a, b) => a.r.day.localeCompare(b.r.day) || a.i - b.i)
      .map(({ r }) => r.key),
    [drafts],
  );
  const sel = useSelection(importOrder, { keys: (drafts?.length ?? 0) > 0 });
  const picked = sel.selected;
  const [copied, setCopied] = useState(false);
  const [bulkRemark, setBulkRemark] = useState('');
  const [bulkTags, setBulkTags] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);

  /* Photos read straight into paste-rows text, without a trip through an
     outside assistant. Chosen but not yet converted, so a person can add or
     drop one before spending the AI call on it. */
  const [photos, setPhotos] = useState<File[]>([]);
  const [converting, setConverting] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);

  /* Rows handed over from the Inbox: a photo read there arrives here the same
     way a paste would, so it goes through the identical read, duplicate check
     and confirmation rather than a shortcut of its own.

     The photo ids ride along, so that once these rows are actually saved the
     pictures they were read from can stop waiting in the inbox. */
  const [fromInbox, setFromInbox] = useState<string[]>([]);
  useEffect(() => {
    let raw = '';
    try { raw = sessionStorage.getItem(IMPORT_DRAFT_KEY) ?? ''; } catch { /* private browsing */ }
    if (!raw) return;
    try { sessionStorage.removeItem(IMPORT_DRAFT_KEY); } catch { /* private browsing */ }

    let handed: HandedOver;
    try {
      handed = JSON.parse(raw) as HandedOver;
    } catch {
      // An older hand-off was the bare text. Still perfectly importable.
      handed = { text: raw, captureIds: [] };
    }
    if (!handed.text?.trim()) return;

    setText((t) => (t.trim() ? `${t.trim()}\n${handed.text}` : handed.text));
    setFromInbox(handed.captureIds ?? []);
    notify('success', 'Rows read from your Inbox photos. Check them, then Import.');
  }, []);

  async function convertPhotos() {
    if (photos.length === 0) return;
    setConverting(true);
    try {
      const body = new FormData();
      for (const f of photos) body.append('file', f);
      const res = await fetch('/api/import/vision', { method: 'POST', body });
      const json = (await res.json()) as { ok: boolean; text?: string; error?: string };
      if (!json.ok || !json.text) {
        notify('error', json.error ?? 'Could not read those photos.');
        return;
      }
      setText((t) => (t.trim() ? `${t.trim()}\n${json.text}` : json.text!));
      setPhotos([]);
      if (photoInputRef.current) photoInputRef.current.value = '';
      notify('success', 'Photos converted — check the rows below before reading them.');
    } catch {
      notify('error', 'Could not reach the server. Check your connection.');
    } finally {
      setConverting(false);
    }
  }
  /* Everything the ledger already holds across the pasted window, and whether
     to show it. A badge saying "already recorded" asks to be trusted; the
     entries themselves can be read. */
  const [ledger, setLedger] = useState<Ledger[]>([]);
  const [compare, setCompare] = useState(false);

  function read(source: string = text) {
    const parsed = parseImport(source, { dateOrder, bankMethods });
    /* Noon, like every other date this app writes without a time: an entry at
       00:00 on a bill date sits exactly on the boundary between two
       statements, which is the one timestamp whose cycle depends on a rule. */
    const fresh: Draft[] = parsed.rows.map((r): Draft => ({
      // The time the row carried, when it carried one — a payment screen's
      // "3:11 PM" is the real moment, and noon is only the fallback.
      ...r, key: `r${r.line}`, time: r.time ?? '12:00:00',
      level: 'new' as MatchLevel, existing: null, include: !r.skip, person: null, copy: 0,
    })).map((r) => (r.direction === 'in' ? receivedDefaults(r) : r));
    fresh.splice(0, fresh.length, ...markReceived(fresh));
    const seen = new Map<string, number>();
    for (const r of fresh) {
      const sig = [r.direction, r.day, r.time, r.amount, r.method, r.category, r.remarks, r.ref ?? ''].join('|');
      r.copy = seen.get(sig) ?? 0;
      seen.set(sig, r.copy + 1);
    }
    setDrafts(fresh);
    setSkipped(parsed.skipped);
    sel.deselectAll();
    setLedger([]);
    // The ledger check is about spending; money received is checked above.
    void checkAgainstLedger(fresh.filter((r) => r.direction === 'out'));
  }

  /* Money received: suggest who it repaid, by name, and file it as a Credit
     Return when someone is found. Never more than a suggestion — the person
     can be changed in the row, and nothing is saved until Import. Also marks
     a payment the income list already holds. */
  function receivedDefaults(r: Draft): Draft {
    // The owner's own answer for this name first; only then a guess at it.
    const known = senderFor(r.merchant || r.remarks, senders);
    const who = known ? known.person : guessDebtor(r.remarks, debtors);
    return { ...r, person: who, category: r.category || (who ? 'Credit Return' : '') };
  }

  /* Which received rows the income list already has — the same sender on
     the same day for the same amount is the same payment (unticked); the
     same day and amount from someone else is only a maybe (left ticked).
     Each recorded entry answers for one row at most: lib/income-match. */
  function markReceived(rows: Draft[]): Draft[] {
    const ins = rows.filter((r) => r.direction === 'in');
    const answers = matchIncome(
      ins.map((r) => ({ day: r.day, amount: r.amount, account: r.method, remarks: r.remarks })),
      existingIncome,
    );
    const byKey = new Map(ins.map((r, i) => [r.key, answers[i]]));
    return rows.map((r) => {
      const m = byKey.get(r.key);
      if (!m) return r;
      const x = m.existing;
      return {
        ...r,
        level: m.level as MatchLevel,
        existing: { id: '', ts: `${x.day}T12:00:00`, amount: x.amount, method: x.account, category: x.source, remarks: x.remarks },
        include: m.level !== 'exact' && !r.skip,
      };
    });
  }

  /* A statement PDF: its text goes into the box — so what was read can be
     seen — and is read straight away, exactly like a paste. */
  const pdfInputRef = useRef<HTMLInputElement>(null);
  const [readingPdf, setReadingPdf] = useState(false);
  /* A locked PDF — bank statements usually are — waits here for its password.
     The password is sent once with the file and kept nowhere. */
  const [lockedPdf, setLockedPdf] = useState<{ file: File; error: string } | null>(null);
  const [pdfPassword, setPdfPassword] = useState('');
  async function loadPdf(file: File, password?: string) {
    setReadingPdf(true);
    try {
      const body = new FormData();
      body.set('file', file);
      if (password) body.set('password', password);
      const res = await fetch('/api/import/pdf', { method: 'POST', body });
      const json = (await res.json()) as { ok: boolean; text?: string; error?: string; pages?: number; needsPassword?: boolean };
      if (json.needsPassword) { setLockedPdf({ file, error: json.error ?? 'This PDF is locked.' }); return; }
      if (!json.ok || !json.text) { notify('error', json.error ?? 'Could not read that PDF.'); return; }
      setLockedPdf(null);
      setPdfPassword('');
      setText(json.text);
      read(json.text);
      notify('success', `Read ${json.pages ?? 1} ${json.pages === 1 ? 'page' : 'pages'} of ${file.name}.`);
    } catch {
      notify('error', 'Could not reach the server to read that PDF.');
    } finally {
      setReadingPdf(false);
      if (pdfInputRef.current) pdfInputRef.current.value = '';
    }
  }

  /* Ask the ledger which of these it already has. The idempotency key stops a
     paste doubling ITSELF; it cannot know about a row typed by hand in August,
     which has a different id and would sail straight through.

     An EXACT match is unticked by default — same day, amount, method, filing
     and wording is the same expense. A LIKELY one stays ticked: the app cannot
     tell a duplicate from a second ₹250 on a busy Tuesday, and quietly
     dropping a real expense is the worse mistake. */
  async function checkAgainstLedger(rows: Draft[]) {
    if (rows.length === 0) return;
    setChecking(true);
    try {
      const res = await fetch('/api/import/check', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          rows: rows.map((r) => ({
            line: r.line, day: r.day, amount: r.amount,
            method: r.method, category: r.category, remarks: r.remarks,
          })),
        }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        existing?: Ledger[];
        matches?: { line: number; level: MatchLevel; existing: Existing }[];
      };
      if (!json.ok || !json.matches) return;

      setLedger(json.existing ?? []);

      const byLine = new Map(json.matches.map((m) => [m.line, m]));
      setDrafts((d) => (d ?? []).map((r) => {
        const m = byLine.get(r.line);
        if (!m) return r;
        // A row left out on purpose (money between own accounts) stays out.
        return { ...r, level: m.level, existing: m.existing, include: m.level !== 'exact' && !r.skip };
      }));
    } catch {
      // The check is a safeguard, not a gate. Losing it must not stop an
      // import — it only means the duplicate badges do not appear.
      notify('error', 'Could not check for entries you already have. Import still works.');
    } finally {
      setChecking(false);
    }
  }

  const rows = drafts ?? [];
  /* Only the ticked rows are saved, so everything below counts those. An
     untick is how a row already in the ledger is left out without deleting it
     from the table, where it still explains itself. */
  const chosen = rows.filter((r) => r.include);
  const ready = readyToImport(chosen);
  const total = chosen.filter((r) => r.direction === 'out').reduce((a, r) => a + r.amount, 0);
  const received = chosen.filter((r) => r.direction === 'in').reduce((a, r) => a + r.amount, 0);
  const noMethod = chosen.filter((r) => !r.method).length;
  const noSource = chosen.filter((r) => r.direction === 'in' && !r.category).length;

  /* What each debtor still owes as the ticked repayments land, in date order
     — so a partial return reads as "₹2,000 left", and a payment larger than
     the debt says so before it is saved. */
  const owedAfter = (() => {
    const left = new Map(debtors.map((d) => [d.person, d.outstanding]));
    const out = new Map<string, number>();
    for (const r of [...chosen].sort((a, b) => `${a.day}${a.time}`.localeCompare(`${b.day}${b.time}`))) {
      if (r.direction !== 'in' || !r.person) continue;
      const now = (left.get(r.person) ?? 0) - r.amount;
      left.set(r.person, now);
      out.set(r.key, Math.round(now * 100) / 100);
    }
    return out;
  })();
  const unsorted = unsortedCount(chosen);
  const already = rows.filter((r) => r.level === 'exact').length;
  const maybe = rows.filter((r) => r.level === 'likely').length;

  const set = (key: string, patch: Partial<Draft>) =>
    setDrafts((d) => (d ?? []).map((r) => (r.key === key ? { ...r, ...patch } : r)));

  /* A method or category set in bulk applies to SPENDING rows only: a card is
     not an account money is received into, nor "Food" a source of income.
     Received rows have their own two controls below. */
  const applyToPicked = (patch: Partial<Draft>, only?: 'out' | 'in') => {
    if (picked.size === 0) return;
    const scope = only ?? ('method' in patch || 'category' in patch ? 'out' : undefined);
    setDrafts((d) => (d ?? []).map((r) =>
      picked.has(r.key) && (!scope || r.direction === scope) ? { ...r, ...patch } : r));
  };
  const pickedIn = rows.filter((r) => picked.has(r.key) && r.direction === 'in').length;

  /* Tags ADD to what a row already has, rather than replacing it: a dinner
     can be both "Banglore Trip" and "Work", and tagging the trip's rows
     must not wipe the other. */
  const tagPicked = (tags: string[]) => {
    if (picked.size === 0 || tags.length === 0) return;
    setDrafts((d) => (d ?? []).map((r) => (picked.has(r.key) ? { ...r, tags: uniqueTags([...r.tags, ...tags]) } : r)));
  };
  const untag = (key: string, tag: string) =>
    setDrafts((d) => (d ?? []).map((r) => (r.key === key ? { ...r, tags: r.tags.filter((t) => t !== tag) } : r)));


  /* Grouped by day, because every transaction list in this app is. A flat run
     of seventy rows gives no sense of WHEN, which is the thing being checked
     against the ledger. */
  /* Which recorded entries the matcher has already spoken for. The rest are
     the interesting ones: money that IS in the ledger for these days and is
     nowhere in the paste — usually cash, or a transfer the bank statement
     never saw. */
  const claimed = new Set(rows.map((r) => r.existing?.id).filter(Boolean) as string[]);

  const groups = (() => {
    const byRow = new Map<string, Draft[]>();
    for (const r of rows) byRow.set(r.day, [...(byRow.get(r.day) ?? []), r]);

    const byLedger = new Map<string, Ledger[]>();
    if (compare) {
      for (const t of ledger) {
        const d = t.ts.slice(0, 10);
        byLedger.set(d, [...(byLedger.get(d) ?? []), t]);
      }
    }

    const days = [...new Set([...byRow.keys(), ...byLedger.keys()])].sort();
    return days.map((day) => {
      const items = byRow.get(day) ?? [];
      const mine = byLedger.get(day) ?? [];
      return {
        day,
        items,
        mine,
        // Spent and received apart: a day's money going out and coming in
        // added together is a number that means neither.
        total: items.reduce((a, r) => a + (r.include && r.direction === 'out' ? r.amount : 0), 0),
        received: items.reduce((a, r) => a + (r.include && r.direction === 'in' ? r.amount : 0), 0),
        recorded: mine.reduce((a, t) => a + t.amount, 0),
        chosen: items.filter((r) => r.include).length,
      };
    });
  })();

  /* A key derived from the row's own content, so pressing Import twice — or
     once on a flaky connection — resolves to the same row rather than doubling
     the batch. */
  const keyFor = (r: Draft) =>
    // A UPI id names the payment itself: the same statement imported twice,
    // edited or not, resolves to the same entry.
    r.ref
      ? `import:${r.direction}:ref:${r.ref}`
      // The first copy keeps the key it always had, so re-importing a batch
      // still resolves to what is there; later copies are their own rows.
      : `import:${r.day}:${r.time}:${r.amount}:${r.method}:${r.category}:${joinTags(r.remarks, r.tags)}${r.copy ? `:copy${r.copy}` : ''}`;

  function save() {
    startTransition(async () => {
      const result = await importEntriesAction({
        income: chosen.filter((r) => r.direction === 'in').map((r) => ({
          clientKey: keyFor(r),
          ts: `${r.day}T${r.time}`,
          amount: String(r.amount),
          account: r.method,
          source: r.category,
          remarks: joinTags(r.remarks, r.tags),
          person: r.person,
        })),
        rows: chosen.filter((r) => r.direction === 'out').map((r) => ({
          clientKey: keyFor(r),
          ts: `${r.day}T${r.time}`,
          amount: String(r.amount),
          method: r.method,
          category: r.category,
          // Tags are stored in the remarks as "[Banglore Trip]" (lib/user-tags).
          remarks: joinTags(r.remarks, r.tags),
          ...(r.merchant ? { merchant: r.merchant } : {}),
        })),
      });

      if (!result.ok) { notify('error', result.error); return; }

      const { saved, duplicates, unsorted: unfiled, failed, income, repayments } = result.data;
      const parts = [`${saved} saved`];
      if (income > 0) parts.push(`${income} as income${repayments > 0 ? `, ${repayments} as repayments` : ''}`);
      if (unfiled > 0) parts.push(`${unfiled} unfiled`);
      if (duplicates > 0) parts.push(`${duplicates} already there`);
      if (failed.length > 0) parts.push(`${failed.length} refused`);
      notify(failed.length > 0 ? 'error' : 'success', parts.join(' · '));

      if (failed.length === 0) {
        /* Everything landed, so the photos these rows were read from have
           done their job and can leave the inbox. Only on a clean import: a
           photo whose row was refused is still the only record of it. */
        if (fromInbox.length > 0 && result.data.ids.length > 0) {
          const retired = await retireCapturesAction({
            ids: fromInbox,
            transactionId: result.data.ids[0]!,
          });
          if (retired.ok) setFromInbox([]);
        }
        setText('');
        setDrafts(null);
        setSkipped([]);
        setLedger([]);
        setCompare(false);
      } else {
        // Keep only what did not land, so a second press cannot double what did.
        const bad = new Set(failed.map((f) => `${f.ts}|${f.remarks}`));
        setDrafts(rows.filter((r) => bad.has(`${r.day}T${r.time}|${joinTags(r.remarks, r.tags)}`)));
      }
      router.refresh();
    });
  }

  const copyPrompt = () => {
    navigator.clipboard?.writeText(IMPORT_PROMPT).then(
      () => { setCopied(true); setTimeout(() => setCopied(false), 1800); },
      () => notify('error', 'Could not copy. Select the text instead.'),
    );
  };

  return (
    <>
      {/* ---- The prompt ------------------------------------------------- */}
      {/* Folded by default: once the prompt is known, only the Copy button is
          needed, and it stays in the header either way. */}
      <CollapsiblePanel
        id="import-prompt"
        className="mb-4"
        title="Start from screenshots"
        action={
          <Button size="sm" variant="secondary" onClick={copyPrompt}>
            {copied ? <Check className="h-3.5 w-3.5 text-[var(--color-pos)]" aria-hidden="true" />
                    : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
            {copied ? 'Copied' : 'Copy the prompt'}
          </Button>
        }
      >
        <p className="mb-2 text-xs text-[var(--color-ink-2)]">
          Send this prompt to an assistant along with your UPI screens, bank messages or
          photographed bills, then paste the reply below. It carries this app&rsquo;s own methods
          and categories, so what comes back is already in the right vocabulary.
        </p>
        <details className="rounded-[var(--radius-field)] border border-[var(--color-line)] bg-[var(--color-canvas)]">
          <summary className="cursor-pointer px-3 py-2 text-xs text-[var(--color-ink-2)]">
            See the prompt and an example
          </summary>
          <div className="border-t border-[var(--color-line)] px-3 py-3">
            <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded-[var(--radius-field)] border border-[var(--color-line)] bg-[var(--color-surface)] px-2.5 py-2 font-mono text-[11px] leading-relaxed text-[var(--color-ink-2)]">
              {IMPORT_PROMPT}
            </pre>
            <span className="mt-2 block text-[11px] font-medium uppercase tracking-wide text-[var(--color-ink-3)]">
              What comes back looks like
            </span>
            <pre className="mt-1 overflow-x-auto rounded-[var(--radius-field)] border border-[var(--color-line)] bg-[var(--color-surface)] px-2.5 py-2 font-mono text-[11px] leading-relaxed text-[var(--color-ink-3)]">
              {IMPORT_EXAMPLE}
            </pre>
          </div>
        </details>
      </CollapsiblePanel>

      {/* ---- The paste --------------------------------------------------- */}
      <Panel className="mb-4">
        <SectionTitle>Paste the rows</SectionTitle>
        <p className="mb-2 text-xs text-[var(--color-ink-2)]">
          One entry per line: <code>date | amount | method | category | description</code>, and if you like <code>| merchant: name</code>. Tabs and
          aligned columns work too, so a spreadsheet can be pasted straight in. Nothing is saved
          until you have read the table and pressed Import.
        </p>

        {/* ---- Read photos directly, no outside assistant needed ------- */}
        <div className="mb-3 rounded-[var(--radius-field)] border border-dashed border-[var(--color-line)] bg-[var(--color-canvas)] p-3">
          {visionEnabled ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={photoInputRef}
                  type="file"
                  multiple
                  accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
                  className="hidden"
                  onChange={(e) => setPhotos([...(e.target.files ?? [])])}
                />
                <Button
                  type="button" variant="secondary" size="sm" disabled={converting}
                  onClick={() => photoInputRef.current?.click()}
                >
                  <Camera className="h-3.5 w-3.5" aria-hidden="true" />
                  {photos.length > 0 ? `${photos.length} chosen` : 'Choose photos'}
                </Button>
                <Button
                  type="button" size="sm" pending={converting}
                  disabled={photos.length === 0 || aiUsage?.tone === 'limited'}
                  onClick={convertPhotos}
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  {converting ? 'Reading…' : 'Convert to rows'}
                </Button>
                {photos.length > 0 && !converting ? (
                  <Button
                    type="button" variant="ghost" size="icon"
                    onClick={() => { setPhotos([]); if (photoInputRef.current) photoInputRef.current.value = ''; }}
                    aria-label="Clear chosen photos"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                ) : null}
                <span className="text-[11px] text-[var(--color-ink-3)]">
                  Read by {visionLabel} — added below as rows, same as a paste
                </span>
                <AiUsageNote usage={aiUsage} />
              </div>
              {photos.length > 0 ? (
                <ul className="mt-2 flex flex-wrap gap-1.5">
                  {photos.map((f, i) => (
                    <li
                      key={`${f.name}-${i}`}
                      className="max-w-[10rem] truncate rounded-full bg-[var(--color-raised)] px-2 py-0.5 text-[10px] text-[var(--color-ink-3)]"
                    >
                      {f.name}
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          ) : (
            <p className="text-[11px] text-[var(--color-ink-3)]">
              <Camera className="mr-1 inline h-3.5 w-3.5 align-text-bottom" aria-hidden="true" />
              Photos can be read straight into rows here — set <code>IMPORT_AI</code> in
              <code> .env.example</code> to a free vision model (Groq, OpenRouter or a local
              Ollama) to turn this on. Until then, use &ldquo;Copy the prompt&rdquo; above with
              any assistant instead.
            </p>
          )}
        </div>

        {/* A statement PDF — Google Pay's, or a bank's — read here, no
            assistant needed. Its text lands in the box below. */}
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <input
            ref={pdfInputRef}
            type="file"
            accept="application/pdf,.pdf"
            className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void loadPdf(f); }}
          />
          <Button
            type="button" variant="secondary" size="sm" pending={readingPdf}
            onClick={() => pdfInputRef.current?.click()}
          >
            <FileText className="h-3.5 w-3.5" aria-hidden="true" />
            {readingPdf ? 'Reading the PDF…' : 'Choose a PDF statement'}
          </Button>
          <span className="text-[11px] text-[var(--color-ink-3)]">
            Google Pay and Federal Bank statements — what was sent AND received; money received becomes income
          </span>
        </div>
        {lockedPdf ? (
          <form
            className="mb-2 flex flex-wrap items-center gap-2 rounded-[var(--radius-field)] border border-[var(--color-warn)] bg-[var(--color-warn-soft)] p-2"
            onSubmit={(e) => { e.preventDefault(); if (pdfPassword) void loadPdf(lockedPdf.file, pdfPassword); }}
          >
            <span className="text-[11px] text-[var(--color-ink-2)]">
              {lockedPdf.error} <span className="text-[var(--color-ink-3)]">({lockedPdf.file.name})</span>
            </span>
            <input
              type="password"
              value={pdfPassword}
              onChange={(e) => setPdfPassword(e.target.value)}
              autoComplete="off"
              aria-label="PDF password"
              placeholder="PDF password"
              className={cn(inputClass(), 'w-40 py-1 text-xs')}
            />
            <Button type="submit" size="sm" pending={readingPdf} disabled={!pdfPassword}>Open</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => { setLockedPdf(null); setPdfPassword(''); }}>
              Cancel
            </Button>
            <span className="w-full text-[10px] text-[var(--color-ink-3)]">
              Used only to open this file on the server, then forgotten — never stored or logged.
            </span>
          </form>
        ) : null}

        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={7}
          spellCheck={false}
          aria-label="Rows to import"
          placeholder={IMPORT_EXAMPLE}
          className={cn(inputClass(), 'min-h-[8rem] resize-y font-mono text-[11px] leading-relaxed')}
        />
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-[var(--color-ink-3)]">Date order</span>
            <select
              value={dateOrder}
              onChange={(e) => setDateOrder(e.target.value as 'dmy' | 'mdy')}
              className={inputClass()}
            >
              <option value="dmy">Day first (12/08 = 12 Aug)</option>
              <option value="mdy">Month first (12/08 = 8 Dec)</option>
            </select>
          </label>
          <Button onClick={() => read()} disabled={text.trim() === ''}>Read the rows</Button>
          {drafts ? (
            <Button
              variant="ghost"
              onClick={() => {
                setText(''); setDrafts(null); setSkipped([]);
                sel.deselectAll(); setLedger([]); setCompare(false);
              }}
            >
              Clear
            </Button>
          ) : null}
          <span className="text-[11px] text-[var(--color-ink-3)]">
            {entryCount.toLocaleString('en-IN')} entries already recorded
          </span>
        </div>
      </Panel>

      {skipped.length > 0 ? (
        <Panel className="mb-4">
          <SectionTitle>
            {skipped.length} {skipped.length === 1 ? 'line' : 'lines'} left out
          </SectionTitle>
          <p className="mb-2 text-xs text-[var(--color-ink-2)]">
            Not imported and not counted — each says why. A line that could not be read can be
            fixed in the paste; money received (a + amount) belongs under Income instead.
          </p>
          <ul className="flex flex-col gap-1">
            {skipped.map((s) => (
              <li key={s.line} className="flex items-start gap-2 text-[11px]">
                <FileWarning className="mt-0.5 h-3 w-3 shrink-0 text-[var(--color-ink-3)]" aria-hidden="true" />
                <span className="num shrink-0 text-[var(--color-ink-3)]">line {s.line}</span>
                <code className="min-w-0 flex-1 truncate">{s.raw}</code>
                <span className="shrink-0 text-[var(--color-warn)]">{s.why}</span>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      {drafts === null ? null : rows.length === 0 ? (
        <Panel>
          <Empty title="No rows read" hint="Check the format above, or the date order." />
        </Panel>
      ) : (
        <Panel>
          <SectionTitle
            action={
              <Button onClick={save} pending={pending} disabled={!ready}>
                Import {chosen.length} {chosen.length === 1 ? 'entry' : 'entries'}
              </Button>
            }
          >
            Ready to import &middot; {rows.length}
          </SectionTitle>

          <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
            <span className="text-[var(--color-ink-2)]">
              Totalling <Money value={total} size="sm" tone="debt" className="font-semibold" />
              {received > 0 ? (
                <> · received <Money value={received} size="sm" tone="credit" className="font-semibold" /></>
              ) : null}
            </span>
            {noSource > 0 ? (
              <span className="flex items-center gap-1.5 text-[var(--color-warn)]">
                <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                {noSource} received {noSource === 1 ? 'payment needs' : 'payments need'} a source
              </span>
            ) : null}
            {noMethod > 0 ? (
              <span className="flex items-center gap-1.5 text-[var(--color-warn)]">
                <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                {noMethod} still {noMethod === 1 ? 'needs' : 'need'} a method &mdash; without one the
                money lands on no card
              </span>
            ) : ready ? (
              <span className="flex items-center gap-1.5 text-[var(--color-pos)]">
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                Ready to import
              </span>
            ) : null}
            {unsorted > 0 ? (
              <span className="text-[var(--color-ink-3)]">
                {unsorted} will go in <strong className="text-[var(--color-ink-2)]">unfiled</strong>
                {' '}and show on Settings until sorted
              </span>
            ) : null}
            {checking ? (
              <span className="text-[var(--color-ink-3)]">checking what you already have&hellip;</span>
            ) : already + maybe > 0 ? (
              <span className="flex flex-wrap items-center gap-1.5 text-[var(--color-ink-3)]">
                <History className="h-3.5 w-3.5" aria-hidden="true" />
                {already > 0 ? `${already} already recorded, unticked` : null}
                {already > 0 && maybe > 0 ? ' · ' : null}
                {maybe > 0 ? `${maybe} possibly already there` : null}
                {/* The maybes are left ticked on purpose, but judging them one
                    at a time across forty rows is its own reason to give up. */}
                {maybe > 0 ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      setDrafts((d) => (d ?? []).map((r) =>
                        r.level === 'likely' ? { ...r, include: false } : r))
                    }
                  >
                    Untick those {maybe} too
                  </Button>
                ) : null}
              </span>
            ) : null}
          </div>

          {/* ---- Bulk edit: the reason this page exists ------------------ */}
          {picked.size > 0 ? (
            <div className="mb-3 flex flex-col gap-2 rounded-[var(--radius-field)] border border-[var(--color-accent)] bg-[var(--color-accent-soft)] px-3 py-2.5">
              <span className="text-xs text-[var(--color-ink-2)]">
                {picked.size} {picked.size === 1 ? 'row' : 'rows'} selected — set them together.
                One occasion keeps one wording; the categories can still differ.
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  value={bulkRemark}
                  onChange={(e) => setBulkRemark(e.target.value)}
                  placeholder="Description for all selected"
                  aria-label="Description for all selected rows"
                  className={cn(inputClass(), 'min-w-0 flex-1 text-xs')}
                />
                <Button
                  size="sm"
                  disabled={bulkRemark.trim() === ''}
                  onClick={() => { applyToPicked({ remarks: bulkRemark.trim() }); setBulkRemark(''); }}
                >
                  Set description
                </Button>
                <div className="flex w-full flex-wrap items-start gap-2">
                  <div className="min-w-0 flex-1 basis-56">
                    <TagInput
                      value={bulkTags}
                      onChange={setBulkTags}
                      suggestions={tagList}
                      compact
                      placeholder="Tag for all selected — e.g. Banglore Trip"
                    />
                  </div>
                  <Button
                    size="sm"
                    disabled={bulkTags.length === 0}
                    onClick={() => { tagPicked(bulkTags); setBulkTags([]); }}
                  >
                    Add tag
                  </Button>
                </div>
                <select
                  value=""
                  aria-label="Set the method for all selected rows"
                  onChange={(e) => e.target.value && applyToPicked({ method: e.target.value })}
                  className={cn(inputClass(), 'w-32 shrink-0 text-xs')}
                >
                  <option value="">Set method…</option>
                  {methods.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
                <select
                  value=""
                  aria-label="Set the category for all selected rows"
                  onChange={(e) => e.target.value && applyToPicked({ category: e.target.value })}
                  className={cn(inputClass(), 'w-36 shrink-0 text-xs')}
                >
                  <option value="">Set category…</option>
                  {categories.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
                {pickedIn > 0 ? (
                  <>
                    <select
                      value=""
                      aria-label="Set the source for the selected money received"
                      onChange={(e) => e.target.value && applyToPicked({ category: e.target.value }, 'in')}
                      className={cn(inputClass(), 'w-36 shrink-0 text-xs')}
                    >
                      <option value="">Set source…</option>
                      {incomeSources.map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                    <select
                      value=""
                      aria-label="Say who the selected money received came back from"
                      onChange={(e) => {
                        const v = e.target.value;
                        if (!v) return;
                        const person = v === '__none__' ? '' : v;
                        setDrafts((d) => (d ?? []).map((r) =>
                          picked.has(r.key) && r.direction === 'in'
                            ? { ...r, person, category: person && !r.category ? 'Credit Return' : r.category }
                            : r));
                      }}
                      className={cn(inputClass(), 'w-40 shrink-0 text-xs')}
                    >
                      <option value="">Repaid by…</option>
                      <option value="__none__">Not a repayment</option>
                      {debtors.map((d) => <option key={d.person} value={d.person}>{d.person}</option>)}
                    </select>
                  </>
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-[var(--color-line)] pt-2.5 text-[11px] text-[var(--color-ink-3)]">
            <SelectionControls sel={sel} total={rows.length} shortcuts />
            {ledger.length > 0 ? (
              <>
                <span aria-hidden="true">&middot;</span>
                <Button size="sm" variant="ghost" onClick={() => setCompare((c) => !c)}>
                  <Columns2 className="h-3.5 w-3.5" aria-hidden="true" />
                  {compare
                    ? 'Hide what is already recorded'
                    : `Show the ${ledger.length} entries already in these days`}
                </Button>
              </>
            ) : null}
          </div>

          {/* One line per entry, grouped by day. Two selects and a description
              on one row need the width, so the grid collapses to two lines on
              a narrow screen rather than the five it used to take. */}
          {groups.map((g) => (
            <section key={g.day}>
              <h3 className="-mx-4 flex items-baseline justify-between gap-3 border-y border-[var(--color-line)] bg-[var(--color-raised)] px-4 py-1.5 sm:-mx-5 sm:px-5">
                <span className="flex items-center gap-2 text-xs font-semibold">
                  {g.items.length > 0 ? (
                    <input
                      type="checkbox"
                      aria-label={`Select every row on ${formatDayShort(g.day)}`}
                      checked={g.items.every((r) => picked.has(r.key))}
                      onChange={(e) => sel.set(g.items.map((r) => r.key), e.target.checked)}
                      className="h-4 w-4 accent-[var(--color-accent)]"
                    />
                  ) : null}
                  {formatDayShort(g.day)}
                  <span className="ml-2 font-normal text-[var(--color-ink-3)]">
                    {g.chosen} of {g.items.length}
                  </span>
                </span>
                {g.total > 0 || g.received > 0 ? (
                  <span className="flex items-baseline gap-2">
                    {g.received > 0 ? <Money value={g.received} size="sm" tone="credit" className="font-semibold" /> : null}
                    {g.total > 0 ? <Money value={g.total} size="sm" tone="debt" className="font-semibold" /> : null}
                  </span>
                ) : (
                  <span className="text-xs text-[var(--color-ink-3)]">nothing to add</span>
                )}
              </h3>

              <div className={cx(compare && 'gap-x-5 sm:grid sm:grid-cols-2')}>
              <ul className="flex min-w-0 flex-col">
                {g.items.map((r) => (
                  <li
                    key={r.key}
                    className={cx(
                      'border-b border-[var(--color-line)] py-1.5 last:border-b-0',
                      picked.has(r.key) && 'bg-[var(--color-accent-soft)]',
                      !r.include && 'opacity-50',
                    )}
                  >
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                      <SelectBox sel={sel} k={r.key} label={`Select ${r.remarks || 'row'} on ${r.day}`} />
                      <input
                        value={r.remarks}
                        onChange={(e) => set(r.key, { remarks: e.target.value })}
                        placeholder="What was it for?"
                        aria-label={`Description for the row on ${r.day}`}
                        className={cn(inputClass(), 'min-w-0 flex-1 basis-40 border-0 bg-transparent px-1 py-1 text-xs')}
                      />
                      {merchantsOn && r.direction === 'out' ? (
                        <input
                          value={r.merchant}
                          onChange={(e) => set(r.key, { merchant: e.target.value })}
                          placeholder="Merchant"
                          maxLength={120}
                          aria-label={`Merchant for the row on ${r.day}`}
                          className={cn(inputClass(), 'min-w-0 flex-1 basis-28 border-0 bg-transparent px-1 py-1 text-xs text-[var(--color-ink-2)]')}
                        />
                      ) : null}
                      {r.tags.map((t) => (
                        <span
                          key={t}
                          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--color-accent-soft)] py-0.5 pl-2 pr-1 text-[10px] font-medium text-[var(--color-accent)]"
                        >
                          {t}
                          <button
                            type="button"
                            aria-label={`Remove the tag ${t}`}
                            onClick={() => untag(r.key, t)}
                            className="grid h-3.5 w-3.5 place-items-center rounded-full hover:bg-[var(--color-accent)] hover:text-white"
                          >
                            <X className="h-2.5 w-2.5" aria-hidden="true" />
                          </button>
                        </span>
                      ))}
                      {/* One group, so the controls wrap TOGETHER onto a second
                          line when the column is halved for the comparison —
                          two tidy lines rather than five stacked ones. */}
                      <span className="flex shrink-0 items-center gap-1">
                      {r.direction === 'in' ? (
                        <span
                          className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[var(--color-pos-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--color-pos)]"
                          title="Money received — saved as income"
                        >
                          <ArrowDownLeft className="h-3 w-3" aria-hidden="true" /> received
                        </span>
                      ) : null}
                      <select
                        value={r.method}
                        onChange={(e) => set(r.key, { method: e.target.value })}
                        aria-label={r.direction === 'in' ? `Account the money on ${r.day} landed in` : `Method for the row on ${r.day}`}
                        className={cn(
                          inputClass(), 'w-[6.5rem] shrink-0 px-1.5 py-1 text-[11px]',
                          !r.method && 'border-[var(--color-warn)]',
                        )}
                      >
                        <option value="">{r.direction === 'in' ? 'Into…' : 'Method…'}</option>
                        {(r.direction === 'in' ? incomeAccounts : methods).map((m) => <option key={m} value={m}>{m}</option>)}
                      </select>
                      <select
                        value={r.category}
                        onChange={(e) => set(r.key, { category: e.target.value })}
                        aria-label={r.direction === 'in' ? `Source of the money on ${r.day}` : `Category for the row on ${r.day}`}
                        className={cn(
                          inputClass(), 'w-[7.5rem] shrink-0 px-1.5 py-1 text-[11px]',
                          r.direction === 'in' && !r.category && 'border-[var(--color-warn)]',
                        )}
                      >
                        <option value="">{r.direction === 'in' ? 'Source…' : 'Unfiled'}</option>
                        {(r.direction === 'in' ? incomeSources : categories).map((c) => <option key={c} value={c}>{c}</option>)}
                      </select>
                      <span className="w-[4.5rem] shrink-0 text-right">
                        <Money value={r.amount} size="sm" tone={r.direction === 'in' ? 'credit' : 'debt'} />
                      </span>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Drop the row on ${r.day}`}
                        onClick={() => {
                          setDrafts((d) => (d ?? []).filter((x) => x.key !== r.key));
                          sel.set([r.key], false);
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                      </span>
                    </div>

                    {r.skip || r.hint ? (
                      <p className="mt-0.5 flex flex-wrap items-center gap-1.5 pl-6 text-[11px] text-[var(--color-ink-3)]">
                        {r.skip ? (
                          <>
                            <span className="font-medium text-[var(--color-ink-2)]">Left out:</span> {r.skip}
                            <button
                              type="button"
                              onClick={() => set(r.key, { include: !r.include })}
                              className="font-medium text-[var(--color-accent)]"
                            >
                              {r.include ? 'Leave it out' : 'Import it anyway'}
                            </button>
                          </>
                        ) : null}
                        {r.hint ? <span>{r.skip ? ' · ' : ''}{r.hint}</span> : null}
                      </p>
                    ) : null}

                    {/* Money received: who it paid back. Picking a person makes it
                        a repayment against their oldest lendings; a part of
                        what they owe is a partial return, and the rest stays
                        owed. */}
                    {r.direction === 'in' ? (
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 pl-6 text-[11px]">
                        <span className="text-[var(--color-ink-3)]">Repaid by</span>
                        <select
                          value={r.person ?? '__auto__'}
                          onChange={(e) => {
                            const v = e.target.value;
                            const person = v === '__auto__' ? null : v === '__none__' ? '' : v;
                            set(r.key, {
                              person,
                              // Naming a debtor makes it a Credit Return unless a source was chosen.
                              category: person && !r.category ? 'Credit Return' : r.category,
                            });
                          }}
                          aria-label={`Who the money on ${r.day} came back from`}
                          className={cn(inputClass(), 'w-auto max-w-[12rem] px-1.5 py-0.5 text-[11px]')}
                        >
                          <option value="__auto__">Not a repayment I know of</option>
                          <option value="__none__">Not a repayment</option>
                          {r.person && !debtors.some((d) => d.person === r.person)
                            ? <option value={r.person}>{r.person}</option> : null}
                          {debtors.map((d) => (
                            <option key={d.person} value={d.person}>{d.person}</option>
                          ))}
                        </select>
                        {r.person ? (() => {
                          const owed = debtors.find((d) => d.person === r.person)?.outstanding ?? 0;
                          const after = owedAfter.get(r.key);
                          return (
                            <span className="text-[var(--color-ink-3)]">
                              owed <Money value={owed} size="sm" />
                              {after === undefined ? null : after > 0.005 ? (
                                <> · <Money value={after} size="sm" /> left after this</>
                              ) : after < -0.005 ? (
                                <span className="text-[var(--color-warn)]"> · <Money value={-after} size="sm" /> more than owed</span>
                              ) : (
                                <span className="text-[var(--color-pos)]"> · fully repaid</span>
                              )}
                            </span>
                          );
                        })() : null}
                      </div>
                    ) : null}

                    {/* What it matched, said out loud rather than hidden in a
                        tooltip — the whole decision rests on this line. */}
                    {r.existing ? (
                      <label className="mt-0.5 flex flex-wrap items-center gap-1.5 pl-6 text-[11px]">
                        <input
                          type="checkbox"
                          checked={r.include}
                          onChange={() => set(r.key, { include: !r.include })}
                          aria-label={`Import the row on ${r.day} anyway`}
                          className="h-3.5 w-3.5 accent-[var(--color-accent)]"
                        />
                        <span className={r.level === 'exact' ? 'text-[var(--color-pos)]' : 'text-[var(--color-warn)]'}>
                          {r.level === 'exact' ? 'Already recorded' : 'Possibly already there'}
                        </span>
                        <span className="text-[var(--color-ink-3)]">
                          as &ldquo;{r.existing.remarks || r.existing.category}&rdquo; on{' '}
                          {r.existing.method}
                          {r.level === 'likely' && r.method && r.existing.method !== r.method
                            ? ` — you pasted ${r.method}`
                            : null}
                        </span>
                      </label>
                    ) : null}
                  </li>
                ))}
                {compare && g.items.length === 0 ? (
                  <li className="py-2 text-[11px] text-[var(--color-ink-3)]">
                    Nothing pasted for this day.
                  </li>
                ) : null}
              </ul>

              {/* ---- The same day, as the ledger already has it ---------- */}
              {compare ? (
                <div className="mt-1 min-w-0 border-t border-dashed border-[var(--color-line)] pt-1 sm:mt-0 sm:border-t-0 sm:border-l sm:border-solid sm:pl-5 sm:pt-0">
                  <span className="flex items-baseline justify-between gap-2 py-1 text-[11px] font-medium uppercase tracking-wide text-[var(--color-ink-3)]">
                    Already recorded
                    {g.recorded > 0 ? <Money value={g.recorded} size="sm" tone="muted" /> : null}
                  </span>
                  {g.mine.length === 0 ? (
                    <p className="py-1 text-[11px] text-[var(--color-ink-3)]">
                      Nothing on this day yet.
                    </p>
                  ) : (
                    <ul className="flex flex-col">
                      {g.mine.map((t) => (
                        <li
                          key={t.id}
                          className="flex items-center gap-2 border-b border-[var(--color-line)] py-1.5 text-[11px] last:border-b-0"
                        >
                          {/* A tick means a pasted row claimed this one, so the
                              two lists line up and nothing is being counted
                              twice. No tick means the ledger has an expense the
                              paste never mentioned — cash, usually. */}
                          {claimed.has(t.id) ? (
                            <Check className="h-3.5 w-3.5 shrink-0 text-[var(--color-pos)]" aria-label="matched by a pasted row" />
                          ) : (
                            <span className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          )}
                          <span className="min-w-0 flex-1 truncate">
                            {t.remarks || <span className="text-[var(--color-ink-3)]">no description</span>}
                          </span>
                          <span className="shrink-0 text-[var(--color-ink-3)]">
                            {t.method}{t.category ? ` · ${t.category}` : ''}
                          </span>
                          <span className="w-20 shrink-0 text-right">
                            <Money value={t.amount} size="sm" tone="muted" />
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : null}
              </div>
            </section>
          ))}

          <p className="mt-3 border-t border-[var(--color-line)] pt-2.5 text-[11px] text-[var(--color-ink-3)]">
            Each row is saved under a key made from its own date, amount and wording, so pressing
            Import twice cannot double the batch — a repeat resolves to the row already there and
            is reported as such. Entries are timed at noon, which keeps them off the boundary
            between two statements. The server checks the date against its own clock, not this
            device&rsquo;s. Server time is {serverNow.slice(0, 16).replace('T', ' ')}.
          </p>
        </Panel>
      )}
    </>
  );
}
