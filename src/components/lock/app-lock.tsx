'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';

/* ===========================================================================
   Locking again when the app has been left alone — on a device with a
   passkey (lib/unlock).

   The server enforces it: after the idle minutes, every request is sent to
   the lock screen. This is the half the server cannot do: a page already on
   screen. When the phone comes back after too long — or the page has sat
   untouched that long — the content is covered at once and the lock screen
   opens, so a phone picked up off a table does not show the last page.

   While the page IS being used, a light heartbeat keeps the server's window
   open, so reading a long page without tapping anything that loads does not
   end in a lock on the next tap.
   =========================================================================== */

const ACTIVITY = ['pointerdown', 'keydown', 'touchstart', 'wheel', 'scroll'] as const;

function relockMinutes(): number | null {
  const m = /(?:^|;\s*)app_relock=(\d+)/.exec(document.cookie);
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : null;
}

export function AppLock() {
  const pathname = usePathname();
  const [locked, setLocked] = useState(false);

  useEffect(() => {
    // Neither shows any figures, and /connect asks for the PIN itself.
    if (pathname.startsWith('/lock') || pathname === '/connect') return;
    const minutes = relockMinutes();
    if (!minutes) return;
    const limit = minutes * 60_000;
    let last = Date.now();
    let lastBeat = 0;

    const lock = () => {
      setLocked(true);
      const here = window.location.pathname + window.location.search;
      window.location.replace(here === '/' ? '/lock' : `/lock?next=${encodeURIComponent(here)}`);
    };
    const idle = () => Date.now() - last > limit;

    const beat = async () => {
      lastBeat = Date.now();
      try {
        const res = await fetch('/api/awake', { cache: 'no-store' });
        if (res.status === 401) lock();
      } catch { /* offline: the server will decide on the next request */ }
    };
    const active = () => {
      if (idle()) { lock(); return; }
      last = Date.now();
      // At most one heartbeat a minute, and only while someone is here.
      if (Date.now() - lastBeat > 60_000) void beat();
    };
    const shown = () => {
      if (document.visibilityState === 'visible' && idle()) lock();
    };

    for (const e of ACTIVITY) window.addEventListener(e, active, { passive: true });
    document.addEventListener('visibilitychange', shown);
    window.addEventListener('pageshow', shown);
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible' && idle()) lock(); }, 15_000);
    return () => {
      for (const e of ACTIVITY) window.removeEventListener(e, active);
      document.removeEventListener('visibilitychange', shown);
      window.removeEventListener('pageshow', shown);
      window.clearInterval(timer);
    };
  }, [pathname]);

  if (!locked) return null;
  // Covers everything at once, before the lock screen has loaded.
  return <div aria-hidden="true" className="fixed inset-0 z-[9999] bg-[var(--color-canvas)]" />;
}
