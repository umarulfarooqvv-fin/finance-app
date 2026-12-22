/* ===========================================================================
   PIN lock for public deployments.  (Next 16 "proxy" file convention — the
   `middleware` filename is deprecated as of v16.0.0.)

   Set APP_ACCESS_KEY in the environment and visitors get a PIN screen. Without
   it (local dev) there is no lock at all.

   TWO RULES THIS FILE MUST KEEP, both learned from real deploy failures:

     1. Import NOTHING. Importing `next/server` broke both runtimes here — Edge
        crashed on __dirname, Node could not resolve the module. Everything
        below is pure Web API: Request, Response, URL, crypto.subtle.
     2. Do NOT declare `runtime` at all. On Next 15 this file had to avoid
        `runtime: 'nodejs'` because Node middleware was experimental and the
        deploy failed. On Next 16 Proxy defaults to the Node.js runtime and
        setting the option *throws* — so the rule survives the upgrade with a
        different reason behind it, and is now enforced by the framework too.

   Change from v2: the cookie used to hold the PIN itself, so the shared secret
   travelled on every single request. It now holds a SHA-256 derivation of it
   instead. Same user experience, and the raw PIN never leaves the server.
   =========================================================================== */

/** Endpoints exempt from the PIN because each carries its OWN authentication.

    /api/entry checks INGEST_TOKEN. /api/cron/reminders checks
    CRON_SECRET, and /api/calendar checks CALENDAR_TOKEN — both must be out
    here because neither caller can hold a PIN cookie: Vercel Cron sends a
    bearer header and nothing else, and iOS Calendar refetches the feed on its
    own schedule with no session at all. Behind the PIN they answered 401 to
    the only two clients they exist for.

    Both refuse EVERYONE when their secret is unset, which is what makes them
    safe to exempt: the failure mode is a silent feed, never an open one.

    Anything added here MUST authenticate itself — the PIN is the only other
    gate in front of the whole app. /api/push/subscribe is deliberately NOT
    here: it is called from the app with a session, and a device-registration
    endpoint reachable without one would let a stranger attach their phone to
    these reminders.

    /api/alerts was v2's ntfy endpoint and /api/import was v2's bulk upload;
    neither exists in v3. Their exemptions are removed rather than left as
    holes pointing at nothing — a hole aimed at a missing route becomes an
    unauthenticated route the day someone creates it. Bulk import is now the
    /import PAGE, which is behind the PIN and writes through guardedAction
    like every other screen. */
const PUBLIC_PATHS = [
  '/lock', '/api/lock', '/api/entry',
  '/api/calendar', '/api/cron',
];

/** Exempt at EXACTLY this path, and not below it.

    /api/capture takes a photo from the Shortcut and checks INGEST_TOKEN, so it
    belongs outside the PIN. /api/capture/<id> SERVES a photo back and is
    guarded by the session instead — putting it in PUBLIC_PATHS would exempt
    both, because that list matches children too. It would still be safe, since
    the route checks the session itself, but relying on that is one refactor
    away from an open image endpoint.

    /api/voice takes a voice note or dictated words from a Shortcut and checks
    INGEST_TOKEN itself, the same way. Exact, so nothing added below it later
    is exempted by accident.

    /api/share adds a family payment or a split expense from a Shortcut, and
    checks INGEST_TOKEN itself, like the two above. So does /api/sms, which
    takes a bank's SMS alert from a Shortcut automation.

    /api/mcp is where a connected assistant (Claude, ChatGPT, Gemini) asks its
    questions, and it checks that assistant's own token. The rest are how one
    signs in, before it has a token: /connect shows no figures and its form,
    /api/oauth/approve, checks the PIN itself; the others hand out nothing
    without a code that form issued. All refuse when no PIN is set. */
const PUBLIC_EXACT = [
  '/api/capture', '/api/voice', '/api/share', '/api/sms',
  '/api/mcp', '/connect',
  '/api/oauth/approve', '/api/oauth/register', '/api/oauth/token',
  '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/api/mcp',
];

const COOKIE = 'app_session';
const YEAR = 60 * 60 * 24 * 365;

/* LOCKING AGAIN WHEN IDLE (lib/unlock). A device with a passkey carries
   app_relock; there, the year-long session is not enough on its own — it also
   needs app_awake, a signed expiry a few minutes ahead, renewed by every
   request that passes. No app_relock: exactly the old behaviour.
   The signing is lib/unlock's, repeated here because this file imports
   nothing; tests/proxy.test.ts checks a token from there is accepted here.
   Date.now() is read for the expiry — seconds, compared as numbers, not a
   calendar date. */
const RELOCK = 'app_relock';
const AWAKE = 'app_awake';

function relockMinutes(): number {
  const n = Number(process.env.APP_RELOCK_MINUTES);
  return Number.isInteger(n) && n >= 1 && n <= 240 ? n : 5;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function awakeToken(key: string, nowSeconds: number, minutes: number): Promise<string> {
  const exp = nowSeconds + minutes * 60;
  return `${exp}.${await hmacHex(`pfm-awake:${key}`, `awake:${exp}`)}`;
}

async function awakeValid(value: string | null, key: string, nowSeconds: number): Promise<boolean> {
  const m = /^(\d{10})\.([0-9a-f]{64})$/.exec(value ?? '');
  if (!m || Number(m[1]) <= nowSeconds) return false;
  return sameToken(m[2]!, await hmacHex(`pfm-awake:${key}`, `awake:${Number(m[1])}`));
}

/** The lock screen, remembering where the person was going. */
function lockScreen(url: URL): string {
  const here = url.pathname + url.search;
  return here === '/' ? `${url.origin}/lock` : `${url.origin}/lock?next=${encodeURIComponent(here)}`;
}

/** The wire protocol behind NextResponse.next(). */
const CONTINUE = () => new Response(null, { headers: { 'x-middleware-next': '1' } });

function redirect(location: string, cookie?: string): Response {
  const headers: Record<string, string> = { Location: location };
  if (cookie) headers['Set-Cookie'] = cookie;
  return new Response(null, { status: 307, headers });
}

function readCookie(req: Request, name: string): string | null {
  const raw = req.headers.get('cookie') ?? '';
  for (const part of raw.split(/;\s*/)) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1));
      } catch {
        return part.slice(eq + 1);
      }
    }
  }
  return null;
}

/** Derive the session value from the PIN. Not a password hash — it exists so
    the cookie is not itself the secret, and it must stay dependency-free. */
async function sessionToken(key: string): Promise<string> {
  const data = new TextEncoder().encode(`pfm-v3:${key}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Length-independent comparison, to avoid leaking the token by timing. */
function sameToken(a: string | null, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export default async function proxy(req: Request): Promise<Response> {
  const key = process.env.APP_ACCESS_KEY;
  if (!key) return CONTINUE();

  const url = new URL(req.url);
  const { pathname } = url;

  // Static and PWA assets stay public.
  if (
    pathname.startsWith('/_next/') ||
    pathname === '/favicon.ico' ||
    pathname === '/manifest.webmanifest' ||
    pathname === '/sw.js' ||
    pathname.startsWith('/icon-') ||
    pathname.startsWith('/apple-touch-icon')
  ) {
    return CONTINUE();
  }

  if (PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return CONTINUE();
  if (PUBLIC_EXACT.includes(pathname)) return CONTINUE();

  const token = await sessionToken(key);
  const cookie =
    `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Secure; Max-Age=${YEAR}; Path=/`;

  // Legacy ?key= entry still works, and immediately redirects so the secret
  // does not linger in the address bar or in Vercel's request logs.
  if (url.searchParams.get('key') === key) return redirect(url.origin + pathname, cookie);
  if (sameToken(readCookie(req, COOKIE), token)) {
    if (!readCookie(req, RELOCK)) return CONTINUE();
    const now = Math.floor(Date.now() / 1000);
    if (await awakeValid(readCookie(req, AWAKE), key, now)) {
      // In use: push the idle lock back by another few minutes.
      const minutes = relockMinutes();
      const res = CONTINUE();
      res.headers.append(
        'Set-Cookie',
        `${AWAKE}=${await awakeToken(key, now, minutes)}; HttpOnly; SameSite=Lax; Secure; Max-Age=${minutes * 60}; Path=/`,
      );
      return res;
    }
    // Known device, idle too long: Face ID (or the PIN) again.
    if (pathname.startsWith('/api/')) {
      return new Response(JSON.stringify({ ok: false, error: 'Locked', relock: true }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    return redirect(lockScreen(url));
  }

  if (pathname.startsWith('/api/')) {
    return new Response(JSON.stringify({ ok: false, error: 'Locked' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  }
  return redirect(lockScreen(url));
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|manifest.webmanifest|sw.js|icon-|apple-touch-icon).*)',
  ],
};
