import { NextResponse } from 'next/server';
import { readPasskeys, relyingParty, setUnlocked } from '@/lib/passkeys';
import { safeNext } from '@/lib/unlock';

export const dynamic = 'force-dynamic';

/* Exchange the PIN for a session cookie. The derivation is lib/auth's, which
   src/proxy.ts repeats (that file cannot import anything).

   The PIN is always the way back in, passkey or not — a phone replaced, a
   passkey deleted, Face ID failing. On a device that already locks itself
   when idle, the PIN keeps that switch on while a passkey exists for this
   site, and turns it off once none does. */

export async function POST(req: Request): Promise<Response> {
  const key = process.env.APP_ACCESS_KEY;
  if (!key) return NextResponse.json({ ok: true, unlocked: true });

  const form = await req.formData().catch(() => null);
  const pin = String(form?.get('pin') ?? '');
  const next = safeNext(form?.get('next'));

  if (pin !== key) {
    // Deliberately vague, and no hint about length or format.
    const back = new URL('/lock', req.url);
    back.searchParams.set('e', '1');
    if (next !== '/') back.searchParams.set('next', next);
    return NextResponse.redirect(back, 303);
  }

  const res = NextResponse.redirect(new URL(next, req.url), 303);
  const relocking = /(?:^|;\s*)app_relock=/.test(req.headers.get('cookie') ?? '');
  const { rpId } = relyingParty(req.headers);
  const keep = relocking && (await readPasskeys()).some((p) => p.rpId === rpId);
  await setUnlocked(res, { relock: keep });
  return res;
}
