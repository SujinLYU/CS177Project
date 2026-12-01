import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { analyzeWithAI, createAppServer, validateAIResult } from '../server.mjs';
import { SAMPLE_TRANSCRIPT } from '../extension/lib/sample.mjs';

async function withServer(options, callback) {
  const server = createAppServer(options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await callback(base); }
  finally { await new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }); }
}

function post(base, data, headers = {}) {
  return fetch(`${base}/api/analyze`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) });
}

test('demo API works without credentials; AI requires explicit mode and key', async () => {
  await withServer({ apiKey: '' }, async (base) => {
    const health = await fetch(`${base}/api/health`).then((res) => res.json());
    assert.deepEqual(health, { ok: true, aiConfigured: false });
    const demo = await post(base, { transcript: SAMPLE_TRANSCRIPT, mode: 'demo' });
    assert.equal(demo.status, 200);
    assert.equal((await demo.json()).tasks.length, 4);
    assert.equal((await post(base, { transcript: SAMPLE_TRANSCRIPT })).status, 400);
    const unavailable = await post(base, { transcript: SAMPLE_TRANSCRIPT, mode: 'ai' });
    assert.equal(unavailable.status, 503);
    assert.match((await unavailable.json()).error, /backend setup/);
  });
});

test('rejects unrelated website origins and allows only configured extension origin', async () => {
  const extensionId = 'a'.repeat(32);
  await withServer({ extensionId }, async (base) => {
    const data = { transcript: SAMPLE_TRANSCRIPT, mode: 'demo' };
    assert.equal((await post(base, data, { Origin: 'https://example.com' })).status, 403);
    assert.equal((await post(base, data, { Origin: `chrome-extension://${'b'.repeat(32)}` })).status, 403);
    const allowed = await post(base, data, { Origin: `chrome-extension://${extensionId}` });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('access-control-allow-origin'), `chrome-extension://${extensionId}`);
  });
});

test('static server exposes frontend assets only', async () => {
  await withServer({}, async (base) => {
    for (const path of ['/.env', '/server.mjs', '/%2e%2e/.env', '/lib/../../../.git/config']) {
      assert.equal((await fetch(`${base}${path}`)).status, 404, path);
    }
    const asset = await fetch(`${base}/lib/analyzer.mjs`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /javascript/);
  });
});

test('AI uses structured output with store:false and keeps API key on backend', async () => {
  const evidence = 'Maya: I will send a follow-up email to the design team.';
  const result = {
    title: 'Planning', summary: ['Follow up with design.'], decisions: [], actionItems: [],
    tasks: [{ type: 'email', title: 'Follow up', description: 'Draft the follow-up.', owner: 'Maya', evidence, draft: 'To: [confirm recipient]\nHi team,', estimateMinutes: 4 }],
  };
  let sent;
  await withServer({ apiKey: 'test-only-key', fetchImpl: async (url, options) => {
    sent = { url, options, body: JSON.parse(options.body) };
    return { ok: true, json: async () => ({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] }) };
  } }, async (base) => {
    const response = await post(base, { transcript: evidence, mode: 'ai' });
    assert.equal(response.status, 200);
    const output = await response.json();
    assert.equal(output.mode, 'ai');
    assert.equal(output.tasks[0].status, 'suggested');
    assert.equal(output.tasks[0].id, 'task-1');
    assert.ok(!JSON.stringify(output).includes('test-only-key'));
    assert.equal(sent.url, 'https://api.openai.com/v1/responses');
    assert.equal(sent.body.store, false);
    assert.equal(sent.body.text.format.strict, true);
    assert.equal(sent.body.text.format.type, 'json_schema');
  });
});

test('untrusted provider results with fabricated evidence are rejected', () => {
  assert.throws(() => validateAIResult({
    title: 'Meeting', summary: [], decisions: [], actionItems: [],
    tasks: [{ type: 'email', title: 'Send', description: 'Send it', owner: 'Maya', evidence: 'Made-up instruction.', draft: 'Hello', estimateMinutes: 3 }],
  }, SAMPLE_TRANSCRIPT), /evidence/);
});

test('provider failure never silently falls back to demo', async () => {
  await withServer({ apiKey: 'test', fetchImpl: async () => ({ ok: false, status: 429 }) }, async (base) => {
    const response = await post(base, { transcript: SAMPLE_TRANSCRIPT, mode: 'ai' });
    assert.equal(response.status, 429);
    const data = await response.json();
    assert.ok(data.error);
    assert.equal(data.tasks, undefined);
  });
});

function analysisFixture(evidence) {
  return {
    title: 'Planning', summary: ['Follow up with design.'], decisions: [], actionItems: [],
    tasks: [{ type: 'email', title: 'Follow up', description: 'Draft the follow-up.', owner: 'Maya', evidence, draft: 'To: [confirm recipient]\nHi team,', estimateMinutes: 4 }],
  };
}

function completedAnalysis(result) {
  return { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] };
}

function freezeDeep(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freezeDeep);
    Object.freeze(value);
  }
  return value;
}

test('whitespace-only evidence differences recover the exact original quote without mutating provider data', () => {
  const quote = 'Maya: I\twill\n  send a follow-up email\u00a0to the design team.';
  const transcript = `🌱 Planning notes\n${quote}\nWe will review progress later.`;
  const evidence = 'Maya: I will send a follow-up email to the design team.';
  const input = analysisFixture(evidence);
  input.tasks[0].owner = 'Not a named participant';
  input.actionItems = [{ title: 'Review progress', owner: 'Unassigned', evidence: 'We will\t review progress later.' }];
  const original = structuredClone(input);
  freezeDeep(input);
  const result = validateAIResult(input, transcript);
  assert.equal(result.tasks[0].evidence, quote);
  assert.equal(result.tasks[0].owner, 'Unassigned');
  assert.equal(result.actionItems[0].evidence, 'We will review progress later.');
  assert.ok(transcript.includes(result.tasks[0].evidence));
  assert.ok(transcript.includes(result.actionItems[0].evidence));
  assert.deepEqual(input, original);
});

test('evidence matching still rejects altered words, punctuation, and negation', () => {
  const transcript = 'Maya: I will not send a follow-up email to the design team.';
  for (const evidence of [
    'Maya: I will send a follow-up email to the design team.',
    'Maya: I will not send a follow-up email to the product team.',
    'Maya: I will not send a follow-up email to the design team!',
  ]) {
    assert.throws(() => validateAIResult(analysisFixture(evidence), transcript), /evidence.*transcript/i);
  }
});

test('AI response errors identify safe failure reasons without leaking provider content or retrying', async (t) => {
  const privateText = 'private-transcript-marker';
  const providerText = 'private-provider-message-marker';
  const malformedText = 'private-malformed-output-marker';
  const transcript = `Maya: Please send a follow-up email about ${privateText}.`;
  const invalidFields = analysisFixture(transcript);
  invalidFields.tasks[0].draft = null;
  const fabricated = analysisFixture(`Send ${providerText} to everyone.`);
  const cases = [
    { name: 'output token limit', payload: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [], error: { message: providerText } }, expected: /cut off/i },
    { name: 'other incomplete response', payload: { status: 'incomplete', incomplete_details: { reason: providerText }, output: [] }, expected: /incomplete/i },
    { name: 'refusal', payload: { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: providerText }] }] }, expected: /declined/i },
    { name: 'refusal within incomplete response', payload: { status: 'incomplete', output: [{ type: 'message', content: [{ type: 'refusal', refusal: providerText }] }] }, expected: /declined/i },
    { name: 'malformed analysis JSON', payload: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: `${malformedText} ${privateText}` }] }] }, expected: /unreadable/i },
    { name: 'empty output', payload: { status: 'completed', output: [] }, expected: /no analysis/i },
    { name: 'malformed payload', payload: { status: 'completed', output: providerText }, expected: /format/i },
    { name: 'null output item', payload: { status: 'completed', output: [null] }, expected: /format/i },
    { name: 'malformed fields', payload: completedAnalysis(invalidFields), expected: /format/i },
    { name: 'array result', payload: completedAnalysis([]), expected: /format/i },
    { name: 'null task', payload: completedAnalysis({ ...analysisFixture(transcript), tasks: [null] }), expected: /format/i },
    { name: 'fabricated evidence', payload: completedAnalysis(fabricated), expected: /evidence.*transcript/i },
  ];
  for (const { name, payload, expected } of cases) {
    await t.test(name, async () => {
      let calls = 0;
      await assert.rejects(analyzeWithAI(transcript, {
        apiKey: 'synthetic-test-key',
        fetchImpl: async () => {
          calls += 1;
          return { ok: true, json: async () => payload };
        },
      }), (error) => {
        assert.equal(error.status, 502);
        assert.match(error.message, expected);
        for (const secret of [privateText, providerText, malformedText, 'synthetic-test-key']) {
          assert.ok(!error.message.includes(secret));
        }
        return true;
      });
      assert.equal(calls, 1);
    });
  }
});
