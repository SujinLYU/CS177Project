import test from 'node:test';
import assert from 'node:assert/strict';
import { createGoogleIdTokenVerifier } from '../supabase/functions/_shared/google-id-token.mjs';
import { PIP_GOOGLE_CLIENT_ID } from '../supabase/functions/_shared/google-auth-config.mjs';

const NOW = 1796070000000;
const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const secondPair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const publicJwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'google-key-one', use: 'sig', alg: 'RS256' };
const secondJwk = { ...(await crypto.subtle.exportKey('jwk', secondPair.publicKey)), kid: 'google-key-two', use: 'sig', alg: 'RS256' };
const claims = (overrides = {}) => ({ iss: 'https://accounts.google.com', aud: PIP_GOOGLE_CLIENT_ID, sub: '123456789012345678901', email: 'Reviewer@Example.com', email_verified: true, iat: Math.floor(NOW / 1000) - 10, exp: Math.floor(NOW / 1000) + 3590, ...overrides });
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
async function sign(payload = claims(), header = { alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' }, privateKey = pair.privateKey) {
  const unsigned = `${encode(header)}.${encode(payload)}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(unsigned));
  return `${unsigned}.${Buffer.from(signature).toString('base64url')}`;
}
function fixture({ fetchImpl, ...options } = {}) {
  const requests = [];
  const verify = createGoogleIdTokenVerifier({ now: () => NOW, ...options, fetchImpl: async (url, request) => { requests.push({ url, request }); return fetchImpl ? fetchImpl(url, request) : new Response(JSON.stringify({ keys: [publicJwk] }), { headers: { 'Cache-Control': 'public, max-age=3600' } }); } });
  return { verify, requests };
}

test('Google verifier accepts valid RS256 claims only for the fixed app and emits only verified identity', async () => {
  const { verify, requests } = fixture(); const token = await sign();
  assert.deepEqual(await verify(token), { sub: claims().sub, email: 'reviewer@example.com' });
  assert.deepEqual(await verify(await sign(claims({ iss: 'accounts.google.com', aud: [PIP_GOOGLE_CLIENT_ID], azp: PIP_GOOGLE_CLIENT_ID }))), { sub: claims().sub, email: 'reviewer@example.com' });
  assert.equal(requests.length, 1); assert.equal(requests[0].url, 'https://www.googleapis.com/oauth2/v3/certs');
  assert.equal(requests[0].request.redirect, 'error'); assert.ok(requests[0].request.signal instanceof AbortSignal);
  assert.doesNotMatch(JSON.stringify(requests), /Reviewer|123456789012345678901|Bearer/);
});

test('wrong audience, issuer, authorized party, time, subject and unverified email fail before any key request', async () => {
  for (const changes of [
    { iss: 'https://attacker.example' }, { aud: 'different-client' }, { aud: [PIP_GOOGLE_CLIENT_ID, 'other-client'] }, { azp: 'different-client' },
    { exp: Math.floor(NOW / 1000) }, { exp: '9999999999' }, { iat: Math.floor(NOW / 1000) + 61 }, { iat: null }, { exp: Math.floor(NOW / 1000) + 86400 },
    { nbf: Math.floor(NOW / 1000) + 60 }, { sub: '' }, { sub: 'x'.repeat(256) }, { sub: 123 },
    { email_verified: false }, { email_verified: 'true' }, { email: 'Name <reviewer@example.com>' }, { email: 'bad\r\n@example.com' },
  ]) {
    const { verify, requests } = fixture();
    await assert.rejects(verify(await sign(claims(changes))), { code: 'google_auth_required' }); assert.equal(requests.length, 0);
  }
});

test('signature forgery, unsigned and algorithm-confusion tokens and attacker key URLs are rejected', async () => {
  const { verify, requests } = fixture(); const good = await sign();
  await verify(good);
  const forged = good.split('.'); forged[1] = encode(claims({ email: 'attacker@example.com' }));
  await assert.rejects(verify(forged.join('.')), { code: 'google_auth_required' });
  await assert.rejects(verify(await sign(claims(), { alg: 'RS256', kid: publicJwk.kid }, secondPair.privateKey)), { code: 'google_auth_required' });
  for (const header of [{ alg: 'none', kid: publicJwk.kid }, { alg: 'HS256', kid: publicJwk.kid }, { alg: 'RS256', kid: publicJwk.kid, jku: 'https://attacker.example/jwks' }, { alg: 'RS256', kid: publicJwk.kid, jwk: publicJwk }, { alg: 'RS256', kid: publicJwk.kid, crit: [] }]) await assert.rejects(verify(await sign(claims(), header)), { code: 'google_auth_required' });
  for (const token of ['', 'eyJhbGciOiJub25lIn0.e30.', good + '.extra', 'a'.repeat(16385), 'a.b.c', `=${good}`]) await assert.rejects(verify(token), { code: 'google_auth_required' });
  assert.equal(requests.length, 1);
});

test('key fetch is single-flight; unknown key IDs cannot force unbounded refreshes', async () => {
  const { verify, requests } = fixture(); const token = await sign();
  const identities = await Promise.all(Array.from({ length: 20 }, () => verify(token)));
  assert.equal(identities.length, 20); assert.equal(requests.length, 1);
  for (let index = 0; index < 5; index++) await assert.rejects(verify(await sign(claims(), { alg: 'RS256', kid: `unknown-${index}` })), { code: 'google_auth_required' });
  assert.equal(requests.length, 1);
});

test('Google key rotation refreshes a new key once after cooldown', async () => {
  let clock = NOW; let calls = 0;
  const { verify } = fixture({ now: () => clock, fetchImpl: async () => new Response(JSON.stringify({ keys: ++calls === 1 ? [publicJwk] : [publicJwk, secondJwk] }), { headers: { 'Cache-Control': 'max-age=3600' } }) });
  await verify(await sign()); clock += 61000;
  await verify(await sign(claims(), { alg: 'RS256', kid: secondJwk.kid }, secondPair.privateKey));
  assert.equal(calls, 2);
});

test('expired key cache fails closed on network failure and throttles retries', async () => {
  let clock = NOW; let calls = 0;
  const { verify } = fixture({ now: () => clock, fetchImpl: async () => { calls++; if (calls > 1) throw new Error('private diagnostic'); return new Response(JSON.stringify({ keys: [publicJwk] }), { headers: { 'Cache-Control': 'max-age=60' } }); } });
  const token = await sign(); await verify(token); clock += 61000;
  for (let index = 0; index < 5; index++) await assert.rejects(verify(token), (error) => error.code === 'google_auth_unavailable' && !error.message.includes('private diagnostic'));
  assert.equal(calls, 2);
});

test('malformed, oversized, duplicate and inappropriate JWKS data fail closed', async () => {
  const cases = [
    () => new Response('provider secret', { status: 500 }),
    () => new Response('{invalid JSON'),
    () => new Response(JSON.stringify({ keys: [publicJwk, publicJwk] })),
    () => new Response(JSON.stringify({ keys: [{ ...publicJwk, kty: 'oct' }] })),
    () => new Response(JSON.stringify({ keys: [{ ...publicJwk, alg: 'HS256' }] })),
    () => new Response(JSON.stringify({ keys: [{ ...publicJwk, d: 'private-material' }] })),
    () => new Response(JSON.stringify({ keys: [{ ...publicJwk, n: 'abc' }] })),
    () => new Response('x'.repeat(65537)),
    () => new Response('{}', { headers: { 'Content-Length': '999999999' } }),
  ];
  for (const response of cases) {
    const { verify } = fixture({ fetchImpl: async () => response() });
    await assert.rejects(verify(await sign()), (error) => error.code === 'google_auth_unavailable' && !/provider secret|private-material/.test(error.message));
  }
});
