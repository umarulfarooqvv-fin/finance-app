'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { startRegistration } from '@simplewebauthn/browser';
import { Fingerprint, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';
import { removePasskeyAction } from './passkey-actions';

type Row = { id: string; name: string; createdAt: string; lastUsedAt: string | null; here: boolean };

const when = (ts: string) => {
  const [y, m, d] = ts.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
};

export function PasskeySettings({ rows, locked, minutes }: { rows: Row[]; locked: boolean; minutes: number }) {
  const router = useRouter();
  const { notify } = useToast();
  const [busy, setBusy] = useState(false);

  async function add() {
    setBusy(true);
    try {
      const start = await fetch('/api/passkey/register', { cache: 'no-store' }).then((r) => r.json());
      if (!start.ok) throw new Error(start.error ?? 'Could not start.');
      const response = await startRegistration({ optionsJSON: start.options });
      const done = await fetch('/api/passkey/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ response }),
      }).then((r) => r.json());
      if (!done.ok) throw new Error(done.error ?? 'Could not save it.');
      notify('success', `Face ID / fingerprint is on for this ${done.passkey.name}.`);
      router.refresh();
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'AbortError') notify('error', 'Cancelled — nothing was changed.');
      else if (name === 'InvalidStateError') notify('error', 'This device already has a passkey for the app.');
      else notify('error', err instanceof Error ? err.message : 'Could not add a passkey.');
    } finally {
      setBusy(false);
    }
  }

  async function remove(row: Row) {
    if (!window.confirm(`Remove the passkey for ${row.name}? That device will need the PIN to unlock.`)) return;
    const r = await removePasskeyAction({ id: row.id });
    if (!r.ok) { notify('error', r.error); return; }
    notify('success', `Removed. ${row.name} now unlocks with the PIN.`);
    router.refresh();
  }

  if (!locked) {
    return (
      <p className="text-xs text-[var(--color-ink-2)]">
        The app has no PIN set here (APP_ACCESS_KEY), so there is nothing for Face ID to unlock. It works on the
        deployed app, where the PIN is set.
      </p>
    );
  }

  return (
    <div>
      {rows.length ? (
        <ul className="mb-3 divide-y divide-[var(--color-line)] rounded-[var(--radius-field)] border border-[var(--color-line)]">
          {rows.map((r) => (
            <li key={r.id} className="flex items-center gap-3 px-3 py-2.5 text-sm">
              <Fingerprint className="h-4 w-4 shrink-0 text-[var(--color-ink-3)]" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <div className="font-medium">{r.name}{r.here ? <span className="ml-1.5 text-[11px] text-[var(--color-ink-3)]">· this site</span> : null}</div>
                <div className="text-[11px] text-[var(--color-ink-3)]">
                  Added {when(r.createdAt)}{r.lastUsedAt ? ` · last used ${when(r.lastUsedAt)}` : ' · not used yet'}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void remove(r)}
                aria-label={`Remove the passkey for ${r.name}`}
                className="grid h-8 w-8 place-items-center rounded-lg text-[var(--color-ink-3)] hover:bg-[var(--color-raised)] hover:text-[var(--color-neg)]"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <Button size="sm" onClick={() => void add()} pending={busy}>
        <Fingerprint className="h-4 w-4" aria-hidden="true" /> {rows.length ? 'Add this device too' : 'Turn on for this device'}
      </Button>
      <p className="mt-2 text-[11px] text-[var(--color-ink-3)]">
        Once on, this device locks after {minutes} minutes unused and opens with Face ID, a fingerprint or the phone&rsquo;s
        passcode. The PIN always works too.
      </p>
    </div>
  );
}
