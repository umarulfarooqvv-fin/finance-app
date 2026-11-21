/* ===========================================================================
   Unlocking the app: the PIN, a passkey (Face ID, fingerprint, the phone's
   own passcode), and locking again after a few idle minutes.

   THREE COOKIES:

     app_session  "this device has unlocked before" — a year, as it always was.
                  The SHA-256 derivation of the PIN (lib/auth, src/proxy).
     app_relock   "ask again when idle" — set on a device that has a passkey,
                  holding the number of minutes. Readable by the page (not
                  HttpOnly) because it is only a switch; the page uses it to
                  hide itself the moment the phone comes back after too long.
     app_awake    "unlocked recently" — an expiry, signed with a key derived
                  from the PIN, so it cannot be made up or stretched. Lasts
                  the idle minutes and is renewed by every request (src/proxy)
                  and by the page's heartbeat while it is in use.

   A device WITHOUT a passkey behaves exactly as before: no app_relock, no idle
   lock — being asked for the PIN every five minutes is not a feature anybody
   asked for.

   The proxy cannot import this file (see its header), so the signing below is
   repeated there verbatim; a test asserts that a token minted here is the one
   the proxy accepts.

   THE CLOCK. An expiry is seconds since 1970, compared as numbers — not a
   calendar date — and the caller passes it in, so nothing here reads a clock.
   =========================================================================== */

export const SESSION_COOKIE = 'app_session';
export const RELOCK_COOKIE = 'app_relock';
export const AWAKE_COOKIE = 'app_awake';
export const CHALLENGE_COOKIE = 'app_pk_challenge';

export const YEAR_SECONDS = 60 * 60 * 24 * 365;
const DEFAULT_MINUTES = 5;
/** How long a passkey prompt may take before its challenge is no good. */
export const CHALLENGE_SECONDS = 5 * 60;

/** The idle minutes before asking again: APP_RELOCK_MINUTES, 1 to 240, else 5. */
export function relockMinutes(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.APP_RELOCK_MINUTES);
  return Number.isInteger(n) && n >= 1 && n <= 240 ? n : DEFAULT_MINUTES;
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function hmacHex(secret: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  return hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(message)));
}

function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** "Unlocked until `nowSeconds + minutes`", signed. */
export async function awakeToken(key: string, nowSeconds: number, minutes: number): Promise<string> {
  const exp = nowSeconds + minutes * 60;
  return `${exp}.${await hmacHex(`pfm-awake:${key}`, `awake:${exp}`)}`;
}

/** True for a token this PIN signed whose time has not run out. */
export async function awakeValid(value: string | null | undefined, key: string, nowSeconds: number): Promise<boolean> {
  const m = /^(\d{10})\.([0-9a-f]{64})$/.exec(value ?? '');
  if (!m) return false;
  const exp = Number(m[1]);
  if (exp <= nowSeconds) return false;
  return same(m[2]!, await hmacHex(`pfm-awake:${key}`, `awake:${exp}`));
}

/** A passkey challenge, held by the browser between the two halves of a prompt. */
export async function signChallenge(key: string, challenge: string, nowSeconds: number): Promise<string> {
  const exp = nowSeconds + CHALLENGE_SECONDS;
  return `${challenge}.${exp}.${await hmacHex(`pfm-challenge:${key}`, `${challenge}.${exp}`)}`;
}

export async function readChallenge(value: string | null | undefined, key: string, nowSeconds: number): Promise<string | null> {
  const m = /^([A-Za-z0-9_-]+)\.(\d{10})\.([0-9a-f]{64})$/.exec(value ?? '');
  if (!m) return null;
  if (Number(m[2]) <= nowSeconds) return null;
  return same(m[3]!, await hmacHex(`pfm-challenge:${key}`, `${m[1]}.${m[2]}`)) ? m[1]! : null;
}

/** Where to go after unlocking: a path in this app, never another site. */
export function safeNext(next: unknown): string {
  const s = typeof next === 'string' ? next : '';
  return s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\') && !s.startsWith('/lock') ? s : '/';
}

/** Seconds since 1970, for expiries. The only clock read in the unlock path. */
export const epochSeconds = () => Math.floor(Date.now() / 1000);
