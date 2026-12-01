import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { validateGoogleEmail, validateGoogleCalendarEvent } from './google-actions.mjs';

const ENDPOINTS = Object.freeze({
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  identity: 'https://openidconnect.googleapis.com/v1/userinfo',
  revoke: 'https://oauth2.googleapis.com/revoke',
  email: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
  calendar: 'https://www.googleapis.com/calendar/v3/calendars/primary/events',
});
const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.events.owned';
const SCOPES = ['openid', 'email', GMAIL_SCOPE, CALENDAR_SCOPE];
const MESSAGES = Object.freeze({
  not_configured: 'Google connection is not configured for this Pip build.',
  storage_unavailable: 'Pip could not safely access its saved Google connection. Nothing new was submitted.',
  not_connected: 'Connect your Google account before continuing.',
  account_changed: 'The connected Google account changed. Review this action again before continuing.',
  busy: 'Another Google action is in progress. Wait for it to finish.',
  oauth_cancelled: 'Google connection was cancelled.',
  oauth_timeout: 'Google connection timed out. Choose Connect Google to try again.',
  oauth_denied: 'Google access was declined. Your existing connection was kept.',
  oauth_failed: 'Google could not complete the connection. Check the app setup and try again.',
  oauth_client_secret_required: 'This Google desktop client requires its client secret. Ask the project owner to import the complete Desktop OAuth credentials file, then reconnect.',
  permissions_missing: 'This Google account has not granted the permission needed for this action. Reconnect and grant access.',
  reconnect_required: 'Your Google access has expired or was revoked. Reconnect Google to continue.',
  invalid_request: 'Review the action details before continuing.',
  request_conflict: 'This action was already submitted with different details. Review it before creating another action.',
  delivery_unknown: 'Gmail may have sent this email. Check your Sent folder; Pip will not send it again automatically.',
  calendar_unknown: 'Google Calendar may have added this event. Retry to check the existing event safely.',
  google_unavailable: 'Google could not be reached. Try again when your connection is available.',
  google_rate_limited: 'Google asked Pip to wait. Try again later.',
  google_rejected: 'Google rejected this action. Check the details and account permissions before trying again.',
  journal_full: 'Pip has reached its saved Google action limit. Existing actions were kept.',
});

export class GoogleServiceError extends Error {
  constructor(code) { super(MESSAGES[code] || MESSAGES.google_unavailable); this.name = 'GoogleServiceError'; this.code = Object.hasOwn(MESSAGES, code) ? code : 'google_unavailable'; }
}
const fail = (code) => new GoogleServiceError(code);
const digest = (text) => createHash('sha256').update(text).digest('hex');
const clone = (value) => structuredClone(value);
const validToken = (value) => typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[\s\x00-\x1f\x7f]/.test(value);
const validIdentity = (value) => value && typeof value.sub === 'string' && /^[A-Za-z0-9_-]{1,255}$/.test(value.sub) && typeof value.email === 'string' && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}$/.test(value.email) && value.email.length <= 254;
function capabilities(scopes = []) { return { sendEmail: scopes.includes(GMAIL_SCOPE), addCalendarEvent: scopes.includes(CALENDAR_SCOPE) }; }
function parseScopes(value) {
  if (typeof value !== 'string' || value.length > 10000) throw fail('permissions_missing');
  const scopes = [...new Set(value.split(/\s+/).filter(Boolean).map((scope) => scope === 'https://www.googleapis.com/auth/userinfo.email' ? 'email' : scope))];
  if (!scopes.includes('openid') || !scopes.includes('email')) throw fail('permissions_missing');
  return scopes.filter((scope) => SCOPES.includes(scope));
}
function safeCalendarLink(value) {
  try { const url = new URL(value); if (value.length <= 2048 && url.protocol === 'https:' && !url.username && !url.password && ['www.google.com', 'calendar.google.com'].includes(url.hostname) && url.pathname.startsWith('/calendar/')) return url.href; } catch {}
  return undefined;
}
function encodeSubject(text) {
  const parts = []; let part = '';
  for (const character of text) { if (Buffer.byteLength(part + character) > 42) { parts.push(part); part = ''; } part += character; }
  if (part) parts.push(part);
  return parts.map((value) => `=?UTF-8?B?${Buffer.from(value).toString('base64')}?=`).join('\r\n ');
}
function makeEmail(payload, account, timestamp) {
  const encodedBody = Buffer.from(payload.body, 'utf8').toString('base64').match(/.{1,76}/g)?.join('\r\n') || '';
  const messageId = digest(`${account.sub}\n${payload.requestId}`);
  return Buffer.from([
    `From: ${account.email}`, `To: ${payload.to.join(',\r\n ')}`, `Subject: ${encodeSubject(payload.subject)}`,
    `Date: ${new Date(timestamp).toUTCString()}`, `Message-ID: <pip.${messageId}@pip.local>`,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', encodedBody,
  ].join('\r\n'), 'utf8').toString('base64url');
}
function callbackPage(response, status, message) {
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', Connection: 'close' });
  response.end(`<!doctype html><html><meta charset="utf-8"><title>Pip · Google</title><body style="font:18px system-ui;padding:60px;color:#344737;background:#fbfcf8"><h1>Pip</h1><p>${message}</p><p>You can close this tab and return to Pip.</p></body></html>`);
}

/** Main-process only. The storage adapter must encrypt this entire object at rest. */
export function createGoogleService({ clientId = '', clientSecret, storage, openExternal, fetchImpl = fetch, now = Date.now, oauthTimeoutMs = 300000, requestTimeoutMs = 30000 } = {}) {
  if (!storage || typeof storage.load !== 'function' || typeof storage.save !== 'function') throw fail('storage_unavailable');
  if (clientSecret !== undefined && (typeof clientSecret !== 'string' || !clientSecret.length || clientSecret.length > 2048 || /[\s\x00-\x1f\x7f]/.test(clientSecret))) throw fail('not_configured');
  const configured = typeof clientId === 'string' && /^[A-Za-z0-9_-]{5,250}\.apps\.googleusercontent\.com$/.test(clientId);
  let state; let loading; let authSession; let activeAction = false;
  let refreshing; let accountGeneration = 0; let disconnecting = false;

  // These tokens arrive over Google's authenticated token endpoint and are
  // bound to its verified userinfo response. The backend independently checks
  // Google's RS256 signature before accepting an AI request.
  function idClaims(value, account, allowExpired = false) {
    try {
      if (typeof value !== 'string' || value.length > 16384 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(value)) throw new Error();
      const [encodedHeader, encodedClaims] = value.split('.');
      const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'));
      const claims = JSON.parse(Buffer.from(encodedClaims, 'base64url').toString('utf8'));
      const audience = Array.isArray(claims.aud) && claims.aud.length === 1 ? claims.aud[0] : claims.aud;
      if (header.alg !== 'RS256' || !['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss) || audience !== clientId || (claims.azp !== undefined && claims.azp !== clientId) || claims.sub !== account?.sub || typeof claims.email !== 'string' || claims.email.toLowerCase() !== account.email.toLowerCase() || claims.email_verified !== true || !Number.isFinite(claims.iat) || !Number.isFinite(claims.exp) || claims.iat > now() / 1000 + 60 || claims.exp <= claims.iat || (!allowExpired && claims.exp <= now() / 1000)) throw new Error();
      return claims;
    } catch { throw fail('reconnect_required'); }
  }

  async function save() {
    try { await storage.save(clone(state)); } catch { throw fail('storage_unavailable'); }
  }
  async function load() {
    if (loading) return loading;
    if (state) return;
    loading = (async () => {
      let saved;
      try { saved = await storage.load(); } catch { throw fail('storage_unavailable'); }
      if (saved == null) { state = { version: 1, clientId, account: null, tokens: null, journal: [] }; return; }
      if (saved.version !== 1 || !Array.isArray(saved.journal) || saved.journal.length > 5000 || saved.journal.some((entry) => !entry || typeof entry.requestId !== 'string' || typeof entry.accountSub !== 'string' || !['email', 'calendar'].includes(entry.kind) || !['pending', 'unknown', 'completed', 'failed'].includes(entry.status) || !/^[a-f0-9]{64}$/.test(entry.payloadHash || ''))) throw fail('storage_unavailable');
      if ((saved.account || saved.tokens) && (!validIdentity(saved.account) || !saved.tokens || !validToken(saved.tokens.accessToken) || !validToken(saved.tokens.refreshToken) || !Number.isFinite(saved.tokens.expiresAt) || !Array.isArray(saved.tokens.scopes))) throw fail('storage_unavailable');
      state = clone(saved);
      let changed = false;
      if (state.clientId !== clientId) { state.clientId = clientId; state.account = null; state.tokens = null; changed = true; }
      for (const entry of state.journal) if (entry.status === 'pending') { entry.status = 'unknown'; changed = true; }
      if (changed) await save();
    })();
    try { await loading; } catch (error) { state = undefined; throw error; } finally { loading = undefined; }
  }
  function status() {
    const access = capabilities(state?.tokens?.scopes);
    return { configured, connected: Boolean(configured && !disconnecting && state?.account && state?.tokens && state.tokens.scopes.includes('openid') && state.tokens.scopes.includes('email')), connecting: Boolean(authSession), email: disconnecting ? null : state?.account?.email || null, capabilities: disconnecting ? capabilities() : access };
  }
  async function getStatus() { await load(); return status(); }

  async function request(url, options = {}, signal) {
    const timeout = AbortSignal.timeout(requestTimeoutMs);
    try { return await fetchImpl(url, { ...options, redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout }); }
    catch { if (signal?.aborted) throw fail(signal.reason === 'timeout' ? 'oauth_timeout' : 'oauth_cancelled'); throw fail('google_unavailable'); }
  }
  async function readJson(response, maxBytes = 100000) {
    try {
      const reader = response.body?.getReader();
      if (!reader) throw new Error();
      const chunks = []; let length = 0;
      try {
        while (true) { const { done, value } = await reader.read(); if (done) break; length += value.byteLength; if (length > maxBytes) { await reader.cancel(); throw new Error(); } chunks.push(value); }
      } finally { reader.releaseLock(); }
      const text = Buffer.concat(chunks).toString('utf8');
      const value = JSON.parse(text);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      return value;
    } catch { throw fail('google_unavailable'); }
  }
  async function tokenRequest(parameters, signal, refreshing = false) {
    const response = await request(ENDPOINTS.token, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId, ...(clientSecret === undefined ? {} : { client_secret: clientSecret }), ...parameters }).toString() }, signal);
    if (!response.ok) {
      // Recognize only this known diagnostic. Never forward provider text: it
      // may contain authorization codes, client credentials, or user data.
      let problem;
      try { problem = await readJson(response, 8192); } catch {}
      if (problem?.error === 'invalid_request' && typeof problem.error_description === 'string' && /\bclient_secret\s+is\s+missing\b|\bmissing\s+(?:required\s+)?(?:parameter\s*:\s*)?client_secret\b/i.test(problem.error_description)) throw fail('oauth_client_secret_required');
      throw fail(refreshing && [400, 401].includes(response.status) ? 'reconnect_required' : response.status === 429 ? 'google_rate_limited' : 'oauth_failed');
    }
    const value = await readJson(response);
    if (!validToken(value.access_token) || String(value.token_type).toLowerCase() !== 'bearer' || !Number.isFinite(value.expires_in) || value.expires_in <= 0 || value.expires_in > 604800) throw fail('oauth_failed');
    return value;
  }
  async function identity(accessToken, signal) {
    const response = await request(ENDPOINTS.identity, { headers: { Authorization: `Bearer ${accessToken}` } }, signal);
    if (!response.ok) throw fail('oauth_failed');
    const value = await readJson(response);
    if (!validIdentity(value) || value.email_verified !== true) throw fail('oauth_failed');
    return { sub: value.sub, email: value.email.toLowerCase() };
  }

  async function connect() {
    if (!configured) throw fail('not_configured');
    if (activeAction || authSession || refreshing || disconnecting) throw fail('busy');
    if (typeof openExternal !== 'function') throw fail('oauth_failed');
    const session = { abort: new AbortController(), close: () => {} };
    session.finished = new Promise((resolve) => { session.finish = resolve; });
    authSession = session;
    let timer;
    try {
      await load();
      const verifier = randomBytes(32).toString('base64url');
      const oauthState = randomBytes(32).toString('base64url');
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      let redirectUri; let host;
      let resolveCode; let rejectCode; let consumed = false;
      const codePromise = new Promise((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
      // Attach a handler immediately: cancellation can happen before the browser opens.
      codePromise.catch(() => {});
      const server = createServer((req, res) => {
        let url;
        try { url = new URL(req.url, redirectUri); } catch { callbackPage(res, 400, 'This connection response was not accepted.'); return; }
        if (consumed || req.method !== 'GET' || req.headers.host !== host || !['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) || url.origin !== `http://${host}` || url.pathname !== '/oauth2/callback' || url.searchParams.getAll('state').length !== 1) { callbackPage(res, 400, 'This connection response was not accepted.'); return; }
        const incoming = Buffer.from(url.searchParams.get('state') || '');
        const expected = Buffer.from(oauthState);
        if (incoming.length !== expected.length || !timingSafeEqual(incoming, expected)) { callbackPage(res, 400, 'This connection response was not accepted.'); return; }
        if (url.searchParams.has('error')) {
          consumed = true; callbackPage(res, 400, 'Google connection was not completed.'); rejectCode(fail(url.searchParams.get('error') === 'access_denied' ? 'oauth_denied' : 'oauth_failed')); return;
        }
        const code = url.searchParams.get('code');
        if (url.searchParams.getAll('code').length !== 1 || !code || code.length > 4096 || /[\x00-\x20\x7f]/.test(code)) { callbackPage(res, 400, 'This connection response was not accepted.'); return; }
        consumed = true; session.callbackResponse = res; resolveCode(code);
      });
      server.requestTimeout = 5000; server.headersTimeout = 5000; server.maxHeadersCount = 30;
      session.close = () => {
        server.close(); server.closeIdleConnections();
        if (session.callbackResponse && !session.callbackResponse.destroyed && !session.callbackResponse.writableFinished) session.callbackResponse.once('finish', () => server.closeAllConnections());
        else server.closeAllConnections();
      };
      session.abort.signal.addEventListener('abort', () => { rejectCode(fail(session.abort.signal.reason === 'timeout' ? 'oauth_timeout' : 'oauth_cancelled')); }, { once: true });
      await new Promise((resolve, reject) => { server.once('error', () => reject(fail('oauth_failed'))); server.listen(0, '127.0.0.1', resolve); });
      if (session.abort.signal.aborted) throw fail('oauth_cancelled');
      host = `127.0.0.1:${server.address().port}`; redirectUri = `http://${host}/oauth2/callback`;
      timer = setTimeout(() => session.abort.abort('timeout'), oauthTimeoutMs);
      const authUrl = new URL(ENDPOINTS.authorize);
      for (const [key, value] of Object.entries({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(' '), state: oauthState, code_challenge: challenge, code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent select_account' })) authUrl.searchParams.set(key, value);
      await Promise.race([Promise.resolve(openExternal(authUrl.href)), codePromise.then(() => undefined)]);
      const code = await codePromise;
      const exchanged = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri }, session.abort.signal);
      const scopes = parseScopes(exchanged.scope);
      const account = await identity(exchanged.access_token, session.abort.signal);
      idClaims(exchanged.id_token, account);
      const refreshToken = exchanged.refresh_token || (state.account?.sub === account.sub ? state.tokens?.refreshToken : null);
      if (!validToken(refreshToken)) throw fail('oauth_failed');
      if (session.abort.signal.aborted || authSession !== session) throw fail(session.abort.signal.reason === 'timeout' ? 'oauth_timeout' : 'oauth_cancelled');
      // Once the durable commit starts, cancellation waits for its result. A
      // second, fallible rollback write could otherwise disagree with disk.
      session.committing = true; clearTimeout(timer);
      const previous = clone(state);
      state.account = account; state.tokens = { accessToken: exchanged.access_token, refreshToken, idToken: exchanged.id_token, expiresAt: now() + exchanged.expires_in * 1000, scopes };
      try { await save(); } catch (error) { state = previous; throw error; }
      accountGeneration += 1;
      if (session.callbackResponse && !session.callbackResponse.destroyed) callbackPage(session.callbackResponse, 200, 'Google is connected. Return to Pip to review your email or calendar action.');
      return { ...status(), connecting: false };
    } catch (error) {
      const safeError = error instanceof GoogleServiceError ? error : fail('oauth_failed');
      if (session.callbackResponse && !session.callbackResponse.destroyed && !session.callbackResponse.headersSent) callbackPage(session.callbackResponse, 400, safeError.message);
      throw safeError;
    }
    finally { clearTimeout(timer); session.close(); if (authSession === session) authSession = undefined; session.finish(); }
  }
  async function cancelConnect() { if (authSession) { const session = authSession; if (!session.committing) session.abort.abort(); await session.finished; } await load(); return status(); }
  async function disconnect() {
    if (activeAction || disconnecting) throw fail('busy');
    disconnecting = true; accountGeneration += 1;
    try {
    if (authSession) { const session = authSession; if (!session.committing) session.abort.abort(); await session.finished; }
    if (refreshing) await refreshing.catch(() => {});
    await load();
    const token = state.tokens?.refreshToken || state.tokens?.accessToken;
    const previous = clone(state); state.account = null; state.tokens = null;
    try { await save(); } catch (error) { state = previous; throw error; }
    if (token) { try { await request(ENDPOINTS.revoke, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }).toString() }); } catch {} }
    return { ...status(), connecting: false };
    } finally { disconnecting = false; }
  }

  async function accessToken(expectedEmail, capability, requireIdentity = false) {
    if (!configured) throw fail('not_configured');
    if (authSession || disconnecting) throw fail('busy');
    if (!state.account || !state.tokens) throw fail('not_connected');
    if (state.account.email.toLowerCase() !== expectedEmail.toLowerCase()) throw fail('account_changed');
    if (capability && !capabilities(state.tokens.scopes)[capability]) throw fail('permissions_missing');
    const generation = accountGeneration;
    const expectedSub = state.account.sub;
    let identityFresh = false;
    try { identityFresh = idClaims(state.tokens.idToken, state.account).exp * 1000 > now() + 60000; } catch {}
    if (refreshing || state.tokens.expiresAt <= now() + 60000 || (requireIdentity && !identityFresh)) {
      if (!refreshing) {
        refreshing = (async () => {
          const priorTokens = state.tokens;
          const renewed = await tokenRequest({ grant_type: 'refresh_token', refresh_token: priorTokens.refreshToken }, undefined, true);
          const scopes = parseScopes(renewed.scope || priorTokens.scopes.join(' '));
          const account = await identity(renewed.access_token);
          if (accountGeneration !== generation || disconnecting || account.sub !== expectedSub || account.email !== state.account?.email) throw fail('account_changed');
          const nextIdToken = renewed.id_token ?? priorTokens.idToken;
          if (renewed.id_token !== undefined) idClaims(renewed.id_token, account);
          const previous = state.tokens;
          state.tokens = { accessToken: renewed.access_token, refreshToken: validToken(renewed.refresh_token) ? renewed.refresh_token : priorTokens.refreshToken, expiresAt: now() + renewed.expires_in * 1000, scopes, ...(nextIdToken ? { idToken: nextIdToken } : {}) };
          try { await save(); } catch (error) { state.tokens = previous; throw error; }
          if (accountGeneration !== generation || disconnecting) throw fail('account_changed');
        })().finally(() => { refreshing = undefined; });
      }
      await refreshing;
    }
    if (accountGeneration !== generation || disconnecting || state.account?.sub !== expectedSub || state.account?.email.toLowerCase() !== expectedEmail.toLowerCase()) throw fail('account_changed');
    if (capability && !capabilities(state.tokens.scopes)[capability]) throw fail('permissions_missing');
    if (requireIdentity) idClaims(state.tokens.idToken, state.account);
    return state.tokens.accessToken;
  }
  async function getBackendCredential() {
    await load();
    if (!state.account) throw fail('not_connected');
    const generation = accountGeneration;
    const accountEmail = state.account.email;
    await accessToken(accountEmail, null, true);
    if (generation !== accountGeneration || disconnecting || state.account?.email !== accountEmail || !state.tokens?.idToken) throw fail('account_changed');
    return { idToken: state.tokens.idToken, accountEmail };
  }
  function result(entry) { return { ok: true, status: 'completed', requestId: entry.requestId, providerId: entry.providerId, accountEmail: entry.accountEmail, ...(entry.url ? { url: entry.url } : {}) }; }
  function httpError(statusCode) { return fail(statusCode === 401 ? 'reconnect_required' : statusCode === 403 ? 'permissions_missing' : statusCode === 429 ? 'google_rate_limited' : 'google_rejected'); }
  async function mark(entry, values, uncertain = false) {
    Object.assign(entry, values, { updatedAt: now() });
    try { await save(); } catch (error) { if (uncertain) throw fail(entry.kind === 'email' ? 'delivery_unknown' : 'calendar_unknown'); throw error; }
  }
  async function reconcileCalendar(entry, token) {
    let response;
    try { response = await request(`${ENDPOINTS.calendar}/${entry.eventId}`, { headers: { Authorization: `Bearer ${token}` } }); }
    catch { throw fail('calendar_unknown'); }
    if (response.status === 404) return null;
    if (!response.ok) throw response.status >= 500 ? fail('calendar_unknown') : httpError(response.status);
    let event;
    try { event = await readJson(response); } catch { throw fail('calendar_unknown'); }
    if (event.id !== entry.eventId || event.extendedProperties?.private?.pipRequestHash !== entry.payloadHash) throw fail('request_conflict');
    if (event.status === 'cancelled') throw fail('google_rejected');
    await mark(entry, { status: 'completed', providerId: event.id, url: safeCalendarLink(event.htmlLink) }, true);
    return result(entry);
  }

  async function execute(kind, input) {
    let payload;
    try { payload = kind === 'email' ? validateGoogleEmail(input) : validateGoogleCalendarEvent(input); } catch { throw fail('invalid_request'); }
    if (activeAction || authSession) throw fail('busy');
    activeAction = true;
    try {
      await load();
      // Refresh and verify identity before recording an attempt or submitting anything.
      const token = await accessToken(payload.accountEmail, kind === 'email' ? 'sendEmail' : 'addCalendarEvent');
      const payloadHash = digest(JSON.stringify({ kind, ...payload }));
      let entry = state.journal.find((item) => item.accountSub === state.account.sub && item.requestId === payload.requestId);
      if (entry && (entry.kind !== kind || entry.payloadHash !== payloadHash)) throw fail('request_conflict');
      if (entry?.status === 'completed') return result(entry);
      if (entry && ['pending', 'unknown'].includes(entry.status)) {
        if (kind === 'email') throw fail('delivery_unknown');
        const existing = await reconcileCalendar(entry, token);
        if (existing) return existing;
      }
      if (!entry) {
        if (state.journal.length >= 5000) throw fail('journal_full');
        entry = { requestId: payload.requestId, accountSub: state.account.sub, accountEmail: state.account.email, kind, payloadHash, status: 'pending', createdAt: now() };
        if (kind === 'calendar') entry.eventId = `pip${digest(`${state.account.sub}\n${payload.requestId}`)}`;
        state.journal.push(entry);
      }
      // This durable write must finish before the network side effect begins.
      const previousStatus = entry.status;
      try { await mark(entry, { status: 'pending' }); } catch (error) { entry.status = previousStatus === 'pending' ? 'failed' : previousStatus; throw error; }
      const body = kind === 'email' ? { raw: makeEmail(payload, state.account, now()) } : {
        id: entry.eventId, summary: payload.title, description: payload.description,
        start: { dateTime: payload.start, timeZone: payload.timeZone }, end: { dateTime: payload.end, timeZone: payload.timeZone },
        extendedProperties: { private: { pipRequestHash: payloadHash } },
      };
      let response;
      try { response = await request(kind === 'email' ? ENDPOINTS.email : `${ENDPOINTS.calendar}?sendUpdates=none`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
      catch { await mark(entry, { status: 'unknown' }, true); throw fail(kind === 'email' ? 'delivery_unknown' : 'calendar_unknown'); }
      if (!response.ok) {
        if (kind === 'calendar' && response.status === 409) {
          await mark(entry, { status: 'unknown' }, true);
          const existing = await reconcileCalendar(entry, token);
          if (existing) return existing;
          throw fail('calendar_unknown');
        }
        if (response.status >= 500 || response.status === 408) { await mark(entry, { status: 'unknown' }, true); throw fail(kind === 'email' ? 'delivery_unknown' : 'calendar_unknown'); }
        if (response.status === 401) state.tokens.expiresAt = 0;
        await mark(entry, { status: 'failed' });
        throw httpError(response.status);
      }
      let created;
      try { created = await readJson(response); } catch { await mark(entry, { status: 'unknown' }, true); throw fail(kind === 'email' ? 'delivery_unknown' : 'calendar_unknown'); }
      if (typeof created.id !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/.test(created.id) || (kind === 'calendar' && created.id !== entry.eventId)) { await mark(entry, { status: 'unknown' }, true); throw fail(kind === 'email' ? 'delivery_unknown' : 'calendar_unknown'); }
      await mark(entry, { status: 'completed', providerId: created.id, ...(kind === 'calendar' ? { url: safeCalendarLink(created.htmlLink) } : {}) }, true);
      return result(entry);
    } finally { activeAction = false; }
  }
  return { getStatus, connect, cancelConnect, disconnect, getBackendCredential, sendEmail: (payload) => execute('email', payload), addCalendarEvent: (payload) => execute('calendar', payload) };
}
