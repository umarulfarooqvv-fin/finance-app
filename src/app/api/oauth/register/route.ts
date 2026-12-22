import { NextResponse } from 'next/server';
import { registerClient } from '@/lib/mcp/oauth';

export const dynamic = 'force-dynamic';

/* An assistant introducing itself (RFC 7591). Open to anyone, as the standard
   has it, and worth nothing alone: it stores nothing and grants nothing. */
export async function POST(req: Request): Promise<Response> {
  const made = registerClient(await req.json().catch(() => null));
  if (!made.ok) {
    return NextResponse.json({ error: 'invalid_redirect_uri', error_description: made.error }, { status: 400 });
  }
  return NextResponse.json({
    client_id: made.clientId,
    client_name: made.client.name,
    redirect_uris: made.client.redirects,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  }, { status: 201, headers: { 'cache-control': 'no-store' } });
}
