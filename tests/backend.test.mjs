import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openConfigStore } from '../backend/config-store.mjs';
import { createBackendServer } from '../backend/server.mjs';
import { parseArguments } from '../backend/run.mjs';

const TOKEN = 't'.repeat(43);
const KEY = 'synthetic-provider-secret';
const TRANSCRIPT = 'Maya: Please send a follow-up email to the design team.';
function memoryStore(initial = {}) {
  let config = { apiKey: KEY, clientToken: TOKEN, analysisModel: 'gpt-4o-mini', transcriptionModel: 'gpt-transcribe', ...initial };
  return { get: () => ({ ...config }), update: async (patch) => { config = { ...config, ...patch }; return { ...config }; } };
}
async function withBackend(options, fn) {
  const server = createBackendServer({ store: memoryStore(), ...options });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); }
  finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
}
function post(base, path, value, headers = {}) {
  return fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(value) });
}
function wav() {
  const bytes = Buffer.alloc(48);
  bytes.write('RIFF'); bytes.writeUInt32LE(40, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(16000, 24); bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(4, 40);
  return bytes;
}

test('backend config persists privately without exposing API keys to setup or clients', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pip-backend-config-'));
  try {
    const store = await openConfigStore(directory);
    assert.equal(store.get().apiKey, ''); assert.match(store.get().clientToken, /^[A-Za-z0-9_-]{43}$/);
    const originalToken = store.get().clientToken;
    await store.update({ apiKey: KEY, analysisModel: 'gpt-4o-mini' });
    await store.update({ apiKey: '', transcriptionModel: 'gpt-transcribe' });
    const restored = await openConfigStore(directory);
    assert.equal(restored.get().apiKey, KEY); assert.equal(restored.get().clientToken, originalToken);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal((await stat(join(directory, 'settings.json'))).mode & 0o777, 0o600);
    await withBackend({ store: restored }, async (base) => {
      const admin = await fetch(base + '/admin/config').then((r) => r.json());
      assert.equal(admin.configured, true); assert.equal(admin.clientToken, originalToken); assert.ok(!JSON.stringify(admin).includes(KEY));
      const client = await fetch(base + '/v1/config', { headers: { Authorization: `Bearer ${originalToken}` } }).then((r) => r.json());
      assert.equal(client.aiConfigured, true); assert.ok(!JSON.stringify(client).includes(KEY)); assert.ok(!JSON.stringify(client).includes(originalToken));
      const changed = await post(base, '/admin/config', { rotateClientToken: true }, { Origin: base });
      assert.equal(changed.status, 200); assert.notEqual((await changed.json()).clientToken, originalToken);
      assert.equal((await fetch(base + '/v1/config', { headers: { Authorization: `Bearer ${originalToken}` } })).status, 401);
    });
    await writeFile(join(directory, 'settings.json'), '{broken');
    await assert.rejects(openConfigStore(directory), /not overwritten/);
    assert.equal(await readFile(join(directory, 'settings.json'), 'utf8'), '{broken');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('local admin rejects cross-origin writes and host spoofing; public listeners never expose owner setup', async () => {
  await withBackend({}, async (base) => {
    assert.equal((await fetch(base + '/setup')).status, 200);
    assert.equal((await post(base, '/admin/config', { apiKey: 'changed' })).status, 403);
    assert.equal((await post(base, '/admin/config', { apiKey: 'changed' }, { Origin: 'https://unrelated.example' })).status, 403);
    const spoofed = await new Promise((resolve, reject) => { const req = httpRequest(base + '/admin/config', { headers: { Host: 'attacker.example' } }, (res) => { res.resume(); resolve(res.statusCode); }); req.on('error', reject); req.end(); });
    assert.equal(spoofed, 403);
    assert.equal((await fetch(base + '/admin/config', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await post(base, '/admin/config', { apiKey: 'changed' }, { Origin: base })).status, 200);
  });
  await withBackend({ bindHost: '0.0.0.0' }, async (base) => {
    for (const path of ['/setup', '/setup.js', '/setup.css', '/admin/config']) assert.equal((await fetch(base + path)).status, 403);
    assert.deepEqual(await fetch(base + '/health').then((r) => r.json()), { ok: true, service: 'pip-backend' });
  });
});

test('AI routes require a connection code and reject invalid input before calling providers', async () => {
  let calls = 0;
  await withBackend({ analyze: async () => { calls++; return {}; }, transcribe: async () => { calls++; return {}; } }, async (base) => {
    const rejected = await post(base, '/v1/analyze', { transcript: TRANSCRIPT }, { Authorization: 'Bearer wrong' });
    assert.equal(rejected.status, 401); assert.equal((await rejected.json()).code, 'invalid_access_code');
    assert.equal((await post(base, '/v1/analyze', { transcript: TRANSCRIPT }, { Origin: 'https://unrelated.example' })).status, 403);
    assert.equal((await post(base, '/v1/analyze', { transcript: 'short' })).status, 400);
    assert.equal((await post(base, '/v1/analyze', { transcript: 'a'.repeat(20001) })).status, 400);
    assert.equal((await post(base, '/v1/analyze', { transcript: 'a'.repeat(100001) })).status, 413);
    assert.equal((await post(base, '/v1/transcribe', {})).status, 415);
    assert.equal((await fetch(base + '/v1/transcribe', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/octet-stream' }, body: Buffer.from('bad audio') })).status, 400);
    assert.equal(calls, 0);
    for (const path of ['/settings.json', '/.pip-backend/settings.json', '/server.mjs', '/.env']) assert.equal((await fetch(base + path)).status, 404);
  });
  await withBackend({ store: memoryStore({ apiKey: '' }), analyze: () => { throw new Error('must not be called'); } }, async (base) => {
    const response = await post(base, '/v1/analyze', { transcript: TRANSCRIPT }); assert.equal(response.status, 503); assert.equal((await response.json()).code, 'not_configured');
  });
});

test('backend forwards valid transcript and WAV with explicit server-side models and key', async () => {
  const calls = [];
  await withBackend({ analyze: async (text, options) => { calls.push({ text, options }); return { title: 'Planning', tasks: [], mode: 'ai' }; }, transcribe: async (options) => { calls.push(options); return { text: TRANSCRIPT }; } }, async (base) => {
    const response = await post(base, '/v1/analyze', { transcript: TRANSCRIPT });
    assert.equal(response.status, 200); assert.equal((await response.json()).mode, 'ai');
    assert.deepEqual(calls[0], { text: TRANSCRIPT, options: { apiKey: KEY, model: 'gpt-4o-mini' } });
    const audio = await fetch(base + '/v1/transcribe', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/octet-stream', 'X-Pip-Language': 'en' }, body: wav() });
    assert.equal(audio.status, 200); assert.deepEqual(await audio.json(), { text: TRANSCRIPT });
    assert.equal(calls[1].apiKey, KEY); assert.equal(calls[1].model, 'gpt-transcribe'); assert.equal(calls[1].language, 'en'); assert.equal(calls[1].audio.byteLength, 48);
  });
});

test('provider failures are classified without reflecting provider text, transcript, key, or connection code', async () => {
  const cases = [
    ['HTTP 401 invalid API key', 'provider_auth', 502], ['insufficient quota', 'provider_quota', 429], ['timed out', 'provider_timeout', 504],
    ['evidence does not match transcript', 'analysis_evidence', 502], ['answer was cut off', 'analysis_incomplete', 502], ['unexpected format', 'analysis_format', 502], ['declined', 'analysis_declined', 502], ['unknown failure', 'provider_unavailable', 502],
  ];
  for (const [reason, code, status] of cases) await withBackend({ analyze: async () => { throw new Error(`${reason}: ${KEY} ${TOKEN} ${TRANSCRIPT}`); } }, async (base) => {
    const response = await post(base, '/v1/analyze', { transcript: TRANSCRIPT });
    assert.equal(response.status, status); const result = await response.json(); assert.equal(result.code, code);
    for (const secret of [KEY, TOKEN, TRANSCRIPT]) assert.ok(!JSON.stringify(result).includes(secret));
  });
});

test('backend caps concurrent provider requests and releases capacity after failures', async () => {
  let release; let started = 0; const gate = new Promise((resolve) => { release = resolve; });
  await withBackend({ analyze: async () => { started++; await gate; throw new Error('synthetic failure'); } }, async (base) => {
    const first = post(base, '/v1/analyze', { transcript: TRANSCRIPT });
    const second = post(base, '/v1/analyze', { transcript: TRANSCRIPT });
    while (started < 2) await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await post(base, '/v1/analyze', { transcript: TRANSCRIPT })).status, 429);
    release(); assert.equal((await first).status, 502); assert.equal((await second).status, 502);
    assert.equal((await post(base, '/v1/analyze', { transcript: TRANSCRIPT })).status, 502); assert.equal(started, 3);
  });
});

test('backend has a bounded per-minute budget and CLI settings do not require environment variables', async () => {
  let time = 1000;
  await withBackend({ analyze: async () => ({ tasks: [] }), requestLimit: 1, now: () => time }, async (base) => {
    assert.equal((await post(base, '/v1/analyze', { transcript: TRANSCRIPT })).status, 200);
    const limited = await post(base, '/v1/analyze', { transcript: TRANSCRIPT }); assert.equal(limited.status, 429); assert.equal((await limited.json()).code, 'rate_limited');
    time += 60000; assert.equal((await post(base, '/v1/analyze', { transcript: TRANSCRIPT })).status, 200);
  });
  assert.equal(parseArguments([]).port, 4174); assert.equal(parseArguments([]).host, '127.0.0.1');
  assert.deepEqual(parseArguments(['--host', '0.0.0.0', '--port', '9000', '--data-dir', '/tmp/pip-data']), { host: '0.0.0.0', port: 9000, dataDir: '/tmp/pip-data' });
  assert.throws(() => parseArguments(['--port', '0'])); assert.throws(() => parseArguments(['--api-key', 'never-in-arguments']));
});
