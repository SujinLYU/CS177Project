import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackendClient, normalizeBackendConnection, DEFAULT_BACKEND_URL } from '../desktop/backend-client.mjs';
import { encodeWav } from '../desktop/audio-capture.mjs';

const accessCode = 'test-only-backend-access-code';
const transcript = 'Maya: I will send a follow-up email to the design team.';
const audio = () => encodeWav(new Float32Array(16000).fill(0.1));
const response = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const analysis = () => ({
  title: 'Design planning', summary: ['Follow up with design.'], decisions: [], actionItems: [], mode: 'ai',
  tasks: [{ id: 'server-task', type: 'email', title: 'Follow up', description: 'Draft the design follow-up.', owner: 'Maya', evidence: transcript, draft: 'To: [confirm recipient]\nSubject: Design planning\n\nHi team, here are our next steps.', estimateMinutes: 4, status: 'suggested' }],
});

test('backend URL permits local HTTP and clean hosted base paths without embedded secrets', () => {
  assert.deepEqual(normalizeBackendConnection(), { baseUrl: DEFAULT_BACKEND_URL, accessCode: '' });
  for (const baseUrl of ['http://localhost:4174', 'http://127.0.0.1:4174/', 'http://[::1]:4174', 'https://pip.example.test/']) {
    assert.equal(normalizeBackendConnection({ baseUrl, accessCode: ` ${accessCode} ` }).accessCode, accessCode);
  }
  assert.equal(normalizeBackendConnection({ baseUrl: ' https://PIP.example.test:443/ ' }).baseUrl, 'https://pip.example.test');
  for (const baseUrl of [
    'http://pip.example.test', 'http://192.168.1.4:4174', 'http://localhost.example.test',
    'file:///tmp/pip', 'https://user:password@example.test', 'https://example.test/api%2Fsecret',
    'https://example.test?token=private', 'https://example.test/#private', 'https://exam\nple.test', 'http:\\localhost:4174',
  ]) {
    assert.throws(() => normalizeBackendConnection({ baseUrl, accessCode }), /backend|HTTPS|origin/i);
  }
  assert.throws(() => normalizeBackendConnection({ accessCode: 'code\r\nInjected: true' }), /access code/);
  assert.throws(() => normalizeBackendConnection({ accessCode: 'a'.repeat(513) }), /access code/);
  assert.throws(() => createBackendClient(), /Connect Pip/);
  assert.equal(normalizeBackendConnection({ baseUrl: `${DEFAULT_BACKEND_URL}/` }).baseUrl, DEFAULT_BACKEND_URL);
});

test('backend client authenticates requests, forbids redirects, and returns only public configuration', async () => {
  let calls = 0;
  const client = createBackendClient({ baseUrl: 'https://pip.example.test/', accessCode, fetchImpl: async (url, options) => {
    calls += 1;
    assert.equal(url, 'https://pip.example.test/v1/config');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, `Bearer ${accessCode}`);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
    assert.ok(options.signal instanceof AbortSignal);
    return response({ aiConfigured: true, analysisModel: 'gpt-4o-mini', transcriptionModel: 'gpt-transcribe', apiKey: 'private-provider-key', clientToken: accessCode });
  } });
  assert.deepEqual(await client.getConfig(), { aiConfigured: true, analysisModel: 'gpt-4o-mini', transcriptionModel: 'gpt-transcribe' });
  assert.equal(calls, 1);
});

test('analysis submits only transcript JSON and receives reviewable AI tasks', async () => {
  const client = createBackendClient({ accessCode, fetchImpl: async (url, options) => {
    assert.equal(url, `${DEFAULT_BACKEND_URL}/v1/analyze`);
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(options.body), { transcript });
    return response({ ...analysis(), providerDebug: 'private-server-details' });
  } });
  const result = await client.analyze({ transcript: `  ${transcript}\n` });
  assert.equal(result.mode, 'ai');
  assert.equal(result.tasks[0].status, 'suggested');
  assert.equal(result.tasks[0].evidence, transcript);
  assert.equal(result.tasks[0].id, 'task-1');
  assert.ok(!JSON.stringify(result).includes('private-server-details'));
});

test('transcription sends raw validated WAV and an optional language hint, without a provider key', async () => {
  const wav = audio();
  const client = createBackendClient({ accessCode, fetchImpl: async (url, options) => {
    assert.equal(url, `${DEFAULT_BACKEND_URL}/v1/transcribe`);
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['Content-Type'], 'application/octet-stream');
    assert.equal(options.headers['X-Pip-Language'], 'zh');
    assert.equal(options.headers.Authorization, `Bearer ${accessCode}`);
    assert.equal(options.body, wav);
    return response({ text: '  我们下周跟进。  ', providerKey: 'private-key' });
  } });
  assert.deepEqual(await client.transcribe({ audio: wav, language: 'zh' }), { text: '我们下周跟进。' });
});

test('invalid transcript, recording, or language never reaches the backend', async () => {
  let calls = 0;
  const client = createBackendClient({ accessCode, fetchImpl: async () => { calls += 1; throw new Error('must not call'); } });
  await assert.rejects(client.analyze({ transcript: 'short' }), /20 characters/);
  await assert.rejects(client.analyze({ transcript: 'a'.repeat(20001) }), /20,000/);
  await assert.rejects(client.transcribe({ audio: new ArrayBuffer(1) }), /empty or invalid/);
  await assert.rejects(client.transcribe({ audio: audio(), mimeType: 'video/webm' }), /Only recorded WAV/);
  await assert.rejects(client.transcribe({ audio: audio(), language: 'en\r\nX-Test:bad' }), /language code/);
  assert.equal(calls, 0);
});

test('backend failures use fixed diagnostics, hide remote secrets, and never retry automatically', async () => {
  for (const [status, code, expected] of [
    [401, 'invalid_access_code', /access code/], [403, 'forbidden', /denied/],
    [404, 'not_found', /backend API/], [413, 'invalid_request', /rejected/],
    [429, 'rate_limited', /limit/], [503, 'not_configured', /backend owner.*setup/],
    [502, 'analysis_incomplete', /incomplete/], [502, 'analysis_evidence', /evidence.*transcript/],
    [502, 'analysis_declined', /declined/], [502, 'provider_auth', /authenticate/],
    [429, 'provider_quota', /usage limit/], [504, 'provider_timeout', /timed out/],
    [502, 'unknown-private-code', /could not complete/],
  ]) {
    let calls = 0;
    const client = createBackendClient({ accessCode, fetchImpl: async () => {
      calls += 1;
      return response({ error: `${accessCode} private-provider-key private-transcript`, code }, status);
    } });
    await assert.rejects(client.getConfig(), (error) => {
      assert.match(error.message, expected);
      assert.equal(error.status, status);
      assert.doesNotMatch(error.message, /test-only|private/);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('network and redirect failures never echo request credentials', async () => {
  for (const [error, expected] of [[new Error(`redirect blocked ${accessCode}`), /Could not reach/], [new DOMException(accessCode, 'TimeoutError'), /timed out/]]) {
    const client = createBackendClient({ accessCode, fetchImpl: async () => { throw error; } });
    await assert.rejects(client.getConfig(), (result) => {
      assert.match(result.message, expected);
      assert.ok(!result.message.includes(accessCode));
      return true;
    });
  }
});

test('malformed or oversized replies cannot replace valid meeting data or leak parsing output', async () => {
  const badEvidence = analysis(); badEvidence.tasks[0].evidence = 'Made-up task.';
  for (const data of [{ text: 'not analysis' }, null, { ...analysis(), tasks: [null] }, badEvidence, { ...analysis(), mode: 'demo' }]) {
    const client = createBackendClient({ accessCode, fetchImpl: async () => response(data) });
    await assert.rejects(client.analyze({ transcript }), /invalid response/);
  }
  let canceled = false;
  const oversized = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(20000)); },
    cancel() { canceled = true; },
  });
  const client = createBackendClient({ accessCode, fetchImpl: async () => new Response(oversized) });
  await assert.rejects(client.getConfig(), /invalid response/);
  assert.equal(canceled, true);
  const malformed = createBackendClient({ accessCode, fetchImpl: async () => new Response(`${accessCode} private-provider-key`) });
  await assert.rejects(malformed.getConfig(), (error) => {
    assert.match(error.message, /invalid response/);
    assert.doesNotMatch(error.message, /test-only|private/);
    return true;
  });
});

test('Google backend credentials are fetched per request and sent only to the built-in endpoint', async () => {
  let credentials = 0; let requests = 0;
  const credentialProvider = async () => ({ idToken: `header.payload.signature${++credentials}`, accountEmail: 'reviewer@example.com' });
  for (const baseUrl of ['https://other.example.test', 'http://localhost:4174', `${DEFAULT_BACKEND_URL}/other`, 'https://tcfmjrlfhjbvczycoyxu.supabase.co']) {
    assert.throws(() => createBackendClient({ baseUrl, credentialProvider }), /built-in/);
  }
  assert.equal(credentials, 0);
  const client = createBackendClient({ credentialProvider, accessCode: 'legacy-not-used', fetchImpl: async (url, options) => {
    requests++;
    assert.equal(url, `${DEFAULT_BACKEND_URL}/v1/config`);
    assert.equal(options.headers.Authorization, `Bearer header.payload.signature${requests}`);
    assert.equal(options.headers['X-Pip-Auth'], 'google');
    assert.equal(options.redirect, 'error');
    return response({ aiConfigured: true, analysisModel: 'a', transcriptionModel: 't', idToken: 'private' });
  } });
  await client.getConfig(); await client.getConfig();
  assert.equal(credentials, 2); assert.equal(requests, 2);
});

test('Google credential failures never reach the network or expose token provider diagnostics', async () => {
  let calls = 0;
  for (const provider of [async () => { throw new Error('private-id-token'); }, async () => ({ idToken: 'not-a-jwt', accountEmail: 'person@example.com' }), async () => ({ idToken: 'a.b.c', accountEmail: '' })]) {
    const client = createBackendClient({ credentialProvider: provider, fetchImpl: async () => { calls++; } });
    await assert.rejects(client.getConfig(), (error) => /Sign in to Google/.test(error.message) && !error.message.includes('private'));
  }
  assert.equal(calls, 0);
});

test('cloud Google authentication and usage errors use safe fixed copy without retry', async () => {
  for (const [code, status] of [['google_auth_required', 401], ['google_auth_unavailable', 503], ['account_blocked', 403], ['daily_quota', 429], ['service_quota', 429]]) {
    let calls = 0;
    const client = createBackendClient({ credentialProvider: async () => ({ idToken: 'header.payload.signature', accountEmail: 'person@example.com' }), fetchImpl: async () => { calls++; return response({ code, error: 'private identity token' }, status); } });
    await assert.rejects(client.getConfig(), (error) => error.status === status && !error.message.includes('private'));
    assert.equal(calls, 1);
  }
});
