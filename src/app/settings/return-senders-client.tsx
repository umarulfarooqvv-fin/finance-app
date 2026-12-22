'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Plus, Trash2 } from 'lucide-react';
import type { ReturnSender } from '@/lib/return-senders';
import { Button } from '@/components/ui/button';
import { inputClass } from '@/components/ui/field';
import { cn } from '@/lib/cn';
import { useToast } from '@/components/ui/toast';
import { saveReturnSendersAction } from './actions';

/* "Money from this name is a Credit Return from this person" (lib/return-senders).
   Edited as a whole list and saved in one go, like the category rules. */

type Line = ReturnSender & { id: string };

export function ReturnSenderSettings({ senders, people }: { senders: ReturnSender[]; people: string[] }) {
  const router = useRouter();
  const { notify } = useToast();
  const [pending, startTransition] = useTransition();
  const [lines, setLines] = useState<Line[]>(senders.map((s, i) => ({ ...s, id: `s${i}` })));

  const set = (id: string, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.id === id ? { ...l, ...patch } : l)));

  function save() {
    const out = lines.map(({ words, person }) => ({ words: words.trim(), person: person.trim() })).filter((l) => l.words);
    startTransition(async () => {
      const result = await saveReturnSendersAction({ senders: out });
      if (!result.ok) { notify('error', result.error); return; }
      const { saved, recorded } = result.data;
      notify('success', `${saved} ${saved === 1 ? 'name' : 'names'} saved${recorded ? ` · ${recorded} waiting ${recorded === 1 ? 'payment' : 'payments'} recorded` : ''}.`);
      router.refresh();
    });
  }

  return (
    <>
      {lines.length === 0 ? (
        <p className="py-2 text-xs text-[var(--color-ink-3)]">Nobody yet. Add someone here, or tick &ldquo;Always&rdquo; when money comes in.</p>
      ) : null}
      <datalist id="ledger-people">{people.map((p) => <option key={p} value={p} />)}</datalist>
      <ul className="flex flex-col">
        {lines.map((l) => (
          <li key={l.id} className="flex flex-wrap items-center gap-2 border-b border-[var(--color-line)] py-2 last:border-b-0">
            <input
              value={l.words}
              onChange={(e) => set(l.id, { words: e.target.value })}
              placeholder="friend@okaxis, or the full name"
              aria-label="Name or UPI id the bank prints"
              className={cn(inputClass(), 'min-w-0 flex-1 basis-40 text-xs')}
            />
            <span className="shrink-0 text-xs text-[var(--color-ink-3)]">&rarr;</span>
            <input
              value={l.person}
              onChange={(e) => set(l.id, { person: e.target.value })}
              list="ledger-people"
              maxLength={80}
              placeholder="Never record"
              aria-label={`Person for ${l.words || 'this name'}`}
              className={cn(inputClass(), 'w-40 shrink-0 text-xs')}
            />
            <Button
              variant="ghost" size="icon"
              aria-label={`Remove ${l.words || 'this line'}`}
              onClick={() => setLines((ls) => ls.filter((x) => x.id !== l.id))}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </li>
        ))}
      </ul>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="secondary" onClick={() => setLines((ls) => [...ls, { id: crypto.randomUUID(), words: '', person: '' }])}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          Add a name
        </Button>
        <Button size="sm" onClick={save} pending={pending}>Save the names</Button>
      </div>
    </>
  );
}
