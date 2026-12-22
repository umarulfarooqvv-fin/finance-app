import { NextResponse } from 'next/server';
import { mcpUrl } from '@/lib/mcp/oauth';
import { relyingParty } from '@/lib/passkeys';

export const dynamic = 'force-dynamic';

/* /.well-known/oauth-protected-resource — which sign-in guards /api/mcp
   (RFC 9728). Served through a rewrite in next.config.ts. */
export function GET(req: Request): Response {
  const { origin } = relyingParty(req.headers);
  return NextResponse.json({
    resource: mcpUrl(origin),
    authorization_servers: [origin],
    bearer_methods_supported: ['header'],
    scopes_supported: ['finance'],
    resource_name: 'Finance',
  });
}
