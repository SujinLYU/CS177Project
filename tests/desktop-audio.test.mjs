import test from 'node:test';
import assert from 'node:assert/strict';
import { PcmChunker } from '../desktop/audio-worklet.js';
import { encodeWav, concatenateWavChunks, MeetingCapture, CAPTURE_SIGNAL_THRESHOLD } from '../desktop/audio-capture.mjs';

test('audio render blocks survive boundaries and the final flush without missing or repeating samples', () => {
  const input = Float32Array.from({ length: 16000 * 2 + 137 }, (_, index) => Math.sin(index / 70) * 0.4);
  const chunks = [];
  const chunker = new PcmChunker({ sampleRate: 16000, chunkSeconds: 1, onChunk: (chunk) => chunks.push(chunk) });
  for (let offset = 0; offset < input.length; offset += 128) chunker.push(input.subarray(offset, offset + 128));
  chunker.flush(); chunker.flush();
  assert.deepEqual(chunks.map((chunk) => chunk.samples.length), [16000, 16000, 137]);
  assert.deepEqual(chunks.map((chunk) => chunk.sequence), [0, 1, 2]);
  assert.deepEqual(chunks.map((chunk) => chunk.startSeconds), [0, 1, 2]);
  const restored = new Float32Array(input.length);
  let written = 0;
  for (const chunk of chunks) { restored.set(chunk.samples, written); written += chunk.samples.length; }
  assert.deepEqual(restored, input);
});

test('WAV export retains silent and final segments in exact PCM order with one valid header', () => {
  const samples = [new Float32Array(16000), new Float32Array([1, -1, 0.25, -0.25]), new Float32Array([0.1, 0.2])];
  const chunks = samples.map((segment) => encodeWav(segment));
  const combined = concatenateWavChunks(chunks);
  const view = new DataView(combined);
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint32(40, true), samples.reduce((sum, segment) => sum + segment.length * 2, 0));
  assert.equal(view.getUint32(4, true), combined.byteLength - 8);
  const expected = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk, 44)));
  assert.deepEqual(Buffer.from(combined, 44), expected);
});

test('near-digital silence is tagged but retained in the chunk stream', () => {
  const chunks = [];
  const chunker = new PcmChunker({ onChunk: (chunk) => chunks.push(chunk) });
  chunker.push(new Float32Array(100)); chunker.flush();
  chunker.push(new Float32Array([0.1, 0.2, 0.3])); chunker.flush();
  assert.deepEqual(chunks.map((chunk) => chunk.silent), [true, false]);
  assert.equal(chunks[0].samples.length, 100);
});

test('WAV encoder clips out-of-range values and rejects incompatible concatenation', () => {
  const view = new DataView(encodeWav(new Float32Array([2, -2, NaN])));
  assert.equal(view.getInt16(44, true), 32767);
  assert.equal(view.getInt16(46, true), -32768);
  assert.equal(view.getInt16(48, true), 0);
  assert.throws(() => concatenateWavChunks([encodeWav(new Float32Array([1])), encodeWav(new Float32Array([1]), 48000)]), /do not match/);
  assert.throws(() => concatenateWavChunks([new ArrayBuffer(45)]), /Invalid recording/);
  assert.throws(() => encodeWav(new Float32Array()), /empty/);
});

test('constructing a recorder requests no devices or permissions', () => {
  const recorder = new MeetingCapture();
  assert.equal(recorder.running, false);
  assert.deepEqual(recorder.streams, []);
  assert.equal(recorder.context, null);
});

function mediaFixture(t, { noSystemAudio = false, denySystem = false, deferSystem = false, captureDiagnostic = '', diagnosticError } = {}) {
  const saved = new Map(['navigator', 'pipDesktop', 'AudioContext', 'AudioWorkletNode', 'MediaStream'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  t.after(() => { for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });
  const events = [];
  class Track extends EventTarget {
    constructor(kind) { super(); this.kind = kind; this.readyState = 'live'; this.enabled = true; }
    stop() { events.push(`stop:${this.kind}`); this.readyState = 'ended'; }
  }
  class Stream {
    constructor(tracks) { this.tracks = tracks; }
    getTracks() { return this.tracks; }
    getAudioTracks() { return this.tracks.filter((track) => track.kind === 'audio'); }
    getVideoTracks() { return this.tracks.filter((track) => track.kind === 'video'); }
  }
  const micTrack = new Track('audio');
  const systemTrack = new Track('audio');
  const videoTrack = new Track('video');
  const microphone = new Stream([micTrack]);
  const system = new Stream(noSystemAudio ? [videoTrack] : [systemTrack, videoTrack]);
  let resolveSystem;
  let notifyDisplayRequest;
  const pendingSystem = new Promise((resolve) => { resolveSystem = resolve; });
  const displayRequested = new Promise((resolve) => { notifyDisplayRequest = resolve; });
  class Context {
    constructor() { events.push('context:create'); this.sampleRate = 16000; this.state = 'suspended'; this.destination = {}; this.audioWorklet = { addModule: async () => {} }; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    async resume() { this.state = 'running'; }
    async close() { events.push('context:close'); this.state = 'closed'; }
  }
  class Worklet {
    constructor() {
      this.port = { onmessage: null, postMessage: () => {
        events.push('flush');
        queueMicrotask(() => {
          this.port.onmessage?.({ data: { type: 'chunk', samples: new Float32Array([0.1, 0.2]), sequence: 0, startSeconds: 0, durationSeconds: 2 / 16000, silent: false } });
          this.port.onmessage?.({ data: { type: 'flushed' } });
        });
      } };
    }
    connect() {} disconnect() {}
  }
  const globals = {
    navigator: { mediaDevices: {
      getUserMedia: async () => { events.push('microphone:requested'); return microphone; },
      getDisplayMedia: async () => {
        events.push('system:requested'); notifyDisplayRequest();
        if (denySystem) throw new DOMException('denied', 'NotAllowedError');
        return deferSystem ? pendingSystem : system;
      },
    } },
    pipDesktop: {
      requestMicrophone: async () => { events.push('microphone:permission'); return true; },
      beginSystemCapture: async () => { events.push('system:armed'); },
      getSystemCaptureError: async () => {
        events.push('system:diagnostic');
        if (diagnosticError) throw diagnosticError;
        return captureDiagnostic;
      },
    },
    AudioContext: Context, AudioWorkletNode: Worklet, MediaStream: Stream,
  };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  return { events, micTrack, systemTrack, videoTrack, displayRequested, releaseSystem: () => resolveSystem(system) };
}

test('aborting a pending display prompt releases the microphone immediately and cleans late tracks', async (t) => {
  const fixture = mediaFixture(t, { deferSystem: true });
  t.after(fixture.releaseSystem);
  const controller = new AbortController();
  const recorder = new MeetingCapture();
  const rejected = assert.rejects(recorder.start({ systemAudio: true, signal: controller.signal }), { name: 'AbortError' });
  await fixture.displayRequested;
  assert.equal(fixture.micTrack.readyState, 'live');
  controller.abort();
  assert.equal(fixture.micTrack.readyState, 'ended', 'do not wait for the native dialog to release the microphone');
  assert.equal(fixture.systemTrack.readyState, 'live', 'the display stream has not been returned yet');
  assert.equal(recorder.context, null);
  fixture.releaseSystem();
  await rejected;
  assert.equal(fixture.systemTrack.readyState, 'ended');
  assert.equal(fixture.videoTrack.readyState, 'ended');
  assert.deepEqual(recorder.streams, []);
  assert.equal(fixture.events.includes('context:create'), false);
  assert.equal(recorder.context, null);
  assert.equal(recorder.running, false);
  assert.equal(recorder.starting, false);
});

test('an already aborted capture requests no permission or media devices', async (t) => {
  const fixture = mediaFixture(t);
  const controller = new AbortController();
  controller.abort();
  const recorder = new MeetingCapture();
  await assert.rejects(recorder.start({ systemAudio: true, signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(fixture.events, []);
  assert.deepEqual(recorder.streams, []);
  assert.equal(recorder.context, null);
  assert.equal(recorder.running, false);
  assert.equal(recorder.starting, false);
});

test('denied system audio stops the already opened microphone instead of silently recording one side', async (t) => {
  const fixture = mediaFixture(t, { denySystem: true });
  const recorder = new MeetingCapture();
  await assert.rejects(recorder.start({ systemAudio: true }), /System audio access was denied/);
  assert.equal(fixture.micTrack.readyState, 'ended');
  assert.equal(recorder.running, false);
});

test('failed system capture surfaces the main-process diagnosis and releases the microphone', async (t) => {
  const captureDiagnostic = 'Display source lookup failed (screen permission: denied): screen service unavailable';
  const fixture = mediaFixture(t, { denySystem: true, captureDiagnostic });
  const recorder = new MeetingCapture();
  await assert.rejects(recorder.start({ systemAudio: true }), (error) => {
    assert.match(error.message, /System audio could not start/);
    assert.ok(error.message.includes(captureDiagnostic));
    return true;
  });
  assert.ok(fixture.events.includes('system:diagnostic'));
  assert.equal(fixture.micTrack.readyState, 'ended');
  assert.deepEqual(recorder.streams, []);
  assert.equal(recorder.context, null);
  assert.equal(recorder.running, false);
});

test('unavailable capture diagnostics preserve the original permission error and release the microphone', async (t) => {
  const fixture = mediaFixture(t, { denySystem: true, diagnosticError: new Error('diagnostics IPC unavailable') });
  const recorder = new MeetingCapture();
  await assert.rejects(recorder.start({ systemAudio: true }), (error) => {
    assert.match(error.message, /System audio access was denied/);
    assert.doesNotMatch(error.message, /diagnostics IPC unavailable/);
    return true;
  });
  assert.ok(fixture.events.includes('system:diagnostic'));
  assert.equal(fixture.micTrack.readyState, 'ended');
  assert.deepEqual(recorder.streams, []);
  assert.equal(recorder.context, null);
  assert.equal(recorder.running, false);
});

test('a display stream without audio is rejected and every granted track is stopped', async (t) => {
  const fixture = mediaFixture(t, { noSystemAudio: true });
  const recorder = new MeetingCapture();
  await assert.rejects(recorder.start({ systemAudio: true }), /No system-audio track/);
  assert.equal(fixture.micTrack.readyState, 'ended');
  assert.equal(fixture.videoTrack.readyState, 'ended');
});

async function startWithQuietClock(t, callbacks = {}) {
  mediaFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const notices = [];
  const recorder = new MeetingCapture({ ...callbacks, onWarning: (message, detail) => notices.push({ message, code: detail?.code }) });
  const starting = recorder.start({ systemAudio: true });
  await new Promise(setImmediate);
  t.mock.timers.tick(200);
  await starting;
  t.after(() => recorder.stop());
  return { recorder, notices };
}

test('quiet computer audio distinguishes detected microphone sound without diagnosing a permission failure', async (t) => {
  const { recorder, notices } = await startWithQuietClock(t);
  recorder.handleMessage({ type: 'levels', microphone: 0.05, system: 0 });
  t.mock.timers.tick(12000);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].code, 'system-audio-quiet');
  assert.match(notices[0].message, /^No computer sound detected yet\./);
  assert.match(notices[0].message, /Microphone sound was detected/);
  assert.match(notices[0].message, /audio played by apps/);
  assert.doesNotMatch(notices[0].message, /permission|denied|restart|failed/i);
  assert.equal(recorder.running, true, 'quiet inputs do not stop a valid recording');

  recorder.handleMessage({ type: 'levels', microphone: 0.05, system: CAPTURE_SIGNAL_THRESHOLD });
  assert.deepEqual(notices[1], { message: '', code: 'system-audio-quiet' });
  recorder.handleMessage({ type: 'levels', microphone: 0.05, system: CAPTURE_SIGNAL_THRESHOLD * 2 });
  assert.equal(notices.length, 2, 'the quiet notice clears once even for low-level computer sound');
});

test('quiet input notice updates when microphone sound arrives and clears when capture stops', async (t) => {
  const { recorder, notices } = await startWithQuietClock(t);
  t.mock.timers.tick(12000);
  assert.match(notices[0].message, /Both inputs are quiet/);
  recorder.handleMessage({ type: 'levels', microphone: CAPTURE_SIGNAL_THRESHOLD, system: 0 });
  assert.match(notices[1].message, /Microphone sound was detected/);
  await recorder.stop();
  assert.deepEqual(notices.at(-1), { message: '', code: 'system-audio-quiet' });
  const count = notices.length;
  t.mock.timers.tick(12000);
  assert.equal(notices.length, count, 'stopped captures must not leave or emit a quiet notice');
});

test('low-level computer signal before the quiet deadline suppresses the notice', async (t) => {
  const { recorder, notices } = await startWithQuietClock(t);
  recorder.handleMessage({ type: 'levels', microphone: 0, system: CAPTURE_SIGNAL_THRESHOLD });
  recorder.handleMessage({ type: 'levels', microphone: 0, system: 0 });
  t.mock.timers.tick(12000);
  assert.deepEqual(notices, [], 'a later pause does not erase evidence that computer sound was captured');
});

test('computer signal does not clear a failed chunk-delivery warning that superseded the quiet notice', async (t) => {
  const { recorder, notices } = await startWithQuietClock(t, { onChunk: async () => { throw new Error('queue unavailable'); } });
  t.mock.timers.tick(12000);
  recorder.handleMessage({ type: 'chunk', samples: new Float32Array([0.1]), sequence: 0, startSeconds: 0, durationSeconds: 1 / 16000, silent: false });
  await new Promise(setImmediate);
  assert.equal(notices.at(-1).code, 'chunk-delivery-failed');
  recorder.handleMessage({ type: 'levels', microphone: 0, system: CAPTURE_SIGNAL_THRESHOLD });
  assert.equal(notices.at(-1).code, 'chunk-delivery-failed');
});

test('stop flushes the last samples before cleanup and does not play or encode the video track', async (t) => {
  const fixture = mediaFixture(t);
  const chunks = [];
  const recorder = new MeetingCapture({ onChunk: async (chunk) => { fixture.events.push('chunk'); chunks.push(chunk); } });
  await recorder.start({ systemAudio: true });
  assert.equal(fixture.videoTrack.enabled, false);
  assert.equal(fixture.videoTrack.readyState, 'live', 'video remains acquired but disabled until capture cleanup');
  assert.equal(recorder.sink.gain.value, 0, 'no feedback to the speakers');
  await recorder.stop();
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].audio.byteLength, 48);
  assert.ok(fixture.events.indexOf('flush') < fixture.events.indexOf('stop:audio'));
  assert.ok(fixture.events.indexOf('chunk') < fixture.events.indexOf('context:close'));
  assert.equal(fixture.micTrack.readyState, 'ended');
  assert.equal(fixture.systemTrack.readyState, 'ended');
  assert.equal(fixture.videoTrack.readyState, 'ended');
  assert.equal(recorder.running, false);
});

test('processor failures notify the UI once instead of silently continuing', async (t) => {
  mediaFixture(t);
  const ended = [];
  const recorder = new MeetingCapture({ onEnded: (reason) => ended.push(reason) });
  await recorder.start({ systemAudio: true });
  recorder.node.onprocessorerror();
  recorder.node.onprocessorerror();
  assert.equal(ended.length, 1);
  assert.match(ended[0], /Audio processing stopped/);
  await recorder.stop();
});

test('interrupted audio contexts notify the UI instead of silently continuing', async (t) => {
  mediaFixture(t);
  const ended = [];
  const interrupted = new MeetingCapture({ onEnded: (reason) => ended.push(reason) });
  await interrupted.start({ systemAudio: true });
  interrupted.context.state = 'suspended';
  interrupted.context.onstatechange();
  assert.equal(ended.length, 1);
  assert.match(ended[0], /audio device was interrupted/);
  await interrupted.stop();
});
