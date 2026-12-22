import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  ACCESS_SECONDS, CODE_SECONDS, EMPTY_STATE, IDLE_SECONDS, REFRESH_GRACE_SECONDS, disconnect, findByAccess, grantCode,
  readAuthorize, redeemCode, redeemRefresh, redirectOwner, registerClient, sameRedirect, sha256, type AuthorizeRequest,
} from '@/lib/mcp/oauth';
import { ToolError, checkArgs, handleMcp, type McpTool } from '@/lib/mcp/protocol';
import { assistantTools, draftMoment, makeDraft } from '@/lib/mcp/tools';
import type { Snapshot } from '@/lib/types';

/* ===========================================================================
   The door a connected assistant comes through. It stands outside the PIN lock
   in front of every figure in the app, so what matters most here is what gets
   REFUSED.
   =========================================================================== */

const ISSUER = 'https://money.example';
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const NOW = 1_800_000_000;
const VERIFIER = 'v'.repeat(50);

function client(redirect: string, name = 'Claude'): string {
  const r = registerClient({ client_name: name, redirect_uris: [redirect] });
  assert.ok(r.ok);
  return r.clientId;
}

async function query(over: Record<string, string | null> = {}, redirect = CLAUDE): Promise<URLSearchParams> {
  const q = new URLSearchParams({
    response_type: 'code', client_id: client(redirect), redirect_uri: redirect, state: 's1',
    code_challenge: await sha256(VERIFIER), code_challenge_method: 'S256', resource: `${ISSUER}/api/mcp`,
  });
  for (const [k, v] of Object.entries(over)) if (v === null) q.delete(k); else q.set(k, v);
  return q;
}

async function signedIn() {
  const asked = readAuthorize(await query(), ISSUER);
  assert.ok(asked.ok);
  const { state, code } = await grantCode(EMPTY_STATE, asked.request, NOW, '2026-12-22T10:00:00');
  const grant = { code, verifier: VERIFIER, redirectUri: CLAUDE, clientId: asked.request.clientId };
  return { request: asked.request as AuthorizeRequest, state, grant };
}

/* --- Where access may be sent --- */

test('only known assistants, or this computer, may receive a code', () => {
  assert.equal(redirectOwner(CLAUDE)?.name, 'Claude');
  assert.equal(redirectOwner('https://chatgpt.com/connector/oauth/abc-1')?.name, 'ChatGPT');
  assert.equal(redirectOwner('http://localhost:3118/callback')?.host, 'this computer');
  for (const bad of [
    'https://evil.example/api/mcp/auth_callback', 'https://claude.ai.evil.example/api/mcp/auth_callback',
    'https://claude.ai/some/other/page', 'http://claude.ai/api/mcp/auth_callback',
    'https://claude.ai@evil.example/api/mcp/auth_callback', 'http://localhost.evil.example/callback', 'javascript:alert(1)', '',
  ]) assert.equal(redirectOwner(bad), null, bad);
  assert.equal(redirectOwner('https://gem.example/cb', 'other.example, gem.example')?.host, 'gem.example');
});

test('an unknown address is refused on the page and never sent anything', async () => {
  const r = readAuthorize(await query({}, 'https://evil.example/cb'), ISSUER);
  assert.ok(!r.ok && 'message' in r);
  assert.match(r.message, /evil\.example/);
});

test('an address the client did not register is refused', async () => {
  const r = readAuthorize(await query({ client_id: client('https://chatgpt.com/connector/oauth/x') }), ISSUER);
  assert.ok(!r.ok && 'message' in r);
});

test('only the port may differ on this computer', () => {
  assert.ok(sameRedirect('http://localhost/callback', 'http://localhost:3118/callback'));
  assert.ok(!sameRedirect('http://localhost/callback', 'http://localhost:3118/other'));
  assert.ok(!sameRedirect(CLAUDE, `${CLAUDE}?x=1`));
});

test('without PKCE S256, or for another server, the assistant is told no', async () => {
  const wrong: Record<string, string | null>[] = [
    { code_challenge: null }, { code_challenge_method: 'plain' }, { response_type: 'token' }, { resource: 'https://other.example' },
  ];
  for (const over of wrong) {
    const r = readAuthorize(await query(over), ISSUER);
    assert.ok(!r.ok && 'redirect' in r, JSON.stringify(over));
    const u = new URL(r.redirect);
    assert.equal(u.host, 'claude.ai');
    assert.ok(u.searchParams.get('error'));
    assert.equal(u.searchParams.get('state'), 's1');
    assert.equal(u.searchParams.get('iss'), ISSUER);
  }
});

/* --- Codes and tokens --- */

test('a code becomes tokens once', async () => {
  const { state, grant } = await signedIn();
  const first = await redeemCode(state, grant, NOW + 5);
  assert.ok(first.tokens && first.state);
  assert.equal((await findByAccess(first.state, first.tokens.access, NOW + 6))?.name, 'Claude');
  assert.equal((await redeemCode(first.state, grant, NOW + 6)).tokens, null);
});

test('a code is no good late, or with anything about it changed', async () => {
  const { state, grant } = await signedIn();
  assert.equal((await redeemCode(state, grant, NOW + CODE_SECONDS)).tokens, null);
  for (const over of [{ verifier: 'w'.repeat(50) }, { verifier: '' }, { redirectUri: 'https://x.example' }, { clientId: 'x' }, { code: 'x' }]) {
    assert.equal((await redeemCode(state, { ...grant, ...over }, NOW + 5)).tokens, null, JSON.stringify(over));
  }
});

test('nothing usable is stored: only hashes', async () => {
  const { state, grant } = await signedIn();
  assert.ok(!JSON.stringify(state).includes(grant.code));
  const r = await redeemCode(state, grant, NOW);
  const saved = JSON.stringify(r.state);
  assert.ok(!saved.includes(r.tokens!.access) && !saved.includes(r.tokens!.refresh));
  assert.match(saved, /^\{"rev":2,/, 'the store compares on this prefix');
});

test('an access token runs out, and disconnecting ends it at once', async () => {
  const { state, grant } = await signedIn();
  const r = await redeemCode(state, grant, NOW);
  assert.equal(await findByAccess(r.state!, r.tokens!.access, NOW + ACCESS_SECONDS), null);
  assert.equal(await findByAccess(r.state!, r.tokens!.refresh, NOW), null, 'a refresh token opens nothing');
  const gone = disconnect(r.state!, r.state!.list[0]!.id);
  assert.equal(await findByAccess(gone, r.tokens!.access, NOW), null);
  assert.equal((await redeemRefresh(gone, { refresh: r.tokens!.refresh, clientId: grant.clientId }, NOW)).tokens, null);
});

test('a refresh token is replaced; the old one lasts moments, and a late reuse ends the connection', async () => {
  const { state, grant } = await signedIn();
  const a = await redeemCode(state, grant, NOW);
  const use = (refresh: string) => ({ refresh, clientId: grant.clientId });
  const b = await redeemRefresh(a.state!, use(a.tokens!.refresh), NOW + 100);
  assert.ok(b.tokens);
  // The reply got lost, so it asks again.
  const c = await redeemRefresh(b.state!, use(a.tokens!.refresh), NOW + 101);
  assert.ok(c.tokens);
  // Both answers still work: two devices may have asked together.
  assert.ok((await redeemRefresh(c.state!, use(b.tokens!.refresh), NOW + 200)).tokens);

  const late = await redeemRefresh(c.state!, use(a.tokens!.refresh), NOW + 101 + REFRESH_GRACE_SECONDS);
  assert.equal(late.tokens, null);
  assert.equal(late.state!.list.length, 0);
  assert.equal((await redeemRefresh(a.state!, use(a.tokens!.refresh), NOW + IDLE_SECONDS)).tokens, null);
});

/* --- The protocol --- */

const echo: McpTool = {
  name: 'echo', title: 'Echo', description: 'x', readOnly: true,
  inputSchema: { type: 'object', properties: { day: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } }, required: ['day'] },
  run: async (a) => {
    if (a['day'] === '2026-01-01') throw new Error('column "secret" does not exist');
    if (a['day'] === '2026-01-02') throw new ToolError('Not that day.');
    return String(a['day']);
  },
};
const ctx = { tools: [echo], instructions: 'hi' };
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a wire reply, read field by field
type Reply = { status: number; body: any };
const send = (method: string, params: unknown = {}, headers: Record<string, string> = {}, id: unknown = 1) =>
  handleMcp({ jsonrpc: '2.0', id, method, params }, new Headers(headers), ctx) as Promise<Reply>;
const MODERN = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } };

test('the older opening: initialize, then tools', async () => {
  const r = await send('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(r.body.result.protocolVersion, '2025-06-18');
  assert.equal((await send('initialize', { protocolVersion: '1999-01-01' })).body.result.protocolVersion, '2025-11-25');
  assert.equal((await handleMcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, new Headers(), ctx)).status, 202);
  const list = await send('tools/list', {}, { 'mcp-protocol-version': '2025-06-18' });
  assert.equal(list.body.result.tools[0].name, 'echo');
  assert.equal(list.body.result.resultType, undefined);
});

test('the newer one: no opening, a version on each request', async () => {
  const r = await send('server/discover', MODERN);
  assert.ok(r.body.result.supportedVersions.includes('2026-07-28'));
  for (const field of ['resultType', 'capabilities', 'ttlMs', 'cacheScope']) assert.ok(field in r.body.result, field);
  assert.equal((await send('tools/list', MODERN)).body.result.resultType, 'complete');
  assert.equal((await send('nope', MODERN)).status, 404);
  assert.equal((await send('tools/list', MODERN, { 'mcp-protocol-version': '2025-11-25' })).body.error.code, -32020);
  assert.equal((await send('tools/list', {}, { 'mcp-protocol-version': '2030-01-01' })).body.error.code, -32022);
});

test('bad arguments come back as something to correct, and inner errors stay inside', async () => {
  const call = (args: unknown) => send('tools/call', { name: 'echo', arguments: args });
  assert.deepEqual((await call({ day: '2026-02-03' })).body.result, { content: [{ type: 'text', text: '2026-02-03' }], isError: false });
  assert.match((await call({})).body.result.content[0].text, /required/);
  assert.equal((await call({ day: 'last week' })).body.result.isError, true);
  assert.equal((await call({ day: '2026-01-02' })).body.result.content[0].text, 'Not that day.');
  const inner = (await call({ day: '2026-01-01' })).body.result;
  assert.equal(inner.isError, true);
  assert.ok(!inner.content[0].text.includes('secret'));
  assert.match(checkArgs(echo.inputSchema, { day: '2026-02-03', constructor: 1 })!, /no "constructor"/);
});

/* --- What it may do --- */

const EMPTY = { transactions: [], income: [], cards: [], accounts: [], config: {} } as unknown as Snapshot;
const TODAY = '2026-12-22T18:30:00';

test('everything reads except one tool, and that one only drafts', () => {
  const tools = assistantTools(EMPTY, TODAY, 'Claude');
  assert.equal(tools.length, 9);
  assert.deepEqual(tools.filter((t) => !t.readOnly).map((t) => t.name), ['add_to_inbox']);
  for (const t of tools) assert.ok(t.title !== t.name && t.description, `${t.name} needs a title`);
});

test('a draft leaves blank what it does not recognise, and says so', async () => {
  const d = await makeDraft({ amount: 250, paid_from: 'HDFC Platinum', category: 'Food', said: 'lunch 250' }, 'Claude', TODAY);
  assert.equal(d.method, null);
  assert.ok(d.uncertain.includes('method'));
  assert.deepEqual([d.amount, d.category, d.ts, d.via, d.by, d.heard], ['250', 'Food', TODAY, 'assistant', 'Claude', 'lunch 250']);
  await assert.rejects(makeDraft({ amount: -5 }, 'Claude', TODAY), ToolError);
  await assert.rejects(makeDraft({ amount: 0 }, 'Claude', TODAY), ToolError);
});

test('a retry is the same draft; a different purchase is not', async () => {
  const a = await makeDraft({ amount: 20, category: 'Food' }, 'Claude', TODAY);
  assert.equal((await makeDraft({ amount: 20, category: 'Food' }, 'Claude', '2026-12-22T18:31:10')).id, a.id);
  assert.notEqual((await makeDraft({ amount: 20, category: 'Fuel' }, 'Claude', TODAY)).id, a.id);
});

test('when it was spent: now, a day, or a day and time — never later or long ago', () => {
  assert.equal(draftMoment(undefined, undefined, TODAY), TODAY);
  assert.equal(draftMoment('2026-12-22', undefined, TODAY), TODAY);
  assert.equal(draftMoment('2026-12-20', undefined, TODAY), '2026-12-20T00:00:00');
  assert.equal(draftMoment('2026-12-20', '13:05', TODAY), '2026-12-20T13:05:00');
  assert.throws(() => draftMoment('2026-12-23', undefined, TODAY), /future/);
  assert.throws(() => draftMoment('2025-12-20', undefined, TODAY), /45 days/);
  assert.throws(() => draftMoment('2026-02-30', undefined, TODAY), /real date/);
});
