import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTranscript, validateTranscript } from '../extension/lib/analyzer.mjs';
import { SAMPLE_TRANSCRIPT, SAMPLE_TITLE } from '../extension/lib/sample.mjs';

test('sample separates administrative work from strategic judgment and cites exact source', () => {
  const result = analyzeTranscript(SAMPLE_TRANSCRIPT);
  assert.equal(result.title, SAMPLE_TITLE);
  assert.equal(result.mode, 'demo');
  assert.deepEqual(result.tasks.map((task) => task.type), ['email', 'schedule', 'update', 'document']);
  assert.equal(result.actionItems.length, 1);
  assert.match(result.actionItems[0].title, /evaluate/);
  for (const task of result.tasks) {
    assert.ok(SAMPLE_TRANSCRIPT.includes(task.evidence));
    assert.equal(task.owner, 'Maya');
    assert.equal(task.status, 'suggested');
    assert.ok(task.draft.includes('['), 'Unknown destinations remain placeholders.');
  }
});

test('new input changes results and uncertain ownership remains unassigned', () => {
  const result = analyzeTranscript('Please send a follow-up email to the research team. We agreed to focus on retention.');
  assert.equal(result.tasks.length, 1);
  assert.equal(result.tasks[0].owner, 'Unassigned');
  assert.match(result.tasks[0].evidence, /research team/);
  assert.match(result.decisions[0], /retention/);
  assert.match(result.tasks[0].draft, /We agreed to focus on retention/);
  assert.match(result.tasks[0].draft, /research team \[confirm email addresses\]/);
});

test('demo meeting draft carries supported details without inventing an exact invitation', () => {
  const result = analyzeTranscript(SAMPLE_TRANSCRIPT);
  const draft = result.tasks.find((task) => task.type === 'schedule').draft;
  assert.match(draft, /Title: design check-in/);
  assert.match(draft, /Attendees: Alex \[confirm email addresses and other attendees\]/);
  assert.match(draft, /When: next week — \[confirm exact date, time, and timezone\]/);
  assert.match(draft, /Duration: 15 minutes/);
  assert.match(draft, /Description\n/);
  assert.match(draft, /We will keep the existing release date/);
  assert.doesNotMatch(draft, /https?:\/\/|@|\d{4}-\d{2}-\d{2}/);
});

test('meeting draft leaves unspecified participants, timing and duration explicit', () => {
  const draft = analyzeTranscript('Please schedule a review meeting. We agreed to focus on retention.').tasks[0].draft;
  assert.match(draft, /Attendees: \[confirm names and email addresses\]/);
  assert.match(draft, /When: \[confirm exact date, time, and timezone\]/);
  assert.match(draft, /Duration: \[confirm duration\]/);
  assert.doesNotMatch(draft, /Alex|Maya|15 minutes|next week/);
});

test('negated, canceled and completed instructions do not become suggestions', () => {
  for (const line of [
    'Maya: Do not send a follow-up email to anyone.',
    "Maya: I won't schedule a meeting this week.",
    'Alex: We should cancel the plan to send an email.',
    'Maya: I already sent the follow-up email yesterday.',
    'Maya: Please skip the progress update and do not share it.',
  ]) assert.deepEqual(analyzeTranscript(line).tasks, [], line);
});

test('timestamped contracted commitments produce tasks without overriding negation or inventing a group owner', () => {
  for (const contraction of ["I'll", 'I’ll', "we'll", 'we’ll']) {
    const transcript = `[00:20] Maya: ${contraction} send a follow-up email to the design team.`;
    const result = analyzeTranscript(transcript);
    assert.equal(result.tasks.length, 1, contraction);
    assert.equal(result.tasks[0].type, 'email');
    assert.equal(result.tasks[0].evidence, transcript);
    assert.equal(result.tasks[0].owner, contraction.startsWith('I') ? 'Maya' : 'Unassigned');
  }
  for (const transcript of [
    "[00:40] Maya: I won't send a follow-up email to the design team.",
    '[00:40] Maya: We won’t schedule a design review meeting.',
    "[00:40] Maya: We'll not send a follow-up email to the design team.",
  ]) assert.deepEqual(analyzeTranscript(transcript).tasks, [], transcript);
});

test('ordinary conversation is not an administrative task', () => {
  const result = analyzeTranscript('Alex: Email is a useful communication tool. Maya: The meeting was helpful.');
  assert.equal(result.tasks.length, 0);
});

test('explicit assignment is retained and repeated requests are deduplicated', () => {
  const result = analyzeTranscript('Alex: Maya, please send a follow-up email to the design team.\nAlex: Maya, please send a follow-up email to the design team.');
  assert.equal(result.tasks.length, 1);
  assert.equal(result.tasks[0].owner, 'Maya');
});

test('empty, non-string, and oversized transcripts fail clearly', () => {
  for (const input of ['', 'too short', null, {}, 'x'.repeat(20001)]) assert.throws(() => validateTranscript(input));
});
