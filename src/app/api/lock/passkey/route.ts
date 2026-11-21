import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { generateAuthenticationOptions, verifyAuthenticationResponse } from '@simplewebauthn/server';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { b64url, readPasskeys, relyingParty, savePasskeys, setUnlocked } from '@/lib/passkeys';
import { CHALLENGE_COOKIE, CHALLENGE_SECONDS, epochSeconds, readChallenge, safeNext, signChallenge } from '@/lib/unlock';
import { nowIST } from '@/lib/time';

export const dynamic = 'force-dynamic';

/* ===========================================================================
   Unlocking with a passkey — Face ID, a fingerprint, or the phone's passcode.

   Outside the PIN (it IS a way past it), so it proves itself: the phone signs
   a one-off challenge with a private key that never leaves it, and that
   signature is checked against a public key saved while the app was already
   unlocked. The challenge travels in a signed, five-minute, HttpOnly cookie
   between the two halves — nothing is stored for a prompt left unanswered.

     GET   → the challenge, and which passkeys may answer it
     POST  → the answer; if it verifies, the device is unlocked
   =========================================================================== */

const fail = (error: string, status = 400) => NextResponse.json({ ok: false, error }, { status });

export async function GET(req: Request): Promise<Response> {
  const key = process.env.APP_ACCESS_KEY;
  if (!key) return fail('The app has no lock.', 404);
  const { rpId } = relyingParty(req.headers);
  const mine = (await readPasskeys()).filter((p) => p.rpId === rpId);
  if (mine.length === 0) return fail('No passkey is set up for this site. Unlock with the PIN, then add one in Settings.', 404);

  const options = await generateAuthenticationOptions({
    rpID: rpId,
    allowCredentials: mine.map((p) => ({ id: p.id, transports: p.transports })),
    userVerification: 'required',
    timeout: 60_000,
  });
  const res = NextResponse.json({ ok: true, options });
  res.cookies.set(CHALLENGE_COOKIE, await signChallenge(key, options.challenge, epochSeconds()), {
    httpOnly: true, sameSite: 'strict', secure: true, maxAge: CHALLENGE_SECONDS, path: '/api/lock/passkey',
  });
  return res;
}

export async function POST(req: Request): Promise<Response> {
  const key = process.env.APP_ACCESS_KEY;
  if (!key) return fail('The app has no lock.', 404);

  const body = (await req.json().catch(() => null)) as { response?: AuthenticationResponseJSON; next?: string } | null;
  if (!body?.response?.id) return fail('Nothing to check.');

  const jar = await cookies();
  const challenge = await readChallenge(jar.get(CHALLENGE_COOKIE)?.value, key, epochSeconds());
  if (!challenge) return fail('That took too long. Try again.');

  const { rpId, origin } = relyingParty(req.headers);
  const all = await readPasskeys();
  const stored = all.find((p) => p.id === body.response!.id && p.rpId === rpId);
  if (!stored) return fail('This passkey is not one the app knows. Unlock with the PIN.', 401);

  let verified = false;
  let newCounter = stored.counter;
  try {
    const result = await verifyAuthenticationResponse({
      response: body.response,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpId,
      credential: { id: stored.id, publicKey: b64url.decode(stored.publicKey), counter: stored.counter, transports: stored.transports },
      requireUserVerification: true,
    });
    verified = result.verified;
    newCounter = result.authenticationInfo.newCounter;
  } catch (err) {
    console.error('[passkey] unlock refused:', err instanceof Error ? err.message : err);
  }
  if (!verified) return fail('Face ID or fingerprint could not be confirmed. Try again, or use the PIN.', 401);

  // Counted and dated, so Settings can show when each was last used.
  await savePasskeys(all.map((p) => (p.id === stored.id ? { ...p, counter: newCounter, lastUsedAt: nowIST() } : p)))
    .catch(() => { /* the unlock stands even if the note of it does not */ });

  const res = NextResponse.json({ ok: true, next: safeNext(body.next) });
  await setUnlocked(res, { relock: true });
  res.cookies.delete({ name: CHALLENGE_COOKIE, path: '/api/lock/passkey' });
  return res;
}
