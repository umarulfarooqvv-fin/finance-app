'use client';

import { joinTags } from '@/lib/user-tags';
import { TagInput } from '@/components/entry/tag-input';
import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { Camera, Loader2, LocateFixed, MapPin, X } from 'lucide-react';
import { captureSrc, SafeImage } from '@/components/capture-image';
import type { FieldErrors } from '@/lib/action-result';
import { ALL_CATEGORIES, ALL_METHODS, isCard } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field, inputClass } from '@/components/ui/field';
import { useToast } from '@/components/ui/toast';
import { VoiceInput } from '@/components/entry/voice-input';
import { RemarkSearch } from '@/components/entry/remark-search';
import { AmountField, amountToSubmit } from '@/components/entry/amount-field';
import { PairHints } from '@/components/entry/pair-hints';
import type { EntryPair } from '@/lib/entry-hints';
import type { RemarkSuggestion } from '@/app/api/remarks/route';
import { foldForSearch } from '@/lib/search-text';
import { createTransactionAction, setPlaceAction, updateTransactionAction } from './actions';
import { addCategoryRuleAction } from './draft-actions';
import { ruleWords } from '@/lib/category-rules';
import { sameMerchant, type MerchantUse } from '@/lib/merchant';
import { PICKABLE_CATEGORIES } from '@/lib/payee-hint';
import { formatPlace, mapsUrl, type Place } from '@/lib/place';
import { PlaceAddress, usePlaceName } from '@/components/place-name';
import { detachPhotoAction } from '@/app/inbox/actions';

/* ===========================================================================
   The entry form — add and edit.

   Three things this is built to get right:

   1. NO DOUBLE ENTRY. A fresh idempotency key is minted once per dialog
      opening, not per submit. Pressing Save twice sends the same key, so the
      server resolves both to one row. The disabled button is the courtesy;
      the key is the guarantee.

   2. NO OPTIMISTIC MONEY. The row is not shown as saved until the server
      confirms. Optimism is fine for a toggle that can be reverted, but a
      balance that briefly shows a transaction which then failed to save is
      worse than a spinner.

   3. ERRORS LAND ON THE FIELD THAT CAUSED THEM. The server returns field-level
      errors and they are rendered next to their inputs, so "that is not a real
      date" appears under the date rather than as a banner.
   =========================================================================== */

export type EditableTransaction = {
  id: string;
  ts: string;
  amount: number;
  method: string;
  category: string;
  /** The words only — tags travel separately and are joined back on save. */
  remarks: string;
  /** Required: an edit that forgot them would save the entry without its tags. */
  tags: string[];
  /** Who was paid, '' when not known. */
  merchant?: string;
  /** Where it was spent, when known. */
  place?: Place | null;
  /** Where the entry came from — 'photo' offers to remember its category for the name. */
  source?: string;
};

/** Entries the app made by itself — the ones a rule for the name applies to. */
const AUTO = ['photo', 'sms', 'statement'];

type ExistingPhoto = { id: string; bytes: number };

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Absent = create. Present = edit that row. */
  editing?: EditableTransaction | null;
  /** IST "now", supplied by the server so a wrong device clock cannot date an entry. */
  defaultTs: string;
  /**
   * A part-filled create, from somewhere that already knows some of the answer
   * — reconciling a statement knows the date, the amount and the card.
   *
   * It is a DRAFT, not a save: it lands in the fields and waits to be read.
   * A field it leaves out stays empty, so the form goes on refusing to submit
   * until a person supplies it. That is what keeps a suggested category a
   * suggestion.
   */
  draft?: Partial<Omit<EditableTransaction, 'id'>> | null;
  /** The saved row's id, when a create produced one. The capture inbox uses
      it to link a photo to the entry it became — and `linkPhoto` says whether
      the person kept that photo on the form or took it off. */
  onSaved?: (id?: string, opts?: { linkPhoto: boolean }) => void;
  /**
   * A photo already in the capture inbox that this entry is being made FROM.
   *
   * Shown in the photo field so the receipt is visibly part of the entry, not
   * a thing that happens behind the form. It is not uploaded again — it is
   * already stored — and it is linked only once the entry saves, by the
   * caller. Taking it off the form leaves it in the inbox.
   */
  pendingPhoto?: ExistingPhoto | null;
  /** One line above the fields saying where their values came from. */
  note?: string | null;
  /** Where a create made from a photo was spent — the photo's place. */
  place?: Place | null;
};

const blank = (ts: string) => ({
  amount: '', method: '', category: '', remarks: '', merchant: '', ts, tags: [] as string[],
});

/** A draft's set fields, as form strings. Nulls and undefineds are dropped so
    they cannot overwrite a blank with `undefined` and break the inputs. */
function clean(draft: Props['draft']): Partial<ReturnType<typeof blank>> {
  if (!draft) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(draft)) {
    if (k === 'tags') continue;
    if (v !== null && v !== undefined && v !== '') out[k] = String(v);
  }
  return draft.tags?.length ? { ...out, tags: [...draft.tags] } : out;
}

export function TransactionDialog({
  open, onOpenChange, editing, defaultTs, draft, onSaved, pendingPhoto, note, place: givenPlace,
}: Props) {
  const { notify } = useToast();
  const [pending, startTransition] = useTransition();
  const [errors, setErrors] = useState<FieldErrors>({});
  const [form, setForm] = useState(() => blank(defaultTs));

  /* Fields the voice parser was unsure about. Highlighted rather than
     silently accepted: a misheard payment method moves debt onto the wrong
     card, which is the hardest error to spot weeks later. */
  const [uncertain, setUncertain] = useState<string[]>([]);
  /* "Always" — for an entry from a photo: remember this category (and, only
     if ticked too, this remark) for every payment to the name it came with. */
  const [alwaysCategory, setAlwaysCategory] = useState(false);
  const [alwaysRemark, setAlwaysRemark] = useState(false);
  const [heardAs, setHeardAs] = useState<string | null>(null);
  const [parsing, setParsing] = useState(false);

  // One key per opening of the dialog. Re-submitting after a network error
  // reuses it, so a request that actually succeeded cannot become two rows.
  const [clientKey, setClientKey] = useState(() => crypto.randomUUID());

  /* A photo is optional and attached AFTER the entry itself saves — never
     before. There is no transaction id to attach it to until the save
     resolves, and uploading first would leave an orphaned image if the entry
     then failed validation or the dialog was cancelled. */
  const [photo, setPhoto] = useState<File | null>(null);
  const [photoPreview, setPhotoPreview] = useState<string | null>(null);
  const [existingPhoto, setExistingPhoto] = useState<ExistingPhoto | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);
  /** Whether the inbox photo stays on this entry. Reset on every opening. */
  const [keepPending, setKeepPending] = useState(true);
  const photoInputRef = useRef<HTMLInputElement>(null);

  /* Where it was spent. A plain new entry asks the browser for where the
     phone is NOW — the usual case is typing it at the till. Anything made
     from somewhere else (a photo, a statement, a voice note) happened
     elsewhere, so it takes the place it came with or none, and the button is
     there for the rest. Saved after the entry, like a photo. */
  const [place, setPlace] = useState<Place | null>(null);
  const [placeTouched, setPlaceTouched] = useState(false);
  const [locating, setLocating] = useState(false);
  const [placeError, setPlaceError] = useState<string | null>(null);
  // Named while the form is open, so the place is confirmed BEFORE the save.
  const { name: placeName, looking: placeLooking } = usePlaceName(place);
  const latestPlace = useRef(givenPlace);
  latestPlace.current = givenPlace;

  function locate(auto: boolean) {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      if (!auto) setPlaceError('This browser cannot share a location.');
      return;
    }
    setLocating(true);
    setPlaceError(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocating(false);
        setPlace({
          lat: Math.round(pos.coords.latitude * 1e6) / 1e6,
          lon: Math.round(pos.coords.longitude * 1e6) / 1e6,
        });
        setPlaceTouched(true);
      },
      (err) => {
        setLocating(false);
        // Quiet when it was not asked for; a refusal is the person's answer.
        if (!auto) {
          setPlaceError(err.code === err.PERMISSION_DENIED
            ? 'Location is off for this site — allow it in the browser settings.'
            : 'Could not find where you are. Try again outside, or leave it empty.');
        }
      },
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000 },
    );
  }

  /* The history, fetched once per opening and shared by the two things that
     need it: the method/category hints and the remarks search. */
  /* Whether the remarks suggestion list is up. Escape belongs to whichever
     of the two is on top, and only the dialog can arbitrate — Radix decides
     in the capture phase, before anything inside it is consulted. */
  const [listOpen, setListOpen] = useState(false);
  const [pairs, setPairs] = useState<EntryPair[]>([]);
  const [history, setHistory] = useState<RemarkSuggestion[] | null>(null);
  const [tagList, setTagList] = useState<string[]>([]);
  /** Merchants used before. Null = not loaded, or no such column yet: the field stays hidden. */
  const [merchants, setMerchants] = useState<MerchantUse[] | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    void fetch('/api/remarks')
      .then((r) => r.json())
      .then((j: { ok: boolean; suggestions?: RemarkSuggestion[]; pairs?: EntryPair[]; tags?: string[]; merchants?: MerchantUse[] | null }) => {
        if (!live || !j.ok) return;
        setPairs(j.pairs ?? []);
        setHistory(j.suggestions ?? []);
        setTagList(j.tags ?? []);
        setMerchants(j.merchants ?? null);
      })
      .catch(() => {
        // Hints are a convenience. Losing them must not break the form, so a
        // failure leaves the dropdowns exactly as they were before.
        if (live) { setPairs([]); setHistory([]); }
      });
    return () => { live = false; };
  }, [open]);

  /* What this exact wording has been filed as before, when it has. Evidence
     beats popularity: "Breakfast" is Fi/Food whatever the overall ranking
     says, and a remark never used before gets no opinion at all. */
  const remarkPair = useMemo(() => {
    const q = foldForSearch(form.remarks);
    if (q.length < 2 || !history) return null;
    const hit = history.find((h) => foldForSearch(h.remarks) === q);
    return hit
      ? { method: hit.method, category: hit.category, weight: 0, count: hit.used, lastOn: hit.last }
      : null;
  }, [form.remarks, history]);

  /* The same, for a merchant paid before. The wording is the closer evidence
     when both are known. */
  const merchantPair = useMemo(() => {
    const hit = form.merchant.trim() ? merchants?.find((m) => sameMerchant(m.name, form.merchant)) : undefined;
    return hit?.method && hit.category
      ? { method: hit.method, category: hit.category, weight: 0, count: hit.used, lastOn: hit.last.slice(0, 10) }
      : null;
  }, [form.merchant, merchants]);

  const shownPairs = remarkPair ? [remarkPair] : merchantPair ? [merchantPair] : pairs;

  /* The draft is read through a ref, and `draft` is deliberately NOT a
     dependency of the effect below. A caller passing an inline object literal
     — which is the natural way to write one — would otherwise hand over a new
     identity on every render, and the form would reset itself under the
     fingers of whoever was typing into it. The draft only ever matters at the
     moment the dialog opens, which `open` already captures. */
  const latestDraft = useRef(draft);
  latestDraft.current = draft;

  useEffect(() => {
    if (!open) return;
    setErrors({});
    setUncertain([]);
    setAlwaysCategory(false);
    setAlwaysRemark(false);
    setHeardAs(null);
    setClientKey(crypto.randomUUID());
    setForm(
      editing
        ? {
            amount: String(editing.amount),
            method: editing.method,
            category: editing.category,
            remarks: editing.remarks,
            merchant: editing.merchant ?? '',
            ts: editing.ts,
            tags: editing.tags,
          }
        : { ...blank(defaultTs), ...clean(latestDraft.current) },
    );
    setPhoto(null);
    setPhotoPreview(null);
    setExistingPhoto(null);
    setKeepPending(true);
    setZoomOpen(false);
    if (photoInputRef.current) photoInputRef.current.value = '';
    const start = editing ? (editing.place ?? null) : (latestPlace.current ?? null);
    setPlace(start);
    // A photo's place is new to the entry, so it is saved like a touched one.
    setPlaceTouched(!editing && start !== null);
    setPlaceError(null);
    setLocating(false);
    if (!editing && !start && !latestDraft.current && !pendingPhoto) locate(true);
  }, [open, editing, defaultTs]);

  /* The inbox photo, while it is still on the form. Only a create can carry
     one, and a photo the person picked themselves replaces it. */
  const inboxPhoto = !editing && keepPending && !photo ? (pendingPhoto ?? null) : null;

  /* Editing an entry that already has a photo shows it rather than offering
     to attach a second one over it — the picker only appears once there is
     none. A create never has one yet, so this only runs for edits. */
  useEffect(() => {
    if (!open || !editing) return;
    let live = true;
    void fetch(`/api/capture/for/${editing.id}`)
      .then((r) => r.json())
      .then((j: { ok: boolean; capture?: ExistingPhoto | null }) => {
        if (live && j.ok) setExistingPhoto(j.capture ?? null);
      })
      .catch(() => {
        // A photo that fails to load is not worth interrupting the form for.
      });
    return () => { live = false; };
  }, [open, editing]);

  // Revoke the preview URL when it is replaced or the dialog closes, so a
  // long session does not accumulate blob URLs for photos long since chosen
  // and forgotten.
  useEffect(() => () => { if (photoPreview) URL.revokeObjectURL(photoPreview); }, [photoPreview]);

  function pickPhoto(file: File | null) {
    setPhotoPreview((prev) => { if (prev) URL.revokeObjectURL(prev); return file ? URL.createObjectURL(file) : null; });
    setPhoto(file);
    setZoomOpen(false);
  }

  function removeExistingPhoto() {
    if (!existingPhoto) return;
    const id = existingPhoto.id;
    setPhotoBusy(true);
    startTransition(async () => {
      const result = await detachPhotoAction({ id });
      setPhotoBusy(false);
      if (!result.ok) { notify('error', result.error); return; }
      setExistingPhoto(null);
      setZoomOpen(false);
      notify('success', 'Photo removed.');
    });
  }

  /* Uploaded only after the entry itself is safely saved — see the state
     comment above. A failure here is told to the person but never rolls back
     the entry, which is already sitting in the ledger by this point. */
  async function attachPhoto(transactionId: string) {
    if (!photo) return;
    const body = new FormData();
    body.set('file', photo);
    body.set('transactionId', transactionId);
    body.set('ts', form.ts.length === 19 ? form.ts : `${form.ts}:00`);
    try {
      const res = await fetch('/api/capture/attach', { method: 'POST', body });
      const json = (await res.json()) as { ok: boolean; error?: string };
      if (!json.ok) notify('error', `Entry saved, but the photo did not attach: ${json.error}`);
    } catch {
      notify('error', 'Entry saved, but the photo did not attach — check your connection.');
    }
  }

  /* After the entry saves, never before — and a failure says so without
     touching the entry, which is already in the ledger. */
  async function savePlace(transactionId: string) {
    // The name looked up while the form was open is saved with it.
    const named = place && !place.label && placeName ? { ...place, label: placeName } : place;
    const result = await setPlaceAction({ id: transactionId, place: named });
    if (!result.ok) notify('error', `Entry saved, but not its location: ${result.error}`);
  }

  const set = (k: keyof typeof form) => (v: string) => {
    setForm((f) => ({ ...f, [k]: v }));
    // Touching a field is the user vouching for it, so the warning goes.
    setUncertain((u) => u.filter((x) => x !== k));
  };

  /* A transcript becomes a DRAFT, never a row. Fields the parser could not
     determine are left blank rather than guessed, so the form still refuses
     to submit until they are filled in. */
  async function handleTranscript(transcript: string) {
    setParsing(true);
    setHeardAs(null);
    try {
      const res = await fetch('/api/parse-entry', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ transcript }),
      });
      const json = (await res.json()) as
        | { ok: true; draft: { amount: string | null; method: string | null; category: string | null; remarks: string; uncertain: string[]; source: string } }
        | { ok: false; error: string };

      if (!json.ok) { notify('error', json.error); return; }

      const d = json.draft;
      setForm((f) => ({
        ...f,
        amount: d.amount ?? f.amount,
        method: d.method ?? f.method,
        category: d.category ?? f.category,
        remarks: d.remarks || f.remarks,
      }));
      setUncertain(d.uncertain);
      setHeardAs(`${transcript} — read by the ${d.source}`);

      if (d.uncertain.length) {
        notify('error', `Check the highlighted ${d.uncertain.join(' and ')} before saving.`);
      }
    } catch {
      notify('error', 'Could not parse that. Type the entry instead.');
    } finally {
      setParsing(false);
    }
  }

  const flagged = (field: string) => (uncertain.includes(field) ? 'Heard, but not certain — please check.' : undefined);

  // Paying a card bill reads differently from spending on one, so the form
  // says which it is rather than leaving the user to infer it.
  const meaning = useMemo(() => {
    const { method, category } = form;
    if (!method || !category) return null;
    if (isCard(category)) return `Paying the ${category} bill from ${method}.`;
    if (category === 'Credit Given') return `Lending money, paid by ${method}.`;
    if (isCard(method)) return `Spending on ${method} — this adds to that card's balance.`;
    return `Spending from ${method}.`;
  }, [form]);

  /* The name a payment screen showed, as the entry was opened — what a rule
     looks for. Only for entries the app made itself: rules apply to those. */
  const ruleName = editing && AUTO.includes(editing.source ?? '')
    ? editing.merchant || ruleWords(editing.remarks) : '';

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setErrors({});

    /* The box may hold "450+230+120"; the ledger stores 800. Converted once,
       here, so both the create and the edit path send the same thing and
       neither can drift into saving an expression as text. */
    /* Tags are stored inside the remarks, as "[Banglore Trip]" — see
       lib/user-tags. Joined here, once, for the create and the edit alike. */
    const { tags, merchant, ...fields } = form;
    /* An edit mentions the merchant only when it changed: left out, the server
       leaves it alone — and before migration 004 there is nowhere to put it. */
    const named = merchant.trim() !== (editing?.merchant ?? '').trim() ? { merchant: merchant.trim() } : {};
    const payload = {
      ...named, ...fields, amount: amountToSubmit(form.amount), remarks: joinTags(form.remarks, tags) };

    startTransition(async () => {
      let savedId: string | undefined;

      // Kept as two branches rather than one ternary: only a create can come
      // back reporting that it resolved to an existing row, and the compiler
      // should enforce that rather than the reader remembering it.
      if (editing) {
        const result = await updateTransactionAction({ ...payload, id: editing.id });
        if (!result.ok) {
          if (result.fieldErrors) setErrors(result.fieldErrors);
          notify('error', result.error);
          return;
        }
        notify('success', 'Entry updated.');
        if (ruleName && (alwaysCategory || alwaysRemark) && PICKABLE_CATEGORIES.includes(form.category)) {
          // Saved after the entry, never at its expense: a rule that fails is said, the entry stands.
          const rule = await addCategoryRuleAction({
            words: ruleName,
            category: form.category,
            ...(alwaysRemark && form.remarks.trim() ? { description: form.remarks.trim() } : {}),
          });
          if (!rule.ok) notify('error', `Saved, but not remembered: ${rule.error}`);
          else {
            const others = rule.data.filled;
            notify('success', `Every “${ruleName}” will be ${form.category}${alwaysRemark ? `, called “${form.remarks.trim()}”` : ''}${others ? ` · ${others} more filled` : ''}.`);
          }
        }
        if (photo) await attachPhoto(editing.id);
        if (placeTouched) await savePlace(editing.id);
      } else {
        const result = await createTransactionAction({ ...payload, clientKey });
        if (!result.ok) {
          if (result.fieldErrors) setErrors(result.fieldErrors);
          notify('error', result.error);
          return;
        }
        // A retry that landed on a row already written says so plainly,
        // rather than implying a second entry was created.
        notify(
          'success',
          result.data.duplicate ? 'Already saved — no duplicate was created.' : 'Entry saved.',
        );
        savedId = result.data.id;
        if (photo && savedId) await attachPhoto(savedId);
        if (place && savedId) await savePlace(savedId);
      }

      onOpenChange(false);
      onSaved?.(savedId, { linkPhoto: inboxPhoto !== null });
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={editing ? 'Edit entry' : 'New entry'}
      onEscapeKeyDown={(e) => {
        // The suggestion list closes itself; the entry behind it survives.
        if (listOpen) e.preventDefault();
      }}
      description={
        editing
          ? 'Changing an entry clears its verified tick — it is no longer the row you reconciled.'
          : undefined
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-3.5" noValidate>
        {!editing ? (
          <VoiceInput onTranscript={handleTranscript} parsing={parsing} disabled={pending} />
        ) : null}

        {heardAs ? (
          <p className="rounded-[var(--radius-field)] border border-[var(--color-accent)] bg-[var(--color-accent-soft)] px-3 py-2 text-[11px] text-[var(--color-ink-2)]">
            Heard: {heardAs}
          </p>
        ) : null}

        {note && !editing ? (
          <p className="rounded-[var(--radius-field)] border border-[var(--color-accent)] bg-[var(--color-accent-soft)] px-3 py-2 text-[11px] text-[var(--color-ink-2)]">
            {note}
          </p>
        ) : null}

        <Field
          label="Amount"
          htmlFor="amount"
          error={errors['amount'] ?? flagged('amount')}
          hint="Rupees, to the paisa — or a sum like 450+230"
        >
          <AmountField
            value={form.amount}
            onChange={set('amount')}
            error={errors['amount']}
            autoFocus
          />
        </Field>

        <div className="grid grid-cols-2 gap-3">
          <Field label="Paid from" htmlFor="method" error={errors['method'] ?? flagged('method')}>
            <select
              id="method"
              name="method"
              value={form.method}
              onChange={(e) => set('method')(e.target.value)}
              aria-invalid={Boolean(errors['method'])}
              className={inputClass(errors['method'])}
            >
              <option value="">Choose…</option>
              {ALL_METHODS.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </Field>

          <Field label="Category" htmlFor="category" error={errors['category'] ?? flagged('category')}>
            <select
              id="category"
              name="category"
              value={form.category}
              onChange={(e) => set('category')(e.target.value)}
              aria-invalid={Boolean(errors['category'])}
              className={inputClass(errors['category'])}
            >
              <option value="">Choose…</option>
              {ALL_CATEGORIES.map((c) => (
                <option key={c} value={c}>{isCard(c) ? `${c} (bill payment)` : c}</option>
              ))}
            </select>
            {ruleName && PICKABLE_CATEGORIES.includes(form.category) ? (
              <label className="mt-1 flex cursor-pointer items-start gap-1.5 text-[11px] text-[var(--color-ink-2)]">
                <input type="checkbox" checked={alwaysCategory} onChange={(e) => setAlwaysCategory(e.target.checked)}
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--color-accent)]" />
                <span>Always {form.category} for “{ruleName}”</span>
              </label>
            ) : null}
          </Field>
        </div>

        <PairHints
          pairs={shownPairs}
          method={form.method}
          category={form.category}
          note={remarkPair ? `\u201c${form.remarks.trim()}\u201d is usually` : merchantPair ? `\u201c${form.merchant.trim()}\u201d was last` : undefined}
          onPick={({ method, category }) => {
            setForm((f) => ({ ...f, method, category }));
            setUncertain((u) => u.filter((x) => x !== 'method' && x !== 'category'));
          }}
        />

        {meaning ? (
          <p className="rounded-[var(--radius-field)] bg-[var(--color-raised)] px-3 py-2 text-[11px] text-[var(--color-ink-2)]">
            {meaning}
          </p>
        ) : null}

        <Field label="Date and time" htmlFor="ts" error={errors['ts']}>
          <input
            id="ts"
            name="ts"
            type="datetime-local"
            step="1"
            value={form.ts}
            onChange={(e) => set('ts')(e.target.value.length === 16 ? `${e.target.value}:00` : e.target.value)}
            aria-invalid={Boolean(errors['ts'])}
            className={inputClass(errors['ts'])}
          />
        </Field>

        <Field
          label="Remarks"
          htmlFor="remarks"
          error={errors['remarks']}
          hint="Optional — search what you have used before"
        >
          <RemarkSearch
            id="remarks"
            value={form.remarks}
            error={errors['remarks']}
            onChange={set('remarks')}
            history={history}
            onListOpenChange={setListOpen}
            /* A picked remark brings its category, but ONLY into an empty
               field. A category already chosen — by hand, by the voice parser,
               or by the statement draft this dialog was opened from — is an
               answer someone gave; a past entry's filing is a suggestion, and
               a suggestion does not overwrite an answer. */
            onPick={({ remarks, category }) => {
              setForm((f) => ({ ...f, remarks, category: f.category || category }));
              // Picking is vouching, the same as typing into the field.
              setUncertain((u) => u.filter((x) => x !== 'remarks' && x !== 'category'));
            }}
          />
          {ruleName && PICKABLE_CATEGORIES.includes(form.category) && form.remarks.trim() && form.remarks.trim() !== editing?.remarks.trim() ? (
            <label className="mt-1 flex cursor-pointer items-start gap-1.5 text-[11px] text-[var(--color-ink-2)]">
              <input type="checkbox" checked={alwaysRemark} onChange={(e) => setAlwaysRemark(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--color-accent)]" />
              <span>
                Always call payments to “{ruleName}” this
                {alwaysRemark ? <span className="text-[var(--color-ink-3)]"> — and file them under {form.category}</span> : <span className="text-[var(--color-ink-3)]"> — leave it off for this entry only</span>}
              </span>
            </label>
          ) : null}
        </Field>

        {merchants ? (
          <Field
            label="Merchant"
            htmlFor="merchant"
            error={errors['merchant']}
            hint="Optional — the shop or person who was paid"
          >
            <input
              id="merchant"
              name="merchant"
              value={form.merchant}
              onChange={(e) => set('merchant')(e.target.value)}
              list="merchant-names"
              maxLength={120}
              autoComplete="off"
              aria-invalid={Boolean(errors['merchant'])}
              className={inputClass(errors['merchant'])}
            />
            <datalist id="merchant-names">
              {merchants.map((m) => <option key={m.name} value={m.name} />)}
            </datalist>
          </Field>
        ) : null}

        <Field
          label="Tags"
          htmlFor="tags"
          hint="Optional — an occasion this belongs to, like a trip. Reuse one, or type a new name."
        >
          <TagInput
            id="tags"
            value={form.tags}
            onChange={(tags) => setForm((f) => ({ ...f, tags }))}
            suggestions={tagList}
          />
        </Field>

        <Field label="Photo" htmlFor="photo" hint="Optional — a picture of the bill or receipt">
          {existingPhoto ? (
            <div className="flex items-center gap-3 rounded-[var(--radius-field)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-2">
              {/* A plain <img>, not next/image: the bytes come from a
                  session-guarded route, not an origin the optimiser knows. */}
              <button
                type="button"
                onClick={() => setZoomOpen(true)}
                aria-label="View the attached photo full size"
                className="shrink-0"
              >
                <SafeImage
                  src={captureSrc(existingPhoto.id)}
                  className="h-14 w-14 rounded-[var(--radius-field)] object-cover"
                />
              </button>
              <span className="min-w-0 flex-1 text-xs text-[var(--color-ink-3)]">
                Attached &middot; {Math.max(1, Math.round(existingPhoto.bytes / 1024))} KB
              </span>
              <Button
                type="button" variant="ghost" size="icon" disabled={photoBusy}
                onClick={removeExistingPhoto}
                aria-label="Remove the attached photo"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </div>
          ) : inboxPhoto ? (
            <div className="flex items-center gap-3 rounded-[var(--radius-field)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-2">
              <button
                type="button"
                onClick={() => setZoomOpen(true)}
                aria-label="View the inbox photo full size"
                className="shrink-0"
              >
                <SafeImage
                  src={captureSrc(inboxPhoto.id)}
                  className="h-14 w-14 rounded-[var(--radius-field)] object-cover"
                />
              </button>
              <span className="min-w-0 flex-1 text-xs text-[var(--color-ink-3)]">
                From your Inbox &middot; {Math.max(1, Math.round(inboxPhoto.bytes / 1024))} KB
                <span className="block text-[10px]">Attached when you add the entry</span>
              </span>
              <Button
                type="button" variant="ghost" size="icon"
                onClick={() => { setKeepPending(false); setZoomOpen(false); }}
                aria-label="Do not attach the inbox photo"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </div>
          ) : photoPreview ? (
            <div className="flex items-center gap-3 rounded-[var(--radius-field)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-2">
              <button
                type="button"
                onClick={() => setZoomOpen(true)}
                aria-label="View the chosen photo full size"
                className="shrink-0"
              >
                <SafeImage
                  src={photoPreview}
                  className="h-14 w-14 rounded-[var(--radius-field)] object-cover"
                />
              </button>
              <span className="min-w-0 flex-1 truncate text-xs text-[var(--color-ink-3)]">
                {photo?.name}
              </span>
              <Button
                type="button" variant="ghost" size="icon"
                onClick={() => pickPhoto(null)}
                aria-label="Remove the chosen photo"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </div>
          ) : (
            <>
              <input
                ref={photoInputRef}
                id="photo"
                type="file"
                accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
                // capture hints a phone to open the camera directly, but still
                // lets Choose from Library replace it — this is a hint, not a
                // restriction to the camera.
                capture="environment"
                className="hidden"
                onChange={(e) => pickPhoto(e.target.files?.[0] ?? null)}
              />
              <Button
                type="button" variant="secondary" size="sm"
                onClick={() => photoInputRef.current?.click()}
              >
                <Camera className="h-3.5 w-3.5" aria-hidden="true" />
                Add a photo
              </Button>
            </>
          )}
        </Field>

        <Field
          label="Location"
          htmlFor="place"
          hint={place ? undefined : 'Optional — where the money was spent'}
          error={placeError ?? errors['place']}
        >
          {place ? (
            <div className="flex items-center gap-2">
              <a
                href={mapsUrl(place)}
                target="_blank"
                rel="noopener noreferrer"
                className="flex min-w-0 flex-1 items-start gap-1.5 text-sm text-[var(--color-ink-2)] hover:text-[var(--color-accent)]"
              >
                <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-accent)]" aria-hidden="true" />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="sensitive truncate">
                    {placeName ?? (placeLooking ? 'Finding the place…' : formatPlace(place))}
                  </span>
                  <PlaceAddress place={place} />
                  <span className="sensitive num text-[11px] text-[var(--color-accent)]">
                    {place.lat.toFixed(4)}, {place.lon.toFixed(4)} · open in Google Maps
                  </span>
                </span>
              </a>
              <Button
                type="button" variant="ghost" size="sm"
                onClick={() => { setPlace(null); setPlaceTouched(true); }}
                aria-label="Remove the location"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </div>
          ) : (
            <Button id="place" type="button" variant="secondary" size="sm" onClick={() => locate(false)} disabled={locating}>
              {locating
                ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                : <LocateFixed className="h-3.5 w-3.5" aria-hidden="true" />}
              {locating ? 'Finding you…' : 'Use where I am now'}
            </Button>
          )}
          {place && !placeName && !placeLooking ? (
            <p className="mt-1 text-[11px] text-[var(--color-ink-3)]">No name found for this spot — the map link shows where it is.</p>
          ) : null}
        </Field>

        {/* Full size, because the amount on a receipt is unreadable at
            thumbnail size — same viewer the transaction list and the capture
            inbox use. Rendered above the dialog's own overlay via z-index,
            since it is content WITHIN this dialog. */}
        {zoomOpen && (existingPhoto || inboxPhoto || photoPreview) ? (
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-4"
            role="dialog"
            aria-modal="true"
            aria-label="Photo"
            onClick={() => setZoomOpen(false)}
          >
            <SafeImage
              src={
                existingPhoto ? captureSrc(existingPhoto.id)
                  : inboxPhoto ? captureSrc(inboxPhoto.id)
                    : (photoPreview ?? '')
              }
              className="max-h-full max-w-full rounded-[var(--radius-card)] object-contain"
            />
            <button
              type="button"
              onClick={() => setZoomOpen(false)}
              aria-label="Close"
              className="absolute right-4 top-4 rounded-full bg-black/60 p-2 text-white"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
        ) : null}

        <div className="mt-2 flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={pending}>
            Cancel
          </Button>
          <Button type="submit" pending={pending}>
            {pending ? 'Saving…' : editing ? 'Save changes' : 'Add entry'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
