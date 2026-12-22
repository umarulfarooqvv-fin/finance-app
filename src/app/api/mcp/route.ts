import { NextResponse } from 'next/server';
import { findByAccess } from '@/lib/mcp/oauth';
import { handleMcp } from '@/lib/mcp/protocol';
import { readConnections } from '@/lib/mcp/store';
import { assistantInstructions, assistantTools } from '@/lib/mcp/tools';
import { relyingParty } from '@/lib/passkeys';
import { getSnapshot } from '@/lib/snapshot';
import { nowIST } from '@/lib/time';
import { epochSeconds } from '@/lib/unlock';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/* ===========================================================================
   Asking about the money, and leaving a draft, from Claude, ChatGPT or Gemini.

   Outside the PIN lock (src/proxy) and guarded by the assistant's own token,
   handed out only after the PIN is typed on /connect. With no PIN set the app
   is open to whoever can reach it, and this still refuses: an unlocked copy on
   a laptop is one thing, an unlocked address answering anyone is another.

   Stateless JSON, one message per POST. See lib/mcp/protocol for the wire
   format and lib/mcp/tools for what may be done.
   =========================================================================== */

const MAX_BODY = 64 * 1024;
const BROWSERS = ['https://claude.ai', 'https://claude.com', 'https://chatgpt.com', 'https://gemini.google.com'];

export async function POST(req: Request): Promise<Response> {
  const { origin } = relyingParty(req.headers);
  const from = req.headers.get('origin');
  if (from && from !== origin && !BROWSERS.includes(from)) {
    return NextResponse.json({ error: 'Not from there.' }, { status: 403 });
  }

  const token = /^Bearer ([\w-]{20,200})$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  const caller = token && process.env.APP_ACCESS_KEY
    ? await readConnections().then((s) => findByAccess(s, token, epochSeconds()))
    : null;
  if (!caller) {
    return NextResponse.json({ error: 'Sign in first.' }, {
      status: 401,
      headers: {
        'www-authenticate':
          `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp", scope="finance"`
          + (token ? ', error="invalid_token"' : ''),
      },
    });
  }

  const body = await req.text();
  if (body.length > MAX_BODY) return NextResponse.json({ error: 'Too large.' }, { status: 413 });
  let message: unknown = null;
  try { message = JSON.parse(body); } catch { /* answered below as not JSON-RPC */ }

  const now = nowIST();
  const reply = await handleMcp(message, req.headers, {
    tools: assistantTools(await getSnapshot(), now, caller.name),
    instructions: assistantInstructions(now),
  });
  const headers = { 'cache-control': 'no-store' };
  return reply.body === null
    ? new Response(null, { status: reply.status, headers })
    : NextResponse.json(reply.body, { status: reply.status, headers });
}

/* No event stream and no sessions to end. */
const notAllowed = () => new Response(null, { status: 405, headers: { allow: 'POST' } });
export { notAllowed as GET, notAllowed as DELETE };
