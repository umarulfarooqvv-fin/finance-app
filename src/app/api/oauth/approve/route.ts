import { NextResponse } from 'next/server';
import { sha256, answerUrl, grantCode, readAuthorize } from '@/lib/mcp/oauth';
import { changeConnections } from '@/lib/mcp/store';
import { relyingParty } from '@/lib/passkeys';
import { logEvent } from '@/lib/supabase';
import { nowIST } from '@/lib/time';
import { epochSeconds } from '@/lib/unlock';

export const dynamic = 'force-dynamic';

/* The Allow and Cancel buttons on /connect.

   Asks for the PIN every time, even on a device that is already unlocked: this
   hands a company standing access from somewhere else, which is more than
   opening the app does. It also means another site cannot press the button. */
export async function POST(req: Request): Promise<Response> {
  const key = process.env.APP_ACCESS_KEY;
  const { origin } = relyingParty(req.headers);
  const form = await req.formData().catch(() => null);
  const query = String(form?.get('request') ?? '');

  const back = (error: string) => {
    const q = new URLSearchParams(query);
    q.set('e', error);
    return NextResponse.redirect(`${origin}/connect?${q}`, 303);
  };

  // Read again from scratch: the form's copy has been through the browser.
  const asked = readAuthorize(new URLSearchParams(query), origin, process.env.MCP_REDIRECT_HOSTS);
  if (!asked.ok) return 'redirect' in asked ? NextResponse.redirect(asked.redirect, 303) : back('request');
  const { request } = asked;

  if (form?.get('decision') !== 'allow') {
    return NextResponse.redirect(answerUrl(request.redirectUri, origin, request.state, { error: 'access_denied' }), 303);
  }
  if (!key) return back('nopin');
  if ((await sha256(String(form.get('pin') ?? ''))) !== (await sha256(key))) return back('pin');

  try {
    const code = await changeConnections(async (s) => {
      const made = await grantCode(s, request, epochSeconds(), nowIST());
      return { state: made.state, result: made.code };
    });
    await logEvent('mcp.connect', { name: request.name, host: request.host });
    return NextResponse.redirect(answerUrl(request.redirectUri, origin, request.state, { code }), 303);
  } catch (err) {
    console.error('[mcp:approve]', err instanceof Error ? err.message : err);
    return back('save');
  }
}
