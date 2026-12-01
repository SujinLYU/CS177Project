import test from 'node:test';
import assert from 'node:assert/strict';
import { createAnalysisQueue } from '../desktop/live-analysis.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('analysis requests run serially and busy/has track both running and pending meetings', async () => {
  const gates = [deferred(), deferred(), deferred()];
  const starts = [];
  const results = [];
  let active = 0;
  let maxActive = 0;
  let idleCount = 0;
  const queue = createAnalysisQueue({
    analyze: async (job) => {
      const index = starts.length;
      starts.push(job.transcript);
      active += 1; maxActive = Math.max(maxActive, active);
      try { return await gates[index].promise; }
      finally { active -= 1; }
    },
    onResult: (id, result) => results.push([id, result]),
    onIdle: () => { idleCount += 1; },
  });
  assert.equal(queue.busy, false);
  assert.equal(queue.has('one'), false);
  queue.enqueue('one', { transcript: 'First meeting' });
  queue.enqueue('two', { transcript: 'Second meeting' });
  queue.enqueue('three', { transcript: 'Third meeting' });
  assert.deepEqual(starts, ['First meeting']);
  assert.equal(queue.busy, true);
  for (const id of ['one', 'two', 'three']) assert.equal(queue.has(id), true);
  assert.equal(queue.has('missing'), false);
  gates[0].resolve('First result'); await settle();
  assert.deepEqual(starts, ['First meeting', 'Second meeting']);
  assert.equal(queue.has('one'), false);
  assert.equal(queue.has('two'), true);
  assert.equal(queue.has('three'), true);
  gates[1].resolve('Second result'); await settle();
  assert.deepEqual(starts, ['First meeting', 'Second meeting', 'Third meeting']);
  assert.equal(queue.has('two'), false);
  gates[2].resolve('Third result'); await settle();
  assert.equal(maxActive, 1);
  assert.equal(queue.busy, false);
  assert.equal(queue.has('three'), false);
  assert.equal(idleCount, 1);
  assert.deepEqual(results, [['one', 'First result'], ['two', 'Second result'], ['three', 'Third result']]);
});

test('newer snapshots replace pending work per meeting without changing the in-flight request', async () => {
  const first = deferred();
  const jobs = [];
  const results = [];
  const queue = createAnalysisQueue({
    analyze: async (job) => {
      jobs.push(job.transcript);
      return jobs.length === 1 ? first.promise : job.transcript;
    },
    onResult: (id, result, job) => results.push({ id, result, transcript: job.transcript }),
  });
  queue.enqueue('one', { transcript: 'one v1' });
  queue.enqueue('one', { transcript: 'one v2' });
  queue.enqueue('two', { transcript: 'two v1' });
  queue.enqueue('one', { transcript: 'one v3' });
  queue.enqueue('two', { transcript: 'two v2' });
  assert.deepEqual(jobs, ['one v1']);
  first.resolve('Original one result'); await settle();
  assert.deepEqual(jobs, ['one v1', 'one v3', 'two v2']);
  assert.deepEqual(results, [
    { id: 'one', result: 'Original one result', transcript: 'one v1' },
    { id: 'one', result: 'one v3', transcript: 'one v3' },
    { id: 'two', result: 'two v2', transcript: 'two v2' },
  ]);
  assert.equal(queue.busy, false);
});

test('results keep the submitted meeting identity even if the selected meeting changes', async () => {
  const one = deferred();
  const two = deferred();
  const meetings = new Map([['one', {}], ['two', {}]]);
  let selectedId = 'one';
  const queue = createAnalysisQueue({
    analyze: (job) => job.transcript === 'First transcript' ? one.promise : two.promise,
    onResult: (id, result, job) => { meetings.set(id, { result, source: job.transcript, selectedWhenReturned: selectedId }); },
  });
  queue.enqueue(selectedId, { transcript: 'First transcript' });
  selectedId = 'two';
  queue.enqueue(selectedId, { transcript: 'Second transcript' });
  one.resolve('First actions'); await settle();
  assert.deepEqual(meetings.get('one'), { result: 'First actions', source: 'First transcript', selectedWhenReturned: 'two' });
  assert.deepEqual(meetings.get('two'), {});
  selectedId = 'one';
  two.resolve('Second actions'); await settle();
  assert.deepEqual(meetings.get('two'), { result: 'Second actions', source: 'Second transcript', selectedWhenReturned: 'one' });
  assert.equal(meetings.get('one').result, 'First actions');
});

test('an analysis failure is attributed to its meeting and does not prevent pending work', async () => {
  const first = deferred();
  const errors = [];
  const results = [];
  const requests = [];
  const queue = createAnalysisQueue({
    analyze: (job) => { requests.push(job.transcript); return requests.length === 1 ? first.promise : Promise.resolve('Recovered'); },
    onError: (id, error) => errors.push([id, error.message]),
    onResult: (id, result) => results.push([id, result]),
  });
  queue.enqueue('one', { transcript: 'Failure source' });
  queue.enqueue('two', { transcript: 'Still process this' });
  first.reject(new Error('Provider unavailable')); await settle();
  assert.deepEqual(errors, [['one', 'Provider unavailable']]);
  assert.deepEqual(requests, ['Failure source', 'Still process this']);
  assert.deepEqual(results, [['two', 'Recovered']]);
  assert.equal(queue.busy, false);
  assert.equal(queue.has('one'), false);
  assert.equal(queue.has('two'), false);
  queue.enqueue('one', { transcript: 'Retry after idle' }); await settle();
  assert.deepEqual(results.at(-1), ['one', 'Recovered']);
  assert.equal(queue.busy, false);
});

test('work added by a result callback is processed before returning to idle', async () => {
  const results = [];
  const idleStates = [];
  let queue;
  queue = createAnalysisQueue({
    analyze: async (job) => job.transcript,
    onResult: (id, result) => {
      results.push([id, result]);
      if (result === 'First snapshot') queue.enqueue(id, { transcript: 'Newer snapshot' });
    },
    onIdle: () => idleStates.push({ busy: queue.busy, has: queue.has('one') }),
  });
  queue.enqueue('one', { transcript: 'First snapshot' }); await settle();
  assert.deepEqual(results, [['one', 'First snapshot'], ['one', 'Newer snapshot']]);
  assert.deepEqual(idleStates, [{ busy: false, has: false }]);
});
