export const dynamic = 'force-dynamic';

/* The page's heartbeat while it is being used. It does nothing itself: the
   proxy in front of it renews the idle-lock cookie on the way through, or
   answers 401 when the time has already run out (src/proxy.ts). */
export function GET(): Response {
  return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
}
