import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { createGoogleService, GoogleServiceError } from '../desktop/google-service.mjs';

const CLIENT = '123456-testclient.apps.googleusercontent.com';
const EMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events.owned';
const SCOPE = `openid email ${EMAIL_SCOPE} ${CALENDAR_SCOPE}`;
const ACCOUNT = { sub: '12345678901234567890', email: 'owner@example.com' };
const NOW = Date.parse('2026-11-30T20:00:00Z');
const idToken = (account = ACCOUNT, claims = {}) => [Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'synthetic-key' })).toString('base64url'), Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', aud: CLIENT, sub: account.sub, email: account.email, email_verified: true, iat: NOW / 1000, exp: NOW / 1000 + 3600, ...claims })).toString('base64url'), 'synthetic-signature'].join('.');
const EMAIL = { requestId: 'email-request-00000001', accountEmail: ACCOUNT.email, to: ['person@example.com'], subject: 'Meeting follow-up · 你好', body: 'Thanks for meeting.\nPlease review the notes.' };
const EVENT = { requestId: 'calendar-request-000001', accountEmail: ACCOUNT.email, title: 'Project review', description: 'Review the updated prototype with our team.', start: '2026-12-01T13:00:00-08:00', end: '2026-12-01T13:30:00-08:00', timeZone: 'America/Los_Angeles' };
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
function connected(overrides = {}) { return { version: 1, clientId: CLIENT, account: ACCOUNT, tokens: { accessToken: 'test-access-token', refreshToken: 'test-refresh-token', expiresAt: NOW + 3600000, scopes: SCOPE.split(' ') }, journal: [], ...overrides }; }
function memory(initial = null) {
  let current = structuredClone(initial); const saves = [];
  return { async load() { return structuredClone(current); }, async save(value) { current = structuredClone(value); saves.push(structuredClone(value)); }, value() { return structuredClone(current); }, saves };
}
function service(options = {}) { return createGoogleService({ clientId: CLIENT, storage: memory(), openExternal: async () => {}, now: () => NOW, fetchImpl: async () => { throw new Error('Unexpected network request in test'); }, ...options }); }
function localRequest(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { headers }, (response) => { let body = ''; response.setEncoding('utf8'); response.on('data', (part) => { body += part; }); response.on('end', () => resolve({ status: response.statusCode, body })); });
    request.on('error', reject);
  });
}
async function login({ scopes = SCOPE, profile = { ...ACCOUNT, email_verified: true }, storage = memory(), inspect, token = {}, ...options } = {}) {
  let auth; let callbackResponse;
  const calls = [];
  const instance = service({ storage, ...options, openExternal: async (url) => {
    auth = new URL(url); if (inspect) await inspect(auth);
    const callback = new URL(auth.searchParams.get('redirect_uri')); callback.searchParams.set('state', auth.searchParams.get('state')); callback.searchParams.set('code', 'test-authorization-code');
    callbackResponse = localRequest(callback); await callbackResponse;
  }, fetchImpl: async (url, request) => {
    calls.push({ url, request });
    if (url === 'https://oauth2.googleapis.com/token') return json({ access_token: 'new-access-token', refresh_token: 'new-refresh-token', id_token: idToken(profile), token_type: 'Bearer', expires_in: 3600, scope: scopes, ...token });
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') return json(profile);
    throw new Error('Unexpected Google URL');
  } });
  let status;
  try { status = await instance.connect(); }
  catch (error) { if (callbackResponse) assert.equal((await callbackResponse).status, 400); throw error; }
  const callback = await callbackResponse; assert.equal(callback.status, 200);
  return { instance, status, auth, calls, storage, callback };
}

test('status is redacted, missing setup blocks execution, and storage can recover after unlock', async () => {
  const store = memory(connected());
  const instance = service({ storage: store });
  assert.deepEqual(await instance.getStatus(), { configured: true, connected: true, connecting: false, email: ACCOUNT.email, capabilities: { sendEmail: true, addCalendarEvent: true } });
  assert.doesNotMatch(JSON.stringify(await instance.getStatus()), /access-token|refresh-token|journal/);
  await assert.rejects(service({ clientId: '' }).connect(), { code: 'not_configured' });
  let locked = true;
  const recoverable = service({ storage: { load() { if (locked) throw new Error('Private keychain diagnostic'); return null; }, save() {} } });
  await assert.rejects(recoverable.getStatus(), (error) => error.code === 'storage_unavailable' && !error.message.includes('Private'));
  locked = false; assert.equal((await recoverable.getStatus()).connected, false);
});

test('native OAuth uses PKCE and strict loopback callback, verifies userinfo, and stores tokens privately', async () => {
  const result = await login({ inspect: async (auth) => {
    assert.equal(auth.origin + auth.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(auth.searchParams.get('access_type'), 'offline');
    assert.equal(auth.searchParams.get('scope'), SCOPE);
    const callback = new URL(auth.searchParams.get('redirect_uri'));
    assert.equal(callback.hostname, '127.0.0.1'); assert.notEqual(callback.port, '0');
    callback.searchParams.set('code', 'attacker-code'); callback.searchParams.set('state', 'wrong-state');
    assert.equal((await localRequest(callback)).status, 400);
    callback.searchParams.set('state', auth.searchParams.get('state'));
    assert.equal((await localRequest(callback, { Host: 'attacker.example' })).status, 400);
    callback.pathname = '/wrong'; assert.equal((await localRequest(callback)).status, 400);
    callback.pathname = '/oauth2/callback'; callback.searchParams.append('code', 'duplicate'); assert.equal((await localRequest(callback)).status, 400);
  } });
  const form = new URLSearchParams(result.calls[0].request.body);
  assert.equal(form.get('client_secret'), null);
  assert.equal(form.get('client_id'), CLIENT); assert.equal(form.get('code'), 'test-authorization-code');
  assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), result.auth.searchParams.get('code_challenge'));
  assert.equal(result.calls[1].request.headers.Authorization, 'Bearer new-access-token');
  assert.equal(result.calls[0].request.redirect, 'error');
  assert.equal(result.storage.value().tokens.refreshToken, 'new-refresh-token');
  assert.equal(result.status.connected, true); assert.equal(result.status.connecting, false);
  assert.doesNotMatch(JSON.stringify(result.status), /new-access|new-refresh|authorization-code/);
  assert.match(result.callback.body, /Google is connected/);
});

test('Desktop client secret is validated and included only in token exchange, never public output or stored state', async () => {
  for (const clientSecret of ['', 'bad\nsecret', ' secret', 'a'.repeat(2049), 123]) assert.throws(() => service({ clientSecret }), { code: 'not_configured' });
  const registrationSecret = 'test-desktop-client-secret';
  const result = await login({ clientSecret: registrationSecret });
  assert.equal(new URLSearchParams(result.calls[0].request.body).get('client_secret'), registrationSecret);
  assert.doesNotMatch(result.auth.href, /client_secret|test-desktop-client-secret/);
  assert.doesNotMatch(JSON.stringify({ status: result.status, storage: result.storage.value(), page: result.callback.body }), /test-desktop-client-secret/);
});

test('missing-client-secret error is recognized safely and callback shows actual failure', async () => {
  for (const problem of [
    { error: 'invalid_request', error_description: 'client_secret is missing. private-value-must-not-escape' },
    { error: 'invalid_client', error_description: 'client_secret is missing. private-value-must-not-escape' },
    { error: 'invalid_request', error_description: `client_secret is missing. ${'x'.repeat(9000)}` },
  ]) {
    let callbackResponse;
    const store = memory();
    const instance = service({ storage: store, openExternal: async (authUrl) => {
      const auth = new URL(authUrl); const callback = new URL(auth.searchParams.get('redirect_uri'));
      callback.searchParams.set('state', auth.searchParams.get('state')); callback.searchParams.set('code', 'test-code'); callbackResponse = localRequest(callback); await callbackResponse;
    }, fetchImpl: async () => json(problem, 400) });
    const expected = problem.error === 'invalid_request' && problem.error_description.length < 8192 ? 'oauth_client_secret_required' : 'oauth_failed';
    await assert.rejects(instance.connect(), (error) => error.code === expected && !error.message.includes('private-value'));
    const callback = await callbackResponse;
    assert.equal(callback.status, 400); assert.doesNotMatch(callback.body, /Google is connected|private-value|test-code/);
    if (expected === 'oauth_client_secret_required') assert.match(callback.body, /requires its client secret/);
    assert.equal(store.value(), null);
  }
});

test('partial Google consent exposes only granted capabilities; identity and verification are required', async () => {
  const partial = await login({ scopes: `openid https://www.googleapis.com/auth/userinfo.email ${CALENDAR_SCOPE}` });
  assert.deepEqual(partial.status.capabilities, { sendEmail: false, addCalendarEvent: true });
  await assert.rejects(partial.instance.sendEmail(EMAIL), { code: 'permissions_missing' });
  const deniedStore = memory();
  await assert.rejects(login({ storage: deniedStore, scopes: `openid email ${EMAIL_SCOPE}`, profile: { ...ACCOUNT, email_verified: false } }), { code: 'oauth_failed' });
  assert.equal(deniedStore.value(), null);
  await assert.rejects(login({ scopes: `${EMAIL_SCOPE} ${CALENDAR_SCOPE}` }), { code: 'permissions_missing' });
  const identityOnly = await login({ scopes: 'openid email' });
  assert.equal(identityOnly.status.connected, true);
  assert.deepEqual(identityOnly.status.capabilities, { sendEmail: false, addCalendarEvent: false });
  assert.deepEqual(await identityOnly.instance.getBackendCredential(), { idToken: idToken(ACCOUNT), accountEmail: ACCOUNT.email });
  assert.doesNotMatch(JSON.stringify(identityOnly.status), /idToken|synthetic-signature/);
});

test('Google ID tokens are bound to client, issuer, verified account and expiration before storage', async () => {
  for (const claims of [{ aud: 'another-client' }, { azp: 'another-client' }, { sub: 'another-account' }, { email: 'another@example.com' }, { email_verified: false }, { iss: 'https://attacker.example' }, { exp: NOW / 1000 - 1 }, { iat: NOW / 1000 + 3600 }]) {
    const store = memory();
    await assert.rejects(login({ storage: store, token: { id_token: idToken(ACCOUNT, claims) } }), { code: 'reconnect_required' });
    assert.equal(store.value(), null);
  }
});

test('legacy Google connections acquire an ID token with one shared refresh and preserve the delivery journal', async () => {
  const initial = connected(); const store = memory(initial); let tokenRequests = 0; let identities = 0;
  const instance = service({ storage: store, fetchImpl: async (url) => {
    if (url.endsWith('/token')) { tokenRequests++; return json({ access_token: 'refreshed-access', id_token: idToken(), token_type: 'Bearer', expires_in: 3600 }); }
    if (url.endsWith('/userinfo')) { identities++; return json({ ...ACCOUNT, email_verified: true }); }
    throw new Error('Unexpected API request');
  } });
  const credentials = await Promise.all([instance.getBackendCredential(), instance.getBackendCredential(), instance.getBackendCredential()]);
  assert.equal(tokenRequests, 1); assert.equal(identities, 1);
  assert.ok(credentials.every((value) => value.idToken === idToken() && value.accountEmail === ACCOUNT.email));
  assert.equal(store.value().tokens.idToken, idToken());
  assert.deepEqual(store.value().journal, initial.journal);
  assert.doesNotMatch(JSON.stringify(await instance.getStatus()), /idToken|synthetic-signature/);
});

test('an expired ID token triggers refresh even while the Google API access token is still valid', async () => {
  const initial = connected(); initial.tokens.idToken = idToken(ACCOUNT, { iat: NOW / 1000 - 7200, exp: NOW / 1000 - 1 });
  let requests = 0;
  const instance = service({ storage: memory(initial), fetchImpl: async (url) => { requests++; return url.endsWith('/token') ? json({ access_token: 'fresh-access', id_token: idToken(), token_type: 'Bearer', expires_in: 3600 }) : json({ ...ACCOUNT, email_verified: true }); } });
  assert.equal((await instance.getBackendCredential()).idToken, idToken());
  assert.equal(requests, 2);
  const missing = service({ storage: memory(connected()), fetchImpl: async (url) => url.endsWith('/token') ? json({ access_token: 'fresh-access', token_type: 'Bearer', expires_in: 3600 }) : json({ ...ACCOUNT, email_verified: true }) });
  await assert.rejects(missing.getBackendCredential(), { code: 'reconnect_required' });
});

test('disconnect invalidates an in-flight identity refresh before it can save or return credentials', async () => {
  const store = memory(connected()); let release; let started;
  const refreshing = new Promise((resolve) => { started = resolve; });
  const instance = service({ storage: store, fetchImpl: async (url) => {
    if (url.endsWith('/token')) { started(); await new Promise((resolve) => { release = resolve; }); return json({ access_token: 'fresh-access', id_token: idToken(), token_type: 'Bearer', expires_in: 3600 }); }
    if (url.endsWith('/userinfo')) return json({ ...ACCOUNT, email_verified: true });
    return json({});
  } });
  const credential = instance.getBackendCredential(); const rejected = assert.rejects(credential, { code: 'account_changed' });
  await refreshing;
  await assert.rejects(instance.connect(), { code: 'busy' });
  const logout = instance.disconnect();
  assert.equal((await instance.getStatus()).connected, false);
  release(); await rejected; await logout;
  assert.equal(store.value().tokens, null); assert.equal(store.value().account, null);
  assert.equal((await service({ storage: store }).getStatus()).connected, false);
});

test('identity migration refuses switched accounts and failed private persistence', async () => {
  const switched = service({ storage: memory(connected()), fetchImpl: async (url) => url.endsWith('/token') ? json({ access_token: 'fresh-access', id_token: idToken(), token_type: 'Bearer', expires_in: 3600 }) : json({ sub: '999', email: 'other@example.com', email_verified: true }) });
  await assert.rejects(switched.getBackendCredential(), { code: 'account_changed' });
  const prior = memory(connected());
  const locked = service({ storage: { load: prior.load, save: async () => { throw new Error('private disk diagnostic'); } }, fetchImpl: async (url) => url.endsWith('/token') ? json({ access_token: 'fresh-access', id_token: idToken(), token_type: 'Bearer', expires_in: 3600 }) : json({ ...ACCOUNT, email_verified: true }) });
  await assert.rejects(locked.getBackendCredential(), { code: 'storage_unavailable' });
  assert.equal(prior.value().tokens.idToken, undefined);
});

test('cancellation and timeout close OAuth listeners without altering existing connection', async () => {
  let announce; const opened = new Promise((resolve) => { announce = resolve; });
  let callback;
  const store = memory(connected());
  const instance = service({ storage: store, openExternal: async (url) => { callback = new URL(url).searchParams.get('redirect_uri'); announce(); } });
  const connecting = instance.connect(); const rejected = assert.rejects(connecting, { code: 'oauth_cancelled' });
  await opened; assert.equal((await instance.getStatus()).connecting, true);
  await instance.cancelConnect(); await rejected;
  assert.equal((await instance.getStatus()).connected, true);
  await assert.rejects(localRequest(callback));
  const timed = service({ oauthTimeoutMs: 15 });
  await assert.rejects(timed.connect(), { code: 'oauth_timeout' });
  assert.equal((await timed.getStatus()).connecting, false);
});

test('a denied OAuth callback exposes no raw provider details and keeps existing tokens', async () => {
  const store = memory(connected());
  const instance = service({ storage: store, openExternal: async (authUrl) => {
    const auth = new URL(authUrl); const callback = new URL(auth.searchParams.get('redirect_uri'));
    callback.searchParams.set('state', auth.searchParams.get('state')); callback.searchParams.set('error', 'access_denied'); callback.searchParams.set('error_description', 'secret-provider-details');
    assert.equal((await localRequest(callback)).status, 400);
  } });
  await assert.rejects(instance.connect(), (error) => error instanceof GoogleServiceError && error.code === 'oauth_denied' && !error.message.includes('secret'));
  assert.equal(store.value().tokens.refreshToken, 'test-refresh-token');
});

test('cancellation during durable OAuth commit returns the committed account without a fallible rollback', async () => {
  const base = memory(connected()); let saveCount = 0; let releaseSave; let announceSave;
  const saving = new Promise((resolve) => { announceSave = resolve; });
  const store = { load: base.load, async save(value) {
    saveCount++; if (saveCount > 1) throw new Error('A rollback write would fail');
    announceSave(); await new Promise((resolve) => { releaseSave = resolve; }); await base.save(value);
  } };
  const nextAccount = { sub: '876543210123456', email: 'next@example.com', email_verified: true };
  let callbackComplete = false; let callbackResponse;
  const instance = service({ storage: store, openExternal: async (authUrl) => {
    const auth = new URL(authUrl); const callback = new URL(auth.searchParams.get('redirect_uri'));
    callback.searchParams.set('state', auth.searchParams.get('state')); callback.searchParams.set('code', 'test-code'); callbackResponse = localRequest(callback).then((response) => { callbackComplete = true; return response; }); await callbackResponse;
  }, fetchImpl: async (url) => url.endsWith('/token') ? json({ access_token: 'next-access-token', refresh_token: 'next-refresh-token', id_token: idToken(nextAccount), token_type: 'Bearer', expires_in: 3600, scope: SCOPE }) : json(nextAccount) });
  const connecting = instance.connect(); await saving; assert.equal(callbackComplete, false);
  let cancelled = false; const cancelling = instance.cancelConnect().then((status) => { cancelled = true; return status; });
  await new Promise((resolve) => setImmediate(resolve)); assert.equal(cancelled, false);
  releaseSave(); assert.equal((await connecting).email, nextAccount.email); assert.equal((await cancelling).email, nextAccount.email);
  assert.equal(saveCount, 1); assert.equal(base.value().account.email, nextAccount.email);
  assert.equal((await service({ storage: base }).getStatus()).email, nextAccount.email);
  assert.match((await callbackResponse).body, /Google is connected/);
});

test('cancellation during token exchange finishes the waiting callback with a fixed error', async () => {
  let announceExchange; const exchanging = new Promise((resolve) => { announceExchange = resolve; });
  let callbackResponse;
  const instance = service({ openExternal: async (authUrl) => {
    const auth = new URL(authUrl); const callback = new URL(auth.searchParams.get('redirect_uri'));
    callback.searchParams.set('state', auth.searchParams.get('state')); callback.searchParams.set('code', 'test-code'); callbackResponse = localRequest(callback); await callbackResponse;
  }, fetchImpl: async (_url, options) => {
    announceExchange(); return new Promise((_resolve, reject) => { options.signal.addEventListener('abort', () => reject(new Error('private request details')), { once: true }); });
  } });
  const connecting = instance.connect(); const rejected = assert.rejects(connecting, { code: 'oauth_cancelled' });
  await exchanging; await instance.cancelConnect(); await rejected;
  const callback = await callbackResponse; assert.equal(callback.status, 400); assert.match(callback.body, /connection was cancelled/); assert.doesNotMatch(callback.body, /private request details/);
});

test('cancellation interrupts a browser-launch promise that has not settled', async () => {
  let opened; const opening = new Promise((resolve) => { opened = resolve; });
  const instance = service({ openExternal: () => { opened(); return new Promise(() => {}); } });
  const connecting = instance.connect(); const rejected = assert.rejects(connecting, { code: 'oauth_cancelled' });
  await opening; await instance.cancelConnect(); await rejected;
  assert.equal((await instance.getStatus()).connecting, false);
});

test('Gmail sends only reviewed UTF-8 MIME, persists first, deduplicates, and binds payload and account', async () => {
  const store = memory(connected()); let sends = 0; let mime;
  const instance = service({ storage: store, fetchImpl: async (url, options) => {
    sends++; assert.equal(url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
    assert.equal(store.value().journal[0].status, 'pending');
    mime = Buffer.from(JSON.parse(options.body).raw, 'base64url').toString('utf8');
    assert.match(mime, /^From: owner@example.com\r\nTo: person@example.com\r\nSubject: =\?UTF-8\?B\?/);
    assert.match(mime, /Content-Transfer-Encoding: base64\r\n\r\n/);
    const body = mime.split('\r\n\r\n')[1]; assert.equal(Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8'), EMAIL.body);
    return json({ id: 'test-message-123' });
  } });
  const sent = await instance.sendEmail(EMAIL);
  assert.equal(sent.status, 'completed'); assert.equal(sent.providerId, 'test-message-123');
  assert.deepEqual(await instance.sendEmail(EMAIL), sent); assert.equal(sends, 1);
  await assert.rejects(instance.sendEmail({ ...EMAIL, subject: 'Changed' }), { code: 'request_conflict' });
  await assert.rejects(instance.sendEmail({ ...EMAIL, accountEmail: 'someoneelse@example.com' }), { code: 'account_changed' });
  await assert.rejects(instance.sendEmail({ ...EMAIL, subject: 'Injected\r\nBcc: attacker@example.com' }), { code: 'invalid_request' });
  assert.equal(sends, 1);
  assert.doesNotMatch(JSON.stringify(store.value().journal), /Please review|Meeting follow|person@example.com/);
});

test('ambiguous email failure survives restart and never triggers a second send', async () => {
  const store = memory(connected()); let sends = 0;
  const options = { storage: store, fetchImpl: async () => { sends++; throw new Error('Possibly accepted then network disconnected: private token'); } };
  const instance = service(options);
  await assert.rejects(instance.sendEmail(EMAIL), (error) => error.code === 'delivery_unknown' && !error.message.includes('private'));
  assert.equal(store.value().journal[0].status, 'unknown');
  await assert.rejects(service(options).sendEmail(EMAIL), { code: 'delivery_unknown' });
  assert.equal(sends, 1);
  const crashState = store.value(); crashState.journal[0].status = 'pending';
  await assert.rejects(service({ ...options, storage: memory(crashState) }).sendEmail(EMAIL), { code: 'delivery_unknown' });
  assert.equal(sends, 1);
});

test('explicit retry after definite rejection uses the same request ID; no automatic POST retry', async () => {
  const store = memory(connected()); let sends = 0;
  const instance = service({ storage: store, fetchImpl: async () => { sends++; return sends === 1 ? json({ error: { message: 'untrusted provider text' } }, 429) : json({ id: 'retried-message' }); } });
  await assert.rejects(instance.sendEmail(EMAIL), { code: 'google_rate_limited' });
  assert.equal(sends, 1); assert.equal(store.value().journal[0].status, 'failed');
  await instance.sendEmail(EMAIL); assert.equal(sends, 2);
});

test('Gmail authorization failures never cause an automatic repeated submission', async () => {
  const store = memory(connected()); let calls = 0;
  const instance = service({ storage: store, fetchImpl: async () => { calls++; return json({ error: { message: 'Bearer test-access-token' } }, 401); } });
  await assert.rejects(instance.sendEmail(EMAIL), (error) => error.code === 'reconnect_required' && !error.message.includes('test-access-token'));
  assert.equal(calls, 1); assert.equal(store.value().journal[0].status, 'failed'); assert.equal(store.value().tokens.expiresAt, 0);
});

test('token refresh precedes submission and binds refreshed user identity', async () => {
  const initial = connected(); initial.tokens.expiresAt = NOW - 1; const store = memory(initial); const calls = [];
  const instance = service({ storage: store, clientSecret: 'test-desktop-client-secret', fetchImpl: async (url, options) => {
    calls.push(url);
    if (url.endsWith('/token')) {
      const form = new URLSearchParams(options.body); assert.equal(form.get('grant_type'), 'refresh_token'); assert.equal(form.get('refresh_token'), 'test-refresh-token'); assert.equal(form.get('client_secret'), 'test-desktop-client-secret');
      return json({ access_token: 'refreshed-token', token_type: 'Bearer', expires_in: 3600 });
    }
    if (url.endsWith('/userinfo')) return json({ ...ACCOUNT, email_verified: true });
    assert.equal(options.headers.Authorization, 'Bearer refreshed-token'); assert.equal(store.value().tokens.accessToken, 'refreshed-token'); return json({ id: 'refreshed-send' });
  } });
  await instance.sendEmail(EMAIL); assert.equal(calls.length, 3);
  const switched = service({ storage: memory(initial), fetchImpl: async (url) => url.endsWith('/token') ? json({ access_token: 'other-token', token_type: 'Bearer', expires_in: 3600 }) : json({ sub: '999999', email: 'someoneelse@example.com', email_verified: true }) });
  await assert.rejects(switched.sendEmail(EMAIL), { code: 'account_changed' });
  const expired = service({ storage: memory(initial), fetchImpl: async () => json({ error: 'invalid_grant', error_description: 'Private token' }, 400) });
  await assert.rejects(expired.sendEmail(EMAIL), { code: 'reconnect_required' });
  const missingSecret = service({ storage: memory(initial), fetchImpl: async () => json({ error: 'invalid_request', error_description: 'client_secret is missing.' }, 400) });
  await assert.rejects(missingSecret.sendEmail(EMAIL), { code: 'oauth_client_secret_required' });
});

test('Calendar creates only a primary-calendar event, no invitees, with deterministic ID', async () => {
  const store = memory(connected()); let calls = 0; let created;
  const instance = service({ storage: store, fetchImpl: async (url, options) => {
    calls++; assert.equal(url, 'https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=none');
    created = JSON.parse(options.body); assert.match(created.id, /^[0-9a-v]{5,1024}$/); assert.equal(created.summary, EVENT.title);
    assert.deepEqual(created.start, { dateTime: EVENT.start, timeZone: EVENT.timeZone });
    assert.equal(Object.hasOwn(created, 'attendees'), false); assert.equal(Object.hasOwn(created, 'conferenceData'), false);
    return json({ id: created.id, htmlLink: 'https://www.google.com/calendar/event?eid=test' });
  } });
  const result = await instance.addCalendarEvent({ ...EVENT, attendees: ['ignored@example.com'], calendarId: 'someone-else' });
  assert.equal(result.url, 'https://www.google.com/calendar/event?eid=test');
  assert.deepEqual(await instance.addCalendarEvent(EVENT), result); assert.equal(calls, 1);
  assert.equal(store.value().journal[0].providerId, created.id);
});

test('Calendar unknown outcome reconciles existing ID on explicit retry without another insert', async () => {
  const store = memory(connected()); let event; let posts = 0; let reads = 0;
  const instance = service({ storage: store, fetchImpl: async (url, options) => {
    if (options.method === 'POST') { posts++; event = JSON.parse(options.body); throw new Error('Response lost after insert'); }
    reads++; assert.ok(url.endsWith(`/${event.id}`)); return json({ ...event, htmlLink: 'https://attacker.example/unsafe' });
  } });
  await assert.rejects(instance.addCalendarEvent(EVENT), { code: 'calendar_unknown' });
  const result = await instance.addCalendarEvent(EVENT);
  assert.equal(result.status, 'completed'); assert.equal(result.url, undefined); assert.equal(posts, 1); assert.equal(reads, 1);
});

test('Calendar retries a missing event with the identical ID and reconciles 409', async () => {
  const store = memory(connected()); let first; let posts = 0; let reads = 0;
  const instance = service({ storage: store, fetchImpl: async (url, options) => {
    if (options.method === 'POST') {
      posts++; const body = JSON.parse(options.body);
      if (posts === 1) { first = body; return json({}, 503); }
      assert.equal(body.id, first.id); return json({}, 409);
    }
    reads++; return reads === 1 ? json({}, 404) : json(first);
  } });
  await assert.rejects(instance.addCalendarEvent(EVENT), { code: 'calendar_unknown' });
  assert.equal((await instance.addCalendarEvent(EVENT)).status, 'completed');
  assert.equal(posts, 2); assert.equal(reads, 2);
});

test('durable journal failure prevents submission and can recover; concurrent submission is blocked', async () => {
  const base = memory(connected()); let locked = true; let sends = 0; let release;
  const store = { load: base.load, save(value) { if (locked) throw new Error('disk unavailable'); return base.save(value); } };
  const instance = service({ storage: store, fetchImpl: async () => { sends++; await new Promise((resolve) => { release = resolve; }); return json({ id: 'eventually-sent' }); } });
  await assert.rejects(instance.sendEmail(EMAIL), { code: 'storage_unavailable' }); assert.equal(sends, 0);
  locked = false; const sending = instance.sendEmail(EMAIL);
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(instance.sendEmail(EMAIL), { code: 'busy' });
  await assert.rejects(instance.disconnect(), { code: 'busy' });
  release(); await sending; assert.equal(sends, 1);
});

test('disconnect clears tokens, attempts revocation, and preserves duplicate-prevention history', async () => {
  const store = memory(connected()); const calls = [];
  const instance = service({ storage: store, fetchImpl: async (url, options) => {
    calls.push(url);
    if (url.endsWith('/send')) return json({ id: 'sent-before-disconnect' });
    assert.equal(store.value().tokens, null); assert.equal(store.value().account, null);
    assert.equal(new URLSearchParams(options.body).get('token'), 'test-refresh-token'); return json({});
  } });
  await instance.sendEmail(EMAIL); const status = await instance.disconnect();
  assert.equal(status.connected, false); assert.equal(status.email, null);
  assert.equal(store.value().journal[0].status, 'completed'); assert.equal(calls.at(-1), 'https://oauth2.googleapis.com/revoke');
  await assert.rejects(instance.sendEmail(EMAIL), { code: 'not_connected' });
});
