import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPipHandler, createSupabaseRpc } from '../supabase/functions/_shared/pip-handler.mjs';
import { validateAudio } from '../desktop/transcription.mjs';
import { analyzeWithAI } from '../extension/lib/ai-analysis.mjs';

const TOKEN = 'pip_' + 'a'.repeat(64);
const KEY = 'synthetic-openai-key';
const TRANSCRIPT = 'Maya: Please send a follow-up email to the design team.';
const BASE = 'https://example.supabase.co/functions/v1/pip-api';
const configured = { ok: true, aiConfigured: true, analysisModel: 'gpt-4o-mini', transcriptionModel: 'gpt-transcribe' };
function req(path, data, headers = {}) {
  return new Request(BASE + path, { method: data === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${TOKEN}`, ...(data === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
}
function fixture(options = {}) {
  const calls = []; const provider = [];
  const rpc = async (name, parameters) => {
    calls.push({ name, parameters });
    if (name === 'pip_backend_release') return null;
    return { ...configured, ...(parameters.p_consume ? { apiKey: KEY, requestId: 'synthetic-lease' } : {}) };
  };
  const analyze = async (text, options) => { provider.push({ text, options }); return { title: 'Planning', tasks: [], mode: 'ai' }; };
  const transcribe = async (options) => { provider.push(options); return { text: TRANSCRIPT }; };
  return { calls, provider, handler: createPipHandler({ rpc, analyze, transcribe, validateAudio, ...options }) };
}

test('Edge health is public but every AI route requires authentication', async () => {
  const { handler, calls, provider } = fixture();
  assert.deepEqual(await (await handler(new Request(BASE + '/health'))).json(), { ok: true, service: 'pip-backend' });
  for (const path of ['/v1/config', '/v1/analyze', '/v1/transcribe']) {
    const response = await handler(new Request(BASE + path, { method: path === '/v1/config' ? 'GET' : 'POST' }));
    assert.equal(response.status, 401); assert.equal((await response.json()).code, 'invalid_access_code');
  }
  assert.equal((await handler(req('/v1/config', undefined, { Origin: 'https://unrelated.example' }))).status, 403);
  assert.equal((await handler(req('/setup'))).status, 404);
  assert.equal((await handler(req('/admin/config'))).status, 404);
  assert.deepEqual(calls, []); assert.deepEqual(provider, []);
});

test('Edge hashes codes before RPC and exposes only safe connection configuration', async () => {
  const { handler, calls } = fixture({ rpc: async (name, parameters) => { calls.push({ name, parameters }); return { ...configured, apiKey: KEY, arbitrarySecret: 'hidden' }; } });
  const response = await handler(req('/v1/config'));
  const result = await response.json(); assert.equal(response.status, 200);
  assert.deepEqual(result, { aiConfigured: true, analysisModel: 'gpt-4o-mini', transcriptionModel: 'gpt-transcribe' });
  assert.deepEqual(calls, [{ name: 'pip_backend_authorize', parameters: { p_token_hash: createHash('sha256').update(TOKEN).digest('hex'), p_consume: false } }]);
  assert.ok(!JSON.stringify(result).includes(KEY)); assert.ok(!JSON.stringify(calls).includes(TOKEN));
});

test('Edge validates bodies before allocating paid requests and decrypting provider credentials', async () => {
  const { handler, calls, provider } = fixture();
  for (const transcript of ['', 'short', 'a'.repeat(20001)]) assert.equal((await handler(req('/v1/analyze', { transcript }))).status, 400);
  assert.equal((await handler(req('/v1/analyze', { transcript: 'a'.repeat(100001) }))).status, 413);
  assert.equal((await handler(new Request(BASE + '/v1/transcribe', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/octet-stream' }, body: new Uint8Array([1, 2]) }))).status, 400);
  assert.equal(calls.some((call) => call.parameters.p_consume), false); assert.deepEqual(provider, []);
});

test('Edge passes explicit private config to AI and releases its database lease on success', async () => {
  const { handler, calls, provider } = fixture();
  const response = await handler(req('/v1/analyze', { transcript: TRANSCRIPT }));
  assert.equal(response.status, 200); assert.equal((await response.json()).mode, 'ai');
  assert.deepEqual(provider, [{ text: TRANSCRIPT, options: { apiKey: KEY, model: 'gpt-4o-mini' } }]);
  assert.deepEqual(calls.map((call) => call.name), ['pip_backend_authorize', 'pip_backend_authorize', 'pip_backend_release']);
  assert.equal(calls[0].parameters.p_consume, false); assert.equal(calls[1].parameters.p_consume, true);
  assert.deepEqual(calls[2].parameters, { p_request_id: 'synthetic-lease' });
});

test('Edge enforces revoked, exhausted and busy demo codes before provider access', async () => {
  for (const code of ['invalid_access_code', 'rate_limited', 'demo_quota', 'busy']) {
    const { handler, provider } = fixture({ rpc: async () => ({ ok: false, code, apiKey: KEY }) });
    const response = await handler(req('/v1/analyze', { transcript: TRANSCRIPT }));
    assert.equal(response.status, code === 'invalid_access_code' ? 401 : 429);
    const output = await response.json(); assert.equal(output.code, code); assert.ok(!JSON.stringify(output).includes(KEY)); assert.deepEqual(provider, []);
  }
  const { handler, provider } = fixture({ rpc: async () => ({ ...configured, aiConfigured: false }) });
  assert.equal((await handler(req('/v1/analyze', { transcript: TRANSCRIPT }))).status, 503); assert.deepEqual(provider, []);
});

test('Edge failures retain only fixed diagnostics and always release an acquired lease', async () => {
  for (const [reason, code] of [['invalid API key', 'provider_auth'], ['rate limit', 'provider_quota'], ['evidence not in transcript', 'analysis_evidence'], ['cut off', 'analysis_incomplete'], ['unexpected format', 'analysis_format'], ['unknown', 'provider_unavailable']]) {
    const { handler, calls } = fixture({ analyze: async () => { throw new Error(`${reason} ${KEY} ${TOKEN} ${TRANSCRIPT}`); } });
    const response = await handler(req('/v1/analyze', { transcript: TRANSCRIPT }));
    const output = await response.json(); assert.equal(output.code, code);
    for (const secret of [KEY, TOKEN, TRANSCRIPT]) assert.ok(!JSON.stringify(output).includes(secret));
    assert.equal(calls.at(-1).name, 'pip_backend_release');
  }
  const { handler } = fixture({ rpc: async () => { throw new Error(KEY + TOKEN); } });
  const result = await (await handler(req('/v1/config'))).json(); assert.equal(result.code, 'backend_error'); assert.ok(!JSON.stringify(result).includes(KEY));
});

test('real analysis helper maps provider auth, quota and outages to distinct Edge diagnostics', async () => {
  for (const [upstreamStatus, code] of [[401, 'provider_auth'], [403, 'provider_auth'], [404, 'provider_auth'], [429, 'provider_quota'], [500, 'provider_unavailable'], [503, 'provider_unavailable'], [504, 'provider_timeout']]) {
    const analyze = (transcript, options) => analyzeWithAI(transcript, { ...options, fetchImpl: async () => ({ ok: false, status: upstreamStatus }) });
    const { handler } = fixture({ analyze });
    const response = await handler(req('/v1/analyze', { transcript: TRANSCRIPT }));
    assert.equal((await response.json()).code, code, `Upstream HTTP ${upstreamStatus}`);
  }
});

test('Supabase RPC transports only hashes and service credentials to the fixed database endpoint', async () => {
  let sent;
  const rpc = createSupabaseRpc({ projectUrl: 'https://example.supabase.co', serviceRoleKey: 'synthetic-service-role', fetchImpl: async (url, options) => { sent = { url, options }; return { ok: true, json: async () => configured }; } });
  assert.deepEqual(await rpc('pip_backend_authorize', { p_token_hash: 'a'.repeat(64), p_consume: false }), configured);
  assert.equal(sent.url, 'https://example.supabase.co/rest/v1/rpc/pip_backend_authorize');
  assert.equal(sent.options.redirect, 'error'); assert.equal(sent.options.headers.apikey, 'synthetic-service-role');
  await assert.rejects(rpc('pip_backend_configure', {}), /Unsupported/);
  const broken = createSupabaseRpc({ projectUrl: 'https://example.supabase.co', serviceRoleKey: 'synthetic-service-role', fetchImpl: async () => ({ ok: false, text: async () => KEY }) });
  await assert.rejects(broken('pip_backend_authorize', {}), (error) => !error.message.includes(KEY));
});

test('Google auth verifies the token before RPC, body consumption or provider use', async () => {
  for (const code of ['google_auth_required', 'google_auth_unavailable']) {
    const { handler, calls, provider } = fixture({ verifyGoogleIdToken: async () => { throw Object.assign(new Error('private-token-material'), { code }); } });
    const response = await handler(req('/v1/analyze', { transcript: TRANSCRIPT }, { 'X-Pip-Auth': 'google', Authorization: 'Bearer synthetic.google.token' }));
    assert.equal(response.status, code === 'google_auth_required' ? 401 : 503); assert.equal((await response.json()).code, code);
    assert.deepEqual(calls, []); assert.deepEqual(provider, []);
  }
  const { handler, calls } = fixture({ verifyGoogleIdToken: async () => { throw new Error('Must not verify unsupported mode'); } });
  assert.equal((await handler(req('/v1/config', undefined, { 'X-Pip-Auth': 'unknown' }))).status, 401);
  assert.equal((await handler(req('/v1/config', undefined, { 'X-Pip-Auth': 'google', Authorization: '' }))).status, 401);
  assert.deepEqual(calls, []);
});

test('Google auth passes only verified subject/email to service RPC and never exposes tokens or Vault credentials', async () => {
  const idToken = 'synthetic.google.idtoken'; let verified;
  const { handler, calls } = fixture({ verifyGoogleIdToken: async (value) => { verified = value; return { sub: '123456789', email: 'reviewer@example.com' }; } });
  const headers = { 'X-Pip-Auth': 'google', Authorization: `Bearer ${idToken}` };
  const config = await handler(req('/v1/config', undefined, headers)); assert.equal(config.status, 200);
  assert.deepEqual(await config.json(), { aiConfigured: true, analysisModel: 'gpt-4o-mini', transcriptionModel: 'gpt-transcribe' });
  calls.length = 0;
  assert.equal((await handler(req('/v1/analyze', { transcript: TRANSCRIPT, email: 'attacker@example.com' }, headers))).status, 200);
  assert.equal(verified, idToken);
  assert.deepEqual(calls, [
    { name: 'pip_backend_authorize_google', parameters: { p_subject: '123456789', p_email: 'reviewer@example.com', p_consume: false } },
    { name: 'pip_backend_authorize_google', parameters: { p_subject: '123456789', p_email: 'reviewer@example.com', p_consume: true } },
    { name: 'pip_backend_release', parameters: { p_request_id: 'synthetic-lease' } },
  ]);
  assert.ok(!JSON.stringify(calls).includes(idToken)); assert.ok(!JSON.stringify(calls).includes('attacker'));
});

test('Google account blocking and daily/cumulative budgets stop provider calls; missing migration fails closed', async () => {
  const verifyGoogleIdToken = async () => ({ sub: '123456789', email: 'reviewer@example.com' });
  const headers = { 'X-Pip-Auth': 'google', Authorization: 'Bearer synthetic.google.idtoken' };
  for (const code of ['account_blocked', 'daily_quota', 'service_quota', 'busy', 'rate_limited']) {
    const { handler, provider } = fixture({ verifyGoogleIdToken, rpc: async () => ({ ok: false, code, apiKey: KEY }) });
    const response = await handler(req('/v1/analyze', { transcript: TRANSCRIPT }, headers));
    assert.equal(response.status, code === 'account_blocked' ? 403 : 429); assert.equal((await response.json()).code, code); assert.deepEqual(provider, []);
  }
  const { handler, provider } = fixture({ verifyGoogleIdToken, rpc: async () => { throw new Error('Function missing'); } });
  assert.equal((await (await handler(req('/v1/config', undefined, headers))).json()).code, 'backend_error'); assert.deepEqual(provider, []);
});
