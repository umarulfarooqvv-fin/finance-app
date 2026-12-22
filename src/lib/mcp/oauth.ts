/* ===========================================================================
   Signing an assistant in (Claude, ChatGPT, Gemini) — OAuth 2.1, by hand.

   Pure: every function takes the stored state and the time, and returns a new
   state. lib/mcp/store does the reading and writing.

   HOW IT GOES. The assistant registers itself, sends the owner's browser to
   /connect, the owner types the PIN, and the assistant gets a one-off code it
   swaps for tokens. PKCE ties the code to whoever started the sign-in.

   TOKENS ARE RANDOM, AND ONLY THEIR HASHES ARE KEPT. Signing them with a key
   derived from the PIN — as the app's own cookies are — would hand every
   assistant something to guess a short PIN from offline. And because each
   request looks its token up, Disconnect works at once.

   WHERE A CODE MAY GO is a short list of known assistants, not whatever a
   client registers: registration is open to anyone by design, so a link that
   looks like this app's own sign-in page could otherwise send the code — and
   with it every figure here — to a stranger.
   =========================================================================== */

export const CODE_SECONDS = 5 * 60;
export const ACCESS_SECONDS = 60 * 60;
/** A replaced refresh token still works this long, for a reply that got lost. */
export const REFRESH_GRACE_SECONDS = 2 * 60;
/** Not used for this long, an assistant has to be connected again. */
export const IDLE_SECONDS = 90 * 24 * 60 * 60;
/** Live tokens kept per connection; several devices may refresh at once. */
const KEEP_TOKENS = 6;
const MAX_CONNECTIONS = 20;

export type Connection = {
  id: string;
  name: string;
  /** The site the sign-in was sent back to — the part that cannot be made up. */
  host: string;
  clientId: string;
  /** IST wall clock. */
  createdAt: string;
  /** Epoch seconds; moves when tokens are renewed, about hourly in use. */
  lastUsed: number;
  code?: { hash: string; challenge: string; redirectUri: string; exp: number };
  access: { hash: string; exp: number }[];
  /** `until` is null while current, and set once replaced. */
  refresh: { hash: string; until: number | null }[];
};

/** `rev` stays FIRST: the store compares on the start of the saved text. */
export type OAuthState = { rev: number; list: Connection[] };

export const EMPTY_STATE: OAuthState = { rev: 0, list: [] };

export function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
}

export async function sha256(text: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('base64url');
}

/* --- Where codes may be sent --------------------------------------------- */

const KNOWN: { name: string; match: (u: URL) => boolean }[] = [
  {
    name: 'Claude',
    match: (u) => (u.host === 'claude.ai' || u.host === 'claude.com') && u.pathname === '/api/mcp/auth_callback',
  },
  {
    name: 'ChatGPT',
    match: (u) => u.host === 'chatgpt.com'
      && (u.pathname === '/connector_platform_oauth_redirect' || /^\/connector\/oauth\/[\w-]+$/.test(u.pathname)),
  },
];

const isLoopback = (u: URL) => u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');

function parseUrl(s: string): URL | null {
  try {
    const u = new URL(s);
    return u.hash || u.username || u.password ? null : u;
  } catch {
    return null;
  }
}

/** Whose address this is, or null for one that is not allowed. */
export function redirectOwner(uri: string, extraHosts = ''): { host: string; name: string | null } | null {
  const u = parseUrl(uri);
  if (!u) return null;
  // An assistant running on the owner's own computer, such as Claude Code.
  if (isLoopback(u)) return { host: 'this computer', name: null };
  if (u.protocol !== 'https:') return null;
  const known = KNOWN.find((k) => k.match(u));
  if (known) return { host: u.host, name: known.name };
  const extra = extraHosts.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  return extra.includes(u.host) ? { host: u.host, name: null } : null;
}

/** The same address; on this computer the port is picked afresh each time. */
export function sameRedirect(registered: string, given: string): boolean {
  if (registered === given) return true;
  const a = parseUrl(registered);
  const b = parseUrl(given);
  return Boolean(a && b && isLoopback(a) && isLoopback(b)
    && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search);
}

/* --- Registration ---------------------------------------------------------
   The client id IS the registration, encoded. Anyone may register, so storing
   it would let anyone fill the database, and signing it would prove nothing a
   fresh registration could not. redirectOwner is what protects the code. */

type Client = { name: string; redirects: string[] };

export function registerClient(body: unknown): { ok: true; clientId: string; client: Client } | { ok: false; error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as { client_name?: unknown; redirect_uris?: unknown };
  const redirects = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
  const good = redirects.every((r) => {
    if (typeof r !== 'string' || r.length > 400) return false;
    const u = parseUrl(r);
    return u !== null && (u.protocol === 'https:' || isLoopback(u));
  });
  if (redirects.length === 0 || redirects.length > 5 || !good) {
    return { ok: false, error: 'redirect_uris must be one to five https addresses.' };
  }
  const name = cleanName(b.client_name);
  const client = { name, redirects: redirects as string[] };
  return { ok: true, client, clientId: `pfm1.${Buffer.from(JSON.stringify(client)).toString('base64url')}` };
}

const cleanName = (n: unknown) =>
  (typeof n === 'string' ? n.replace(/[^\p{L}\p{N} .()'-]/gu, '').trim().slice(0, 40) : '') || 'An assistant';

export function readClient(clientId: string): Client | null {
  if (!clientId.startsWith('pfm1.') || clientId.length > 4000) return null;
  try {
    const c = JSON.parse(Buffer.from(clientId.slice(5), 'base64url').toString()) as Partial<Client>;
    if (!Array.isArray(c.redirects) || !c.redirects.every((r) => typeof r === 'string')) return null;
    return { name: cleanName(c.name), redirects: c.redirects };
  } catch {
    return null;
  }
}

/* --- The sign-in request -------------------------------------------------- */

export type AuthorizeRequest = {
  clientId: string;
  redirectUri: string;
  state: string | null;
  challenge: string;
  name: string;
  host: string;
};

export type AuthorizeResult =
  | { ok: true; request: AuthorizeRequest }
  /** Said on the page: the address itself is not trusted, so nothing is sent to it. */
  | { ok: false; message: string }
  /** Told to the assistant, at its own address. */
  | { ok: false; redirect: string };

/** An answer to the assistant, carrying `iss` as the metadata promises. */
export function answerUrl(redirectUri: string, issuer: string, state: string | null, params: Record<string, string>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  if (state !== null) u.searchParams.set('state', state);
  u.searchParams.set('iss', issuer);
  return u.toString();
}

export const mcpUrl = (issuer: string) => `${issuer}/api/mcp`;

export function resourceOk(resource: string | null, issuer: string): boolean {
  return resource === null || [mcpUrl(issuer), issuer, `${issuer}/`].includes(resource);
}

export function readAuthorize(q: URLSearchParams, issuer: string, extraHosts = ''): AuthorizeResult {
  const clientId = q.get('client_id') ?? '';
  const redirectUri = q.get('redirect_uri') ?? '';
  const client = readClient(clientId);
  if (!client) return { ok: false, message: 'This sign-in link is not complete. Start again from the assistant.' };
  if (!client.redirects.some((r) => sameRedirect(r, redirectUri))) {
    return { ok: false, message: 'This sign-in link does not match the assistant that asked for it. Start again from the assistant.' };
  }
  const owner = redirectOwner(redirectUri, extraHosts);
  if (!owner) {
    return {
      ok: false,
      message: `This would send access to ${parseUrl(redirectUri)?.host ?? 'an unknown address'}, which is not an assistant this app knows. `
        + 'If you did not start this yourself, close the page. If you did, add that address to MCP_REDIRECT_HOSTS in the app’s settings on Vercel.',
    };
  }

  const state = q.get('state');
  const refuse = (error: string, description: string): AuthorizeResult =>
    ({ ok: false, redirect: answerUrl(redirectUri, issuer, state, { error, error_description: description }) });
  if (q.get('response_type') !== 'code') return refuse('unsupported_response_type', 'Only the code flow is supported.');
  const challenge = q.get('code_challenge') ?? '';
  if (q.get('code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(challenge)) {
    return refuse('invalid_request', 'PKCE with S256 is required.');
  }
  if (!resourceOk(q.get('resource'), issuer)) return refuse('invalid_target', 'That is not this server.');

  return {
    ok: true,
    request: { clientId, redirectUri, state, challenge, name: owner.name ?? client.name, host: owner.host },
  };
}

/* --- Codes and tokens ------------------------------------------------------ */

/** Sign-ins never finished, and connections left unused, drop out. */
function prune(list: Connection[], now: number): Connection[] {
  return list.filter((c) => (c.refresh.length ? c.lastUsed + IDLE_SECONDS > now : (c.code?.exp ?? 0) > now));
}

const next = (s: OAuthState, list: Connection[]): OAuthState => ({ rev: s.rev + 1, list });

export async function grantCode(
  s: OAuthState, req: AuthorizeRequest, now: number, createdAt: string,
): Promise<{ state: OAuthState; code: string }> {
  const code = randomToken();
  const made: Connection = {
    id: randomToken().slice(0, 12),
    name: req.name,
    host: req.host,
    clientId: req.clientId,
    createdAt,
    lastUsed: now,
    code: { hash: await sha256(code), challenge: req.challenge, redirectUri: req.redirectUri, exp: now + CODE_SECONDS },
    access: [],
    refresh: [],
  };
  return { state: next(s, [made, ...prune(s.list, now)].slice(0, MAX_CONNECTIONS)), code };
}

export type Tokens = { access: string; refresh: string };
export type GrantResult = { state: OAuthState | null; tokens: Tokens | null };

const REFUSED: GrantResult = { state: null, tokens: null };

async function issue(c: Connection, now: number): Promise<{ connection: Connection; tokens: Tokens }> {
  const tokens = { access: randomToken(), refresh: randomToken() };
  const { code: _used, ...rest } = c;
  return {
    tokens,
    connection: {
      ...rest,
      lastUsed: now,
      access: [{ hash: await sha256(tokens.access), exp: now + ACCESS_SECONDS }, ...c.access.filter((a) => a.exp > now)].slice(0, KEEP_TOKENS),
      refresh: [{ hash: await sha256(tokens.refresh), until: null }, ...c.refresh].slice(0, KEEP_TOKENS),
    },
  };
}

const swap = (s: OAuthState, c: Connection, now: number) => next(s, prune(s.list.map((x) => (x.id === c.id ? c : x)), now));

export async function redeemCode(
  s: OAuthState,
  g: { code: string; verifier: string; redirectUri: string; clientId: string },
  now: number,
): Promise<GrantResult> {
  const hash = await sha256(g.code);
  const c = s.list.find((x) => x.code?.hash === hash);
  if (!c?.code || c.code.exp <= now) return REFUSED;
  if (c.clientId !== g.clientId || c.code.redirectUri !== g.redirectUri) return REFUSED;
  if (!/^[\w.~-]{43,128}$/.test(g.verifier) || (await sha256(g.verifier)) !== c.code.challenge) return REFUSED;
  const { connection, tokens } = await issue(c, now);
  return { state: swap(s, connection, now), tokens };
}

export async function redeemRefresh(
  s: OAuthState, g: { refresh: string; clientId: string }, now: number,
): Promise<GrantResult> {
  const hash = await sha256(g.refresh);
  const c = s.list.find((x) => x.refresh.some((r) => r.hash === hash));
  if (!c || c.clientId !== g.clientId || c.lastUsed + IDLE_SECONDS <= now) return REFUSED;
  const held = c.refresh.find((r) => r.hash === hash)!;
  // Long since replaced, and used again: a copy is loose. End the connection.
  if (held.until !== null && held.until <= now) return { state: next(s, s.list.filter((x) => x.id !== c.id)), tokens: null };
  const retired = {
    ...c,
    refresh: c.refresh.map((r) => (r.hash === hash ? { ...r, until: r.until ?? now + REFRESH_GRACE_SECONDS } : r)),
  };
  const { connection, tokens } = await issue(retired, now);
  return { state: swap(s, connection, now), tokens };
}

export async function findByAccess(s: OAuthState, token: string, now: number): Promise<Connection | null> {
  const hash = await sha256(token);
  return s.list.find((c) => c.access.some((a) => a.hash === hash && a.exp > now)) ?? null;
}

export function disconnect(s: OAuthState, id: string): OAuthState {
  return next(s, s.list.filter((c) => c.id !== id));
}
