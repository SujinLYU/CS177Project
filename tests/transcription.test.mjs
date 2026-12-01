import test from 'node:test';
import assert from 'node:assert/strict';
import { transcribeAudio, validateAudio, MAX_TRANSCRIPTION_BYTES } from '../desktop/transcription.mjs';
import { encodeWav } from '../desktop/audio-capture.mjs';

const audio = () => encodeWav(new Float32Array(16000).fill(0.1));

test('transcription submits independent WAV multipart data and an explicit backend credential', async () => {
  let calls = 0;
  const result = await transcribeAudio({ audio: audio(), apiKey: 'test-secret', language: 'zh', fetchImpl: async (url, request) => {
    calls++;
    assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
    assert.equal(request.headers.Authorization, 'Bearer test-secret');
    assert.equal(request.headers['Content-Type'], undefined, 'fetch must generate the multipart boundary');
    assert.equal(request.body.get('model'), 'gpt-transcribe');
    assert.equal(request.body.get('languages[]'), 'zh');
    const file = request.body.get('file');
    assert.equal(file.name, 'meeting.wav');
    assert.equal(file.type, 'audio/wav');
    validateAudio(await file.arrayBuffer());
    assert.ok(request.signal instanceof AbortSignal);
    return new Response(JSON.stringify({ text: '  我们下周跟进。 ', languages: [{ code: 'zh' }] }), { status: 200 });
  } });
  assert.equal(calls, 1);
  assert.deepEqual(result, { text: '我们下周跟进。' });
});

test('invalid audio and missing credentials fail before an outbound call', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error('must not call'); };
  await assert.rejects(transcribeAudio({ audio: new ArrayBuffer(10), apiKey: 'key', fetchImpl }), /empty or invalid/);
  await assert.rejects(transcribeAudio({ audio: audio(), mimeType: 'video/webm', apiKey: 'key', fetchImpl }), /Only recorded WAV/);
  await assert.rejects(transcribeAudio({ audio: new ArrayBuffer(MAX_TRANSCRIPTION_BYTES + 1), apiKey: 'key', fetchImpl }), /too large/);
  await assert.rejects(transcribeAudio({ audio: audio(), fetchImpl }), /not configured/);
  const malformed = audio(); new DataView(malformed).setUint32(40, 1, true);
  await assert.rejects(transcribeAudio({ audio: malformed, apiKey: 'key', fetchImpl }), /valid 16 kHz/);
  assert.equal(calls, 0);
});

test('provider errors are actionable and never expose provider bodies or pretend to transcribe', async () => {
  for (const [status, expected] of [[401, /authentication failed.*HTTP 401/], [403, /denied permission.*HTTP 403/], [429, /rate or quota limit/], [503, /HTTP 503/], [404, /transcription model.*backend setup/]]) {
    await assert.rejects(transcribeAudio({ audio: audio(), apiKey: 'secret-key', fetchImpl: async () => new Response('secret-key internal traceback', { status }) }), (error) => {
      assert.match(error.message, expected);
      assert.ok(!error.message.includes('secret-key'));
      assert.ok(!error.message.includes('traceback'));
      return true;
    });
  }
});

test('authentication and model diagnostics distinguish API key, permissions, region and model access', async () => {
  for (const [status, code, expected] of [
    [401, 'invalid_api_key', /backend credential.*HTTP 401: invalid_api_key/],
    [403, 'insufficient_permissions', /API key’s audio\/transcriptions permissions/],
    [403, 'model_access_denied', /project cannot access the configured transcription model/],
    [403, 'unsupported_country_region_territory', /country or region.*HTTP 403/],
    [404, 'model_not_found', /model was not found or is unavailable.*HTTP 404/],
  ]) {
    const payload = { error: { code, message: 'secret-key private transcript user@example.com', param: 'private-account-id', type: 'private-provider-type' } };
    await assert.rejects(transcribeAudio({ audio: audio(), apiKey: 'secret-key', fetchImpl: async () => new Response(JSON.stringify(payload), { status }) }), (error) => {
      assert.match(error.message, expected);
      assert.match(error.message, /save audio before restarting Pip/);
      assert.doesNotMatch(error.message, /secret-key|private|user@example.com/);
      return true;
    });
  }
});

test('billing quota errors advise account changes while rate errors advise waiting', async () => {
  for (const [code, type, expected] of [
    ['credit_balance_exhausted', 'insufficient_quota', /API credits are exhausted/],
    ['project_spend_limit_exceeded', 'insufficient_quota', /project spend limit/],
    ['organization_spend_limit_exceeded', 'insufficient_quota', /organization spend limit/],
    ['organization_usage_limit_exceeded', 'insufficient_quota', /organization usage limit/],
    [null, 'insufficient_quota', /API quota is exhausted/],
    ['rate_limit_exceeded', 'rate_limit_error', /Wait before retrying/],
    ['slow_down', 'rate_limit_error', /Wait before retrying/],
  ]) {
    await assert.rejects(transcribeAudio({ audio: audio(), apiKey: 'key', fetchImpl: async () => new Response(JSON.stringify({ error: { code, type, message: 'private-message' } }), { status: 429 }) }), (error) => {
      assert.match(error.message, expected);
      assert.match(error.message, /HTTP 429/);
      assert.doesNotMatch(error.message, /private-message/);
      return true;
    });
  }
});

test('only allowlisted diagnostic codes are used and malformed envelopes retain a safe status error', async () => {
  for (const payload of [
    { error: { code: 'invalid_api_key secret-key', type: 'secret-key', message: 'private transcript' } },
    { error: { code: { invalid_api_key: 'secret-key' }, type: ['insufficient_quota'], message: 'private transcript' } },
    null,
  ]) {
    await assert.rejects(transcribeAudio({ audio: audio(), apiKey: 'secret-key', fetchImpl: async () => new Response(JSON.stringify(payload), { status: 401 }) }), (error) => {
      assert.match(error.message, /authentication failed.*HTTP 401/);
      assert.doesNotMatch(error.message, /invalid_api_key|secret-key|private transcript/);
      return true;
    });
  }
});

test('oversized and unreadable provider error bodies fall back without exposing content', async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: { code: 'invalid_api_key', message: `secret-key ${'x'.repeat(9000)}` } }))); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(transcribeAudio({ audio: audio(), apiKey: 'secret-key', fetchImpl: async () => new Response(body, { status: 401 }) }), (error) => {
    assert.match(error.message, /authentication failed.*HTTP 401/);
    assert.doesNotMatch(error.message, /secret-key|invalid_api_key/);
    return true;
  });
  assert.equal(cancelled, true);
  const unreadable = new ReadableStream({ start(controller) { controller.error(new Error('secret-key body failure')); } });
  await assert.rejects(transcribeAudio({ audio: audio(), apiKey: 'secret-key', fetchImpl: async () => new Response(unreadable, { status: 403 }) }), (error) => {
    assert.match(error.message, /denied permission.*HTTP 403/);
    assert.doesNotMatch(error.message, /secret-key|body failure/);
    return true;
  });
});

test('network, timeout and malformed output retain an explicit retry error', async () => {
  await assert.rejects(transcribeAudio({ audio: audio(), apiKey: 'key', fetchImpl: async () => { throw new TypeError('network'); } }), /connection/);
  await assert.rejects(transcribeAudio({ audio: audio(), apiKey: 'key', fetchImpl: async () => { throw new DOMException('aborted', 'TimeoutError'); } }), /timed out/);
  await assert.rejects(transcribeAudio({ audio: audio(), apiKey: 'key', fetchImpl: async () => new Response(JSON.stringify({ done: true })) }), /invalid transcript/);
  assert.deepEqual(await transcribeAudio({ audio: audio(), apiKey: 'key', fetchImpl: async () => new Response(JSON.stringify({ text: '' })) }), { text: '' });
});
