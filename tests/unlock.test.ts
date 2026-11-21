import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import proxy from '../src/proxy.ts';
import { sessionToken } from '@/lib/auth';
import { awakeToken, awakeValid, readChallenge, relockMinutes, safeNext, signChallenge } from '@/lib/unlock';
import { deviceName, relyingParty } from '@/lib/passkeys';

/* ===========================================================================
   Face ID / fingerprint unlock, and locking again when idle (lib/unlock,
   src/proxy.ts). The passkey signature itself is @simplewebauthn's to check;
   what is ours is who gets past the gate, and when.
   =========================================================================== */

const PIN = 'test-pin-1234';
const NOW = Math.floor(Date.now() / 1000);

async function asDevice(path: string, cookies: Record<string, string>) {
  process.env['APP_ACCESS_KEY'] = PIN;
  const cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  return proxy(new Request(`https://example.com${path}`, { headers: { cookie } }));
}
const through = (r: Response) => r.headers.get('x-middleware-next') === '1';

describe('the signed "unlocked recently" token', () => {
  test('valid until it runs out, and not a second after', async () => {
    const t = await awakeToken(PIN, NOW, 5);
    assert.equal(await awakeValid(t, PIN, NOW + 299), true);
    assert.equal(await awakeValid(t, PIN, NOW + 300), false);
  });

  test('cannot be stretched or made with another PIN', async () => {
    const t = await awakeToken(PIN, NOW, 5);
    const [, sig] = t.split('.');
    assert.equal(await awakeValid(`${NOW + 99999}.${sig}`, PIN, NOW), false, 'a later expiry with the old signature');
    assert.equal(await awakeValid(await awakeToken('other', NOW, 5), PIN, NOW), false);
    assert.equal(await awakeValid('garbage', PIN, NOW), false);
  });

  test('a passkey challenge comes back only unaltered and within five minutes', async () => {
    const s = await signChallenge(PIN, 'abc_DEF-123', NOW);
    assert.equal(await readChallenge(s, PIN, NOW + 10), 'abc_DEF-123');
    assert.equal(await readChallenge(s, PIN, NOW + 301), null);
    assert.equal(await readChallenge(s.replace('abc', 'xyz'), PIN, NOW), null);
  });
});

describe('the proxy, on a device with Face ID on', () => {
  test('a device WITHOUT a passkey is exactly as before — no idle lock', async () => {
    assert.ok(through(await asDevice('/cards', { app_session: await sessionToken(PIN) })));
  });

  test('recently unlocked: let through, and the idle window renewed', async () => {
    const res = await asDevice('/cards', {
      app_session: await sessionToken(PIN), app_relock: '5', app_awake: await awakeToken(PIN, NOW, 5),
    });
    assert.ok(through(res));
    assert.match(res.headers.get('Set-Cookie') ?? '', /^app_awake=\d{10}\.[0-9a-f]{64}; HttpOnly; SameSite=Lax; Secure; Max-Age=300; Path=\//);
  });

  test('idle too long: back to the lock screen, remembering the page', async () => {
    const res = await asDevice('/cards/Scapia?x=1', { app_session: await sessionToken(PIN), app_relock: '5' });
    assert.equal(res.status, 307);
    assert.equal(res.headers.get('Location'), 'https://example.com/lock?next=%2Fcards%2FScapia%3Fx%3D1');
  });

  test('an expired token counts as idle; an API call gets 401 JSON saying so', async () => {
    const res = await asDevice('/api/awake', {
      app_session: await sessionToken(PIN), app_relock: '5', app_awake: await awakeToken(PIN, NOW - 600, 5),
    });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { ok: false, error: 'Locked', relock: true });
  });

  test('the lock screen and the passkey sign-in stay reachable while locked', async () => {
    for (const path of ['/lock', '/api/lock', '/api/lock/passkey']) {
      assert.ok(through(await asDevice(path, { app_relock: '5' })), path);
    }
  });

  test('adding a passkey is NOT reachable without the PIN — that would undo the lock', async () => {
    assert.equal((await asDevice('/api/passkey/register', {})).status, 401);
  });
});

describe('the small parts', () => {
  test('after unlocking, only a path in this app — never another site', () => {
    assert.equal(safeNext('/cards?x=1'), '/cards?x=1');
    for (const bad of ['https://evil.example', '//evil.example', '/\\evil.example', '/lock', undefined, 3]) {
      assert.equal(safeNext(bad), '/', String(bad));
    }
  });

  test('idle minutes: 5 by default, 1–240 if set', () => {
    assert.equal(relockMinutes({}), 5);
    assert.equal(relockMinutes({ APP_RELOCK_MINUTES: '2' }), 2);
    assert.equal(relockMinutes({ APP_RELOCK_MINUTES: '0' }), 5);
    assert.equal(relockMinutes({ APP_RELOCK_MINUTES: 'x' }), 5);
  });

  test('the site and origin a passkey belongs to, from the request', () => {
    const h = new Headers({ 'x-forwarded-host': 'finance.example.com', 'x-forwarded-proto': 'https' });
    assert.deepEqual(relyingParty(h), { rpId: 'finance.example.com', origin: 'https://finance.example.com' });
    assert.deepEqual(relyingParty(new Headers({ host: 'localhost:3002' })), { rpId: 'localhost', origin: 'http://localhost:3002' });
  });

  test('devices are named for people', () => {
    assert.equal(deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)'), 'iPhone');
    assert.equal(deviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)'), 'Mac');
  });
});
