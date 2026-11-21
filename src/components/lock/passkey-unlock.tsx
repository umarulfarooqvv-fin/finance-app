'use client';

import { useEffect, useRef, useState } from 'react';
import { startAuthentication } from '@simplewebauthn/browser';
import { Fingerprint, Loader2 } from 'lucide-react';

/* ===========================================================================
   "Unlock with Face ID" on the lock screen.

   Asks the server for a one-off challenge, lets the phone sign it after Face
   ID / a fingerprint / its passcode, and sends the signature back. Tried once
   by itself when the screen opens (iOS may refuse that without a tap — then
   the button is there), and always on the button.
   =========================================================================== */

export function PasskeyUnlock({ next, auto }: { next: string; auto: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tried = useRef(false);

  async function unlock(quiet = false) {
    setBusy(true);
    setError(null);
    try {
      const start = await fetch('/api/lock/passkey', { cache: 'no-store' }).then((r) => r.json());
      if (!start.ok) throw new Error(start.error ?? 'Could not start.');
      const response = await startAuthentication({ optionsJSON: start.options });
      const done = await fetch('/api/lock/passkey', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ response, next }),
      }).then((r) => r.json());
      if (!done.ok) throw new Error(done.error ?? 'Could not unlock.');
      window.location.replace(done.next ?? '/');
    } catch (err) {
      setBusy(false);
      const name = err instanceof Error ? err.name : '';
      // Dismissed, or not allowed without a tap: no scolding, the button is there.
      if (quiet || name === 'NotAllowedError' || name === 'AbortError') return;
      setError(err instanceof Error ? err.message : 'Could not unlock.');
    }
  }

  useEffect(() => {
    if (auto && !tried.current) {
      tried.current = true;
      void unlock(true);
    }
  }, [auto]);

  return (
    <div className="mb-4">
      <button
        type="button"
        onClick={() => void unlock()}
        disabled={busy}
        className="flex w-full items-center justify-center gap-2 rounded-[var(--radius-field)] bg-[var(--color-accent)] px-4 py-3 text-sm font-semibold text-[var(--color-accent-ink)] transition-opacity hover:opacity-90 disabled:opacity-60"
      >
        {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Fingerprint className="h-4 w-4" aria-hidden="true" />}
        Unlock with Face ID / fingerprint
      </button>
      {error ? <p role="alert" className="mt-2 text-center text-xs text-[var(--color-neg)]">{error}</p> : null}
      <p className="mt-4 text-center text-[11px] uppercase tracking-wide text-[var(--color-ink-3)]">or use the PIN</p>
    </div>
  );
}
