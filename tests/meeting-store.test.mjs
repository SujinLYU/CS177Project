import test from 'node:test';
import assert from 'node:assert/strict';
import { createMeeting, loadMeetings, saveMeetings, mergeAnalysis, taskIdentity, MEETING_STORE_KEY, LEGACY_MEETING_STORE_KEY } from '../desktop/meeting-store.mjs';

const NOW = '2026-11-30T19:00:00.000Z';
function storage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { values, getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
}
function task(overrides = {}) {
  return { id: 'task-1', type: 'email', title: 'Send follow-up email', description: 'Share the recap', owner: 'Maya', evidence: 'Maya: I will send a follow-up email to Alex tomorrow.', draft: 'Hi Alex, here is our recap.', estimateMinutes: 5, status: 'suggested', ...overrides };
}
function analysis(tasks) {
  return { title: 'Planning meeting', summary: ['Discussed next steps.'], decisions: [], actionItems: [], tasks, mode: 'ai' };
}
function completed(overrides = {}) {
  return task({ status: 'completed', approvedDraft: 'Reviewed message', approvedAt: NOW, completedAt: NOW, draft: 'Reviewed message', result: { kind: 'simulated-action', action: 'send-email', text: 'Reviewed message' }, ...overrides });
}

test('history restores separate meetings and statuses without serializing raw audio', () => {
  const store = storage();
  const first = createMeeting({ id: 'one', now: NOW, transcript: 'First meeting transcript', analysis: analysis([completed()]), duration: 90, segmentCount: 5 });
  const second = createMeeting({ id: 'two', now: NOW, transcript: 'Second meeting transcript', analysis: analysis([task()]) });
  first.audio = new Uint8Array([1, 2, 3]);
  first.analysis.tasks[0].secret = 'not part of history';
  saveMeetings(store, { meetings: [first, second], selectedId: 'two' });
  const restored = loadMeetings(store);
  assert.equal(restored.meetings.length, 2);
  assert.equal(restored.selectedId, 'two');
  assert.equal(restored.meetings[0].analysis.tasks[0].status, 'completed');
  assert.equal(restored.meetings[1].analysis.tasks[0].status, 'suggested');
  assert.equal(restored.meetings[0].duration, 90);
  assert.equal(restored.meetings[0].segmentCount, 5);
  assert.equal('audio' in restored.meetings[0], false);
  assert.equal('secret' in restored.meetings[0].analysis.tasks[0], false);
  restored.meetings[0].analysis.tasks[0].draft = 'Edited first meeting';
  assert.equal(restored.meetings[1].analysis.tasks[0].draft, 'Hi Alex, here is our recap.');
});

test('legacy migration leaves original data intact and persists under the new key only on save', () => {
  const raw = JSON.stringify({ version: 1, transcript: 'The existing meeting transcript', analysis: analysis([completed({ result: { kind: 'local-draft', text: 'Reviewed message' } })]), duration: 42, segmentCount: 3 });
  const store = storage({ [LEGACY_MEETING_STORE_KEY]: raw });
  const migrated = loadMeetings(store);
  assert.equal(migrated.meetings.length, 1);
  assert.equal(migrated.meetings[0].transcript, 'The existing meeting transcript');
  assert.equal(migrated.meetings[0].analysis.tasks[0].result.kind, 'local-draft');
  assert.equal(store.getItem(LEGACY_MEETING_STORE_KEY), raw);
  assert.equal(store.getItem(MEETING_STORE_KEY), null);
  saveMeetings(store, migrated);
  assert.equal(store.getItem(LEGACY_MEETING_STORE_KEY), raw);
  assert.equal(loadMeetings(store).meetings.length, 1);
  assert.equal(loadMeetings(store).selectedId, migrated.selectedId);
});

test('malformed storage cannot break restoration or destroy recoverable legacy data', () => {
  const store = storage({ [MEETING_STORE_KEY]: '{broken', [LEGACY_MEETING_STORE_KEY]: JSON.stringify({ version: 1, transcript: 'Recovered transcript' }) });
  assert.equal(loadMeetings(store).meetings[0].transcript, 'Recovered transcript');
  assert.equal(store.getItem(MEETING_STORE_KEY), '{broken');
  assert.deepEqual(loadMeetings(storage({ [MEETING_STORE_KEY]: JSON.stringify({ version: 2, meetings: [null, { id: 'bad' }], selectedId: 'bad' }) })), { meetings: [], selectedId: null });
  assert.deepEqual(loadMeetings({ getItem: () => { throw new Error('Unavailable'); } }), { meetings: [], selectedId: null });
});

test('v2 history takes precedence over legacy and an explicit empty history stays empty', () => {
  const store = storage({ [LEGACY_MEETING_STORE_KEY]: JSON.stringify({ version: 1, transcript: 'Old transcript' }) });
  saveMeetings(store, { meetings: [], selectedId: null });
  assert.deepEqual(loadMeetings(store), { meetings: [], selectedId: null });
});

test('quota failure propagates and leaves previously saved meetings untouched', () => {
  const store = storage();
  const state = { meetings: [createMeeting({ id: 'one', now: NOW, transcript: 'Original' })], selectedId: 'one' };
  saveMeetings(store, state);
  const original = store.getItem(MEETING_STORE_KEY);
  const quota = new DOMException('Full', 'QuotaExceededError');
  store.setItem = () => { throw quota; };
  state.meetings.push(createMeeting({ id: 'two', now: NOW, transcript: 'Not yet saved' }));
  assert.throws(() => saveMeetings(store, state), (error) => error === quota);
  assert.equal(store.getItem(MEETING_STORE_KEY), original);
});

test('reanalysis preserves completed and dismissed tasks, exact approved content and stable IDs', () => {
  const prior = analysis([completed({ id: 'done' }), task({ id: 'dismissed', type: 'schedule', evidence: 'Maya: Schedule a design review with Alex.', status: 'dismissed' })]);
  const incoming = analysis([task({ id: 'unrelated-provider-id', evidence: '  MAYA: I will send a follow-up EMAIL to Alex tomorrow.  ', draft: 'Model rewrite' })]);
  const merged = mergeAnalysis(prior, incoming);
  assert.equal(merged.tasks.length, 2);
  assert.equal(merged.tasks[0].id, 'done');
  assert.equal(merged.tasks[0].status, 'completed');
  assert.equal(merged.tasks[0].result.text, 'Reviewed message');
  assert.equal(merged.tasks[0].draft, 'Reviewed message');
  assert.equal(merged.tasks[1].id, 'dismissed');
  assert.equal(merged.tasks[1].status, 'dismissed');
  assert.equal(taskIdentity(task()), taskIdentity(incoming.tasks[0]));
  assert.equal(prior.tasks[0].draft, 'Reviewed message');
  const omitted = mergeAnalysis(prior, analysis([]));
  assert.deepEqual(omitted.tasks.map((item) => item.id), ['done', 'dismissed']);
  assert.deepEqual(omitted.tasks.map((item) => item.status), ['completed', 'dismissed']);
});

test('live edits survive reanalysis while untouched generated drafts can improve', () => {
  const initial = mergeAnalysis(null, analysis([task(), task({ id: 'task-2', type: 'document', evidence: 'Maya: Update the project notes with these decisions.', draft: 'Original notes' })]));
  const editedId = initial.tasks[0].id;
  initial.tasks[0].draft = 'My edited email';
  const merged = mergeAnalysis(initial, analysis([task({ draft: 'Updated generated email' }), task({ type: 'document', evidence: 'Maya: Update the project notes with these decisions.', draft: 'Improved notes' })]));
  assert.equal(merged.tasks[0].id, editedId);
  assert.equal(merged.tasks[0].draft, 'My edited email');
  assert.equal(merged.tasks[0].generatedDraft, 'Updated generated email');
  assert.equal(merged.tasks[1].draft, 'Improved notes');
  assert.equal(merged.tasks[1].generatedDraft, 'Improved notes');
  const dropped = mergeAnalysis(merged, analysis([]));
  assert.deepEqual(dropped.tasks.map((item) => item.id), [editedId]);
});

test('expanded evidence can match but similar tasks for different recipients do not inherit completion', () => {
  const prior = analysis([completed({ id: 'done' })]);
  const expanded = mergeAnalysis(prior, analysis([task({ title: 'Send follow-up email!', evidence: 'Maya: I will send a follow-up email to Alex tomorrow. Include the release notes.' })]));
  assert.equal(expanded.tasks.length, 1);
  assert.equal(expanded.tasks[0].id, 'done');
  const different = mergeAnalysis(prior, analysis([task({ id: 'done', evidence: 'Maya: I will send a follow-up email to Bob tomorrow.' })]));
  assert.equal(different.tasks.length, 2);
  assert.equal(different.tasks[0].status, 'suggested');
  assert.notEqual(different.tasks[0].id, 'done');
  assert.equal(different.tasks[1].status, 'completed');
});

test('duplicate suggestions and ambiguous overlaps cannot apply one old completion to two tasks', () => {
  const duplicate = mergeAnalysis(null, analysis([task(), task({ id: 'task-2' })]));
  assert.equal(duplicate.tasks.length, 1);
  const prior = analysis([completed({ id: 'done' })]);
  const ambiguous = mergeAnalysis(prior, analysis([
    task({ evidence: `${task().evidence} Include the notes.` }),
    task({ evidence: `${task().evidence} Include the slides.` }),
  ]));
  assert.equal(ambiguous.tasks.length, 3);
  assert.deepEqual(ambiguous.tasks.map((item) => item.status), ['suggested', 'suggested', 'completed']);
  assert.equal(new Set(ambiguous.tasks.map((item) => item.id)).size, 3);
});

test('pending approval remains tied to the exact approved draft during reanalysis', () => {
  const previous = analysis([task({ id: 'approved', status: 'approved', approvedDraft: 'Approved email', draft: 'Approved email', approvedAt: NOW })]);
  const merged = mergeAnalysis(previous, analysis([task({ draft: 'Different model output' })]));
  assert.equal(merged.tasks[0].status, 'approved');
  assert.equal(merged.tasks[0].id, 'approved');
  assert.equal(merged.tasks[0].approvedDraft, 'Approved email');
  assert.equal(merged.tasks[0].draft, 'Approved email');
});
