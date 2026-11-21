import 'server-only';
import type { NextResponse } from 'next/server';
import { readConfigKey, writeConfigKey } from '@/lib/config';
import { sessionToken } from '@/lib/auth';
import {
  AWAKE_COOKIE, RELOCK_COOKIE, SESSION_COOKIE, YEAR_SECONDS, awakeToken, epochSeconds, relockMinutes,
} from '@/lib/unlock';

/* ===========================================================================
   The passkeys that may unlock the app — one per device (or per iCloud /
   Google account, which syncs them), kept in app_config under `passkeys`.

   Only the PUBLIC half is stored. The private key never leaves the phone's
   secure hardware; Face ID or the fingerprint is checked by the phone, which
   then signs a one-off challenge from this server. Nothing biometric reaches
   the app, and a copy of this list unlocks nothing.
   =========================================================================== */

const KEY = 'passkeys';

export type StoredPasskey = {
  /** The credential id, base64url. */
  id: string;
  /** The public key, COSE, base64url. */
  publicKey: string;
  counter: number;
  transports?: string[];
  /** The site it belongs to — a passkey made on one domain cannot sign in on another. */
  rpId: string;
  /** "iPhone", "Mac" — what to call it in Settings. */
  name: string;
  createdAt: string;
  lastUsedAt?: string;
};

export async function readPasskeys(): Promise<StoredPasskey[]> {
  try {
    const list = await readConfigKey<StoredPasskey[]>(KEY);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export async function savePasskeys(list: StoredPasskey[]): Promise<void> {
  await writeConfigKey(KEY, list);
}

export const b64url = {
  encode: (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url'),
  decode: (s: string) => new Uint8Array(Buffer.from(s, 'base64url')),
};

/** The site a passkey is for, and the origin the browser will report. */
export function relyingParty(h: { get(name: string): string | null }): { rpId: string; origin: string } {
  const host = (h.get('x-forwarded-host') ?? h.get('host') ?? 'localhost').split(',')[0]!.trim();
  const proto = (h.get('x-forwarded-proto') ?? (host.startsWith('localhost') ? 'http' : 'https')).split(',')[0]!.trim();
  return { rpId: host.replace(/:\d+$/, ''), origin: `${proto}://${host}` };
}

/** A short name for the device, from its user agent. */
export function deviceName(ua: string): string {
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android phone';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows PC';
  return 'This device';
}

/**
 * Mark this browser unlocked: the long session, a fresh "awake" window, and —
 * when a passkey exists — the switch that locks it again when idle.
 */
export async function setUnlocked(res: NextResponse, opts: { relock: boolean }): Promise<void> {
  const key = process.env.APP_ACCESS_KEY;
  if (!key) return;
  const minutes = relockMinutes();
  // Secure, as the PIN's cookie always was; browsers accept it on localhost too.
  const secure = true;
  res.cookies.set(SESSION_COOKIE, await sessionToken(key), {
    httpOnly: true, sameSite: 'lax', secure, maxAge: YEAR_SECONDS, path: '/',
  });
  res.cookies.set(AWAKE_COOKIE, await awakeToken(key, epochSeconds(), minutes), {
    httpOnly: true, sameSite: 'lax', secure, maxAge: minutes * 60, path: '/',
  });
  if (opts.relock) {
    res.cookies.set(RELOCK_COOKIE, String(minutes), { httpOnly: false, sameSite: 'lax', secure, maxAge: YEAR_SECONDS, path: '/' });
  } else {
    res.cookies.delete(RELOCK_COOKIE);
  }
}
