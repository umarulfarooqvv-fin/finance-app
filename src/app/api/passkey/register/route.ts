import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { generateRegistrationOptions, verifyRegistrationResponse } from '@simplewebauthn/server';
import type { RegistrationResponseJSON } from '@simplewebauthn/server';
import { requireSession } from '@/lib/auth';
import { b64url, deviceName, readPasskeys, relyingParty, savePasskeys, setUnlocked } from '@/lib/passkeys';
import { CHALLENGE_COOKIE, CHALLENGE_SECONDS, epochSeconds, readChallenge, signChallenge } from '@/lib/unlock';
import { nowIST } from '@/lib/time';

export const dynamic = 'force-dynamic';

/* ===========================================================================
   Adding a passkey for this device — only from inside the unlocked app.

     GET   → the options the phone needs to make one
     POST  → the phone's answer; its public key is saved

   Once a device has one, it locks itself after a few idle minutes and opens
   with Face ID (lib/unlock). Behind the PIN AND a session check: a stranger
   adding their own fingerprint would be the whole lock undone.
   =========================================================================== */

const fail = (error: string, status = 400) => NextResponse.json({ ok: false, error }, { status });

/** Fixed: one owner, so one user handle — every passkey on a phone replaces its predecessor for this site. */
const USER_ID = new TextEncoder().encode('pfm-owner');

export async function GET(req: Request): Promise<Response> {
  const auth = await requireSession();
  if (!auth.ok) return fail(auth.error, 401);
  const key = process.env.APP_ACCESS_KEY;
  if (!key) return fail('Set a PIN (APP_ACCESS_KEY) first — Face ID unlocks the PIN lock, and there is none.', 409);

  const { rpId } = relyingParty(req.headers);
  const mine = (await readPasskeys()).filter((p) => p.rpId === rpId);
  const options = await generateRegistrationOptions({
    rpName: 'Finance',
    rpID: rpId,
    userName: 'Finance',
    userDisplayName: 'Finance',
    userID: USER_ID,
    attestationType: 'none',
    excludeCredentials: mine.map((p) => ({ id: p.id, transports: p.transports })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    timeout: 60_000,
  });
  const res = NextResponse.json({ ok: true, options });
  res.cookies.set(CHALLENGE_COOKIE, await signChallenge(key, options.challenge, epochSeconds()), {
    httpOnly: true, sameSite: 'strict', secure: true, maxAge: CHALLENGE_SECONDS, path: '/api/passkey/register',
  });
  return res;
}

export async function POST(req: Request): Promise<Response> {
  const auth = await requireSession();
  if (!auth.ok) return fail(auth.error, 401);
  const key = process.env.APP_ACCESS_KEY;
  if (!key) return fail('Set a PIN first.', 409);

  const body = (await req.json().catch(() => null)) as { response?: RegistrationResponseJSON } | null;
  if (!body?.response?.id) return fail('Nothing to save.');

  const jar = await cookies();
  const challenge = await readChallenge(jar.get(CHALLENGE_COOKIE)?.value, key, epochSeconds());
  if (!challenge) return fail('That took too long. Try again.');

  const { rpId, origin } = relyingParty(req.headers);
  let saved;
  try {
    const result = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpId,
      requireUserVerification: true,
    });
    if (!result.verified) return fail('The passkey could not be confirmed.');
    saved = result.registrationInfo.credential;
  } catch (err) {
    return fail(`The passkey could not be confirmed: ${err instanceof Error ? err.message : 'unknown error'}`);
  }

  const all = await readPasskeys();
  const entry = {
    id: saved.id,
    publicKey: b64url.encode(saved.publicKey),
    counter: saved.counter,
    ...(saved.transports?.length ? { transports: saved.transports } : {}),
    rpId,
    name: deviceName(req.headers.get('user-agent') ?? ''),
    createdAt: nowIST(),
  };
  await savePasskeys([...all.filter((p) => p.id !== entry.id), entry]);

  // This device now locks itself when idle, starting unlocked.
  const res = NextResponse.json({ ok: true, passkey: { id: entry.id, name: entry.name, createdAt: entry.createdAt } });
  await setUnlocked(res, { relock: true });
  res.cookies.delete({ name: CHALLENGE_COOKIE, path: '/api/passkey/register' });
  return res;
}
