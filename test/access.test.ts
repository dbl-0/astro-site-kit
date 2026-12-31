import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createAccessVerifier, jwtFromRequest } from '../src/access.ts';

const realFetch = globalThis.fetch;
const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) };
const pair = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
const other = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k1', use: 'sig' };

let fetched: string[];
beforeEach(() => {
  fetched = [];
  globalThis.fetch = (async (url: string) => {
    fetched.push(url);
    return Response.json({ keys: [jwk] });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const b64 = (v: Uint8Array | string) => Buffer.from(v).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
const claims = () => ({ iss: 'https://team.cloudflareaccess.com', aud: ['app'], exp: now() + 60 });
async function sign(payload: object, header: object = { alg: 'RS256', kid: 'k1' }, key = pair.privateKey) {
  const head = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(payload))}`;
  return `${head}.${b64(new Uint8Array(await crypto.subtle.sign(algorithm.name, key, Buffer.from(head))))}`;
}

test('accepts a user and a service token, fetching the keys once', async () => {
  const verify = createAccessVerifier('team');
  assert.deepEqual(await verify(await sign({ ...claims(), email: 'a@b.co' }), 'app'), { kind: 'user', email: 'a@b.co' });
  assert.deepEqual(await verify(await sign({ ...claims(), common_name: 'probe' }), ['x', 'app']), { kind: 'service', principal: 'probe' });
  assert.deepEqual(fetched, ['https://team.cloudflareaccess.com/cdn-cgi/access/certs']);
});

test('refuses every bad token', async () => {
  const verify = createAccessVerifier('team');
  const user = { ...claims(), email: 'a@b.co' };
  const bad = [
    'nonsense', 'a.b.c',
    // JSON that is not an object: null in the header, then in the payload.
    'bnVsbA.bnVsbA.x', `${(await sign(user)).split('.')[0]}.bnVsbA.x`, `${(await sign(user)).split('.')[0]}.W10.x`,
    // A signature that isn't base64.
    (await sign(user)).replace(/[^.]+$/, '!!!'),
    await sign({ ...user, aud: 'other' }),
    await sign({ ...user, iss: 'https://evil.cloudflareaccess.com' }),
    await sign({ ...user, exp: now() - 1 }),
    await sign({ ...user, exp: undefined }),
    await sign({ ...user, nbf: now() + 600 }),
    await sign(claims()),
    await sign(user, { alg: 'none', kid: 'k1' }),
    await sign(user, { alg: 'RS256' }),
    await sign(user, { alg: 'RS256', kid: 'unknown' }),
    await sign(user, undefined, other.privateKey),
  ];
  for (const token of bad) assert.equal(await verify(token, 'app'), null, token);
});

test('an unknown kid cannot force repeated key fetches', async () => {
  const verify = createAccessVerifier('team');
  const forged = await sign({ ...claims(), email: 'a@b.co' }, { alg: 'RS256', kid: 'unknown' });
  for (let i = 0; i < 5; i++) await verify(forged, 'app');
  assert.equal(fetched.length, 1);
});

test('a rotated key is picked up after a minute, without waiting for the cache to expire', async () => {
  const verify = createAccessVerifier('team');
  const user = { ...claims(), exp: now() + 600, email: 'a@b.co' };
  assert.ok(await verify(await sign(user), 'app'));
  const rotated = { ...(await crypto.subtle.exportKey('jwk', other.publicKey)), kid: 'k2', use: 'sig' };
  globalThis.fetch = (async () => Response.json({ keys: [rotated] })) as typeof fetch;
  const token = await sign(user, { alg: 'RS256', kid: 'k2' }, other.privateKey);
  assert.equal(await verify(token, 'app'), null);
  const later = Date.now() + 61_000;
  mock.method(Date, 'now', () => later);
  try {
    assert.deepEqual(await verify(token, 'app'), { kind: 'user', email: 'a@b.co' });
  } finally {
    mock.restoreAll();
  }
});

test('throws when the keys cannot be fetched, so callers can answer 503', async () => {
  globalThis.fetch = (async () => new Response('', { status: 502 })) as typeof fetch;
  await assert.rejects(createAccessVerifier('team')(await sign({ ...claims(), email: 'a@b.co' }), 'app'), /502/);
});

test('jwtFromRequest prefers the header, then the cookie', () => {
  const req = (headers: HeadersInit) => new Request('https://example.test', { headers });
  assert.equal(jwtFromRequest(req({ 'Cf-Access-Jwt-Assertion': 'h', Cookie: 'CF_Authorization=c' })), 'h');
  assert.equal(jwtFromRequest(req({ Cookie: 'a=1; CF_Authorization=c' })), 'c');
  assert.equal(jwtFromRequest(req({})), null);
});
