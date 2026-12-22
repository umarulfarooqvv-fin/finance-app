import { NextResponse } from 'next/server';
import { relyingParty } from '@/lib/passkeys';

export const dynamic = 'force-dynamic';

/* /.well-known/oauth-authorization-server — how an assistant signs in here
   (RFC 8414). Served through a rewrite in next.config.ts. */
export function GET(req: Request): Response {
  const { origin } = relyingParty(req.headers);
  return NextResponse.json({
    issuer: origin,
    authorization_endpoint: `${origin}/connect`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    authorization_response_iss_parameter_supported: true,
    scopes_supported: ['finance'],
  });
}
