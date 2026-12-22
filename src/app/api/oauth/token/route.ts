import { NextResponse } from 'next/server';
import { ACCESS_SECONDS, redeemCode, redeemRefresh, resourceOk, type GrantResult } from '@/lib/mcp/oauth';
import { changeConnections } from '@/lib/mcp/store';
import { relyingParty } from '@/lib/passkeys';
import { epochSeconds } from '@/lib/unlock';

export const dynamic = 'force-dynamic';

const headers = { 'cache-control': 'no-store' };
const refuse = (error: string, status = 400) => NextResponse.json({ error }, { status, headers });

/* A code for tokens, or a refresh token for the next pair. Public clients, so
   what proves the caller is PKCE for the one and the token for the other. */
export async function POST(req: Request): Promise<Response> {
  if (!process.env.APP_ACCESS_KEY) return refuse('invalid_grant');
  const form = await req.formData().catch(() => null);
  if (!form) return refuse('invalid_request');
  const field = (k: string) => String(form.get(k) ?? '');
  if (!resourceOk(field('resource') || null, relyingParty(req.headers).origin)) return refuse('invalid_target');

  const grant = field('grant_type');
  if (grant !== 'authorization_code' && grant !== 'refresh_token') return refuse('unsupported_grant_type');

  try {
    const tokens = await changeConnections(async (s) => {
      const now = epochSeconds();
      const r: GrantResult = grant === 'authorization_code'
        ? await redeemCode(s, {
          code: field('code'), verifier: field('code_verifier'),
          redirectUri: field('redirect_uri'), clientId: field('client_id'),
        }, now)
        : await redeemRefresh(s, { refresh: field('refresh_token'), clientId: field('client_id') }, now);
      return { state: r.state, result: r.tokens };
    });
    if (!tokens) return refuse('invalid_grant');
    return NextResponse.json({
      access_token: tokens.access,
      token_type: 'Bearer',
      expires_in: ACCESS_SECONDS,
      refresh_token: tokens.refresh,
      scope: 'finance',
    }, { headers });
  } catch (err) {
    // Not invalid_grant: that would tell the assistant to forget a good sign-in.
    console.error('[mcp:token]', err instanceof Error ? err.message : err);
    return refuse('temporarily_unavailable', 503);
  }
}
