import { MeetingCapture, concatenateWavChunks, CAPTURE_SIGNAL_THRESHOLD } from './audio-capture.mjs';
import { approveTask, simulateApprovedTask, getTaskAction, dismissTask } from '../extension/lib/workflow.mjs';
import { MAX_TRANSCRIPT_LENGTH } from '../extension/lib/analyzer.mjs';
import { createMeeting, loadMeetings, saveMeetings, mergeAnalysis } from './meeting-store.mjs';
import { createAnalysisQueue } from './live-analysis.mjs';
import { draftToGoogleEmail, draftToGoogleCalendar, toRfc3339Local, validateGoogleEmail, validateGoogleCalendarEvent } from './google-actions.mjs';

const $ = (selector) => document.querySelector(selector);
const escapeHTML = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const bridge = window.pipDesktop;
const MAX_SECONDS = 3600;
const formatTime = (seconds) => `${Math.floor(seconds / 60).toString().padStart(2, '0')}:${Math.floor(seconds % 60).toString().padStart(2, '0')}`;
const cleanError = (error) => String(error?.message || 'Something went wrong. Please try again.').replace(/^Error invoking remote method '[^']+': Error: /, '');
let config = { aiConfigured: false };
let runtimeReady = false;
let phase = 'idle';
let recordingId = null;
let capture = null;
let timer;
let toastTimer;
let currentReview = null;
let activeTab = 'transcript';
let audioTest = null;
let audioTestResult = null;
let importingTranscript = false;
let backendConnecting = false;
let backendFormInitialized = false;
let configRequestVersion = 0;
let googleStatus = { configured: false, connected: false, connecting: false, email: '', capabilities: { sendEmail: false, addCalendarEvent: false } };
let googleConnectionBusy = false;
let googleConnectionVersion = 0;
let googleStatusRequestVersion = 0;
let googleConnectionAction = '';
let accountRefreshing = false;
let googleConnectionError = '';
let googleExecuting = false;
const googleRequests = new Set();
let warningText = '';
let storageError = '';
const sessions = new Map();
const meetingErrors = new Map();
const meetingWarnings = new Map();
const analysisErrors = new Map();
const lastAnalyzed = new Map();
let { meetings, selectedId } = loadMeetings(localStorage);
if (!meetings.length) { const meeting = createMeeting(); meetings.push(meeting); selectedId = meeting.id; }
const selectedMeeting = () => meetings.find((meeting) => meeting.id === selectedId) || meetings[0];
const selectedSession = () => sessions.get(selectedMeeting()?.id);
const pendingChunks = (session) => session?.chunks.filter((chunk) => ['queued', 'processing'].includes(chunk.status)) || [];
const isCapturing = () => ['preparing', 'recording', 'stopping'].includes(phase);
const isBusy = () => isCapturing() || [...sessions.values()].some((session) => session.queueRunning || pendingChunks(session).length) || Boolean(audioTest) || importingTranscript || backendConnecting || googleConnectionBusy;
const dateLabel = (iso) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const timeLabel = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
function toast(message) {
  clearTimeout(toastTimer); $('#toast').textContent = message; $('#toast').hidden = false;
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 5000);
}
function showError(message, id = selectedId) { meetingErrors.set(id, message); if (id === selectedId) { $('#capture-error').textContent = message; $('#capture-error').hidden = false; } }
function showWarning(message, id = selectedId, code = 'recording-warning') {
  if (!message) {
    if (meetingWarnings.get(id)?.code !== code) return;
    meetingWarnings.delete(id);
  } else meetingWarnings.set(id, { message, code });
  if (id === selectedId) {
    $('#capture-warning').textContent = message;
    $('#capture-warning').hidden = !message;
    $('#capture-warning').classList.toggle('info', code === 'system-audio-quiet');
  }
}
function persist() {
  try { saveMeetings(localStorage, { meetings, selectedId }); storageError = ''; }
  catch { storageError = 'Storage is full or unavailable. Export your transcript to keep it.'; }
  $('#save-state').textContent = storageError ? 'Not saved' : 'Saved on this device';
  $('#history-status').textContent = storageError || 'Stored on this device';
  return !storageError;
}
function touch(meeting) { meeting.updatedAt = new Date().toISOString(); }
function notifyPet() {
  bridge?.setStatus({
    recording: isCapturing() || Boolean(audioTest), phase, audioTesting: Boolean(audioTest),
    importingTranscript, connectingBackend: backendConnecting || googleConnectionBusy,
    transcribing: [...sessions.values()].some((session) => session.queueRunning || pendingChunks(session).length),
    pendingCount: meetings.reduce((sum, meeting) => sum + (meeting.analysis?.tasks.filter((task) => task.status === 'suggested').length || 0), 0),
    hasUnsavedAudio: [...sessions.values()].some((session) => session.chunks.length && !session.audioSaved),
  }).catch(() => {});
}
function renderHistory() {
  const sorted = [...meetings].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  let previousDate;
  $('#meeting-list').innerHTML = sorted.map((meeting) => {
    const day = dateLabel(meeting.createdAt);
    const group = day !== previousDate ? `<div class="history-group">${escapeHTML(day)}</div>` : '';
    previousDate = day;
    const tasks = meeting.analysis?.tasks || [];
    const completed = tasks.filter((task) => ['simulated-action', 'google-action'].includes(task.result?.kind)).length;
    const live = meeting.id === recordingId && isCapturing();
    return `${group}<button class="meeting-row${meeting.id === selectedId ? ' active' : ''}${live ? ' is-recording' : ''}" data-meeting-id="${escapeHTML(meeting.id)}" aria-current="${meeting.id === selectedId ? 'true' : 'false'}"><span class="meeting-row-title">${escapeHTML(meeting.title || 'Untitled meeting')}</span><span class="meeting-row-meta">${live ? '● Recording' : escapeHTML(timeLabel(meeting.createdAt))}${tasks.length ? ` · ${completed}/${tasks.length} done` : meeting.duration ? ` · ${formatTime(meeting.duration)}` : ''}</span></button>`;
  }).join('');
}
function updateUI() {
  const meeting = selectedMeeting();
  const session = selectedSession();
  const live = meeting.id === recordingId && isCapturing();
  const pending = pendingChunks(session).length;
  const failed = session?.chunks.filter((chunk) => chunk.status === 'error') || [];
  $('#capture-error').textContent = meetingErrors.get(meeting.id) || '';
  $('#capture-error').hidden = !meetingErrors.has(meeting.id);
  const notice = meetingWarnings.get(meeting.id);
  $('#capture-warning').textContent = notice?.message || '';
  $('#capture-warning').hidden = !meetingWarnings.has(meeting.id);
  $('#capture-warning').classList.toggle('info', notice?.code === 'system-audio-quiet');
  $('#meeting-title').textContent = meeting.title;
  $('#meeting-meta').textContent = `${dateLabel(meeting.createdAt)} · ${timeLabel(meeting.createdAt)}${meeting.sourceFile ? ' · Imported transcript' : ''}`;
  $('#timer').textContent = formatTime(meeting.duration);
  $('#recording-state').textContent = audioTest ? 'Testing audio' : live ? ({ preparing: 'Connecting…', recording: 'Recording', stopping: 'Finishing…' }[phase]) : pending ? 'Transcribing…' : meeting.duration ? 'Recorded' : 'Ready';
  $('#recording-state').classList.toggle('recording', live);
  $('#start-recording').hidden = isCapturing();
  $('#start-recording').disabled = !runtimeReady || isBusy();
  $('#demo-workflow').disabled = !runtimeReady || isBusy();
  $('#demo-workflow').textContent = importingTranscript ? 'Opening transcript…' : 'Demo the workflow';
  $('#stop-recording').hidden = !isCapturing();
  $('#stop-recording').disabled = phase !== 'recording';
  $('#live-meeting').hidden = !isCapturing() || meeting.id === recordingId;
  $('#audio-source').disabled = isBusy();
  $('#transcribe-enabled').disabled = isBusy() || !config.aiConfigured;
  $('#summary-mode').disabled = isBusy();
  const connectionBusy = !runtimeReady || isBusy() || analysisQueue.busy || googleConnectionBusy;
  $('#backend-url').disabled = connectionBusy;
  $('#backend-access-code').disabled = connectionBusy;
  $('#connect-backend').disabled = connectionBusy;
  $('#connect-backend').textContent = backendConnecting ? 'Connecting…' : 'Connect';
  $('#disconnect-backend').disabled = connectionBusy || (config.backendAuth ? config.backendAuth !== 'code' : !(config.backendConnected || config.aiConfigured || config.backendError));
  $('#new-meeting').disabled = Boolean(audioTest) || importingTranscript;
  $('#transcript-editor').readOnly = live || pending > 0 || Boolean(session?.queueRunning) || failed.length > 0;
  if ($('#transcript-editor').value !== meeting.transcript) {
    const follow = $('#transcript-editor').scrollHeight - $('#transcript-editor').scrollTop - $('#transcript-editor').clientHeight < 70;
    $('#transcript-editor').value = meeting.transcript;
    if (live && follow) $('#transcript-editor').scrollTop = $('#transcript-editor').scrollHeight;
  }
  $('#save-transcript').disabled = !meeting.transcript.trim();
  $('#save-audio').disabled = live || !session?.chunks.length;
  $('#find-tasks').disabled = !runtimeReady || !meeting.transcript.trim() || analysisQueue.has(meeting.id) || Boolean(audioTest) || backendConnecting || pending > 0;
  $('#find-tasks').textContent = analysisQueue.has(meeting.id) ? 'Updating…' : 'Refresh actions';
  $('#retry-transcription').hidden = !failed.length;
  $('#retry-transcription').disabled = Boolean(session?.queueRunning) || Boolean(audioTest) || backendConnecting || !config.aiConfigured;
  $('#queue-status').hidden = !pending && !failed.length;
  $('#queue-label').textContent = [pending ? `${pending} segment${pending === 1 ? '' : 's'} transcribing` : '', failed.length ? `${failed.length} failed · audio available to retry` : ''].filter(Boolean).join(' · ');
  $('#segment-count').textContent = meeting.segmentCount;
  $('#task-count').textContent = meeting.analysis?.tasks.length || 0;
  $('#recording-caption').textContent = live ? 'You can close this window. Pip keeps listening.' : 'Microphone + computer sound';
  $('#transcript-status').textContent = live ? session?.transcriptionEnabled ? 'Listening. Words appear in ~20-second segments, then actions update.' : 'Recording locally. Enable transcription in Settings for live notes next time.' : pending ? 'Finishing the remaining words…' : failed.length ? 'Some segments need a retry.' : meeting.sourceFile ? `Imported from ${meeting.sourceFile}. Edit the words, then refresh actions whenever you need.` : meeting.transcript ? 'Your meeting, in words. Edit anything Pip missed.' : 'Start recording, or demo the workflow with a transcript file.';
  $('#audio-note').textContent = session?.chunks.length ? 'Audio is in memory. Save audio before quitting to keep it.' : meeting.sourceFile ? 'Imported transcript and actions are saved on this device. No recording needed.' : meeting.segmentCount ? 'Transcript restored. Audio from earlier app sessions is not retained.' : 'Transcripts and actions are saved here automatically.';
  if ($('#recording-strip')) $('#recording-strip').hidden = !live && !pending;
  if ($('#live-activity')) $('#live-activity').hidden = !live && !pending;
  renderAudioTest(); renderTasks(); renderGoogleSettings(); notifyPet();
}
function renderAll() { renderHistory(); updateUI(); }
function switchTab(name) {
  activeTab = name;
  document.querySelectorAll('[data-tab]').forEach((button) => { button.classList.toggle('active', button.dataset.tab === name); button.setAttribute('aria-pressed', String(button.dataset.tab === name)); });
  $('#transcript-panel').hidden = name !== 'transcript'; $('#tasks-panel').hidden = name !== 'tasks';
}
function selectMeeting(id) {
  if (!meetings.some((meeting) => meeting.id === id)) return;
  saveReviewEdits();
  if ($('#review-dialog').open) $('#review-dialog').close();
  currentReview = null;
  selectedId = id; persist(); renderAll();
}
function newMeeting() {
  if (audioTest || importingTranscript) return;
  const blank = meetings.find((meeting) => !meeting.transcript && !meeting.analysis && !meeting.duration && !meeting.segmentCount && meeting.id !== recordingId);
  if (blank) { selectMeeting(blank.id); switchTab('transcript'); return blank; }
  const meeting = createMeeting(); meetings.unshift(meeting); selectMeeting(meeting.id);
  switchTab('transcript'); return meeting;
}
async function demoWorkflow() {
  if (!runtimeReady || isBusy()) { notifyPet(); return; }
  const previousId = selectedId;
  const mode = $('#summary-mode').value;
  importingTranscript = true; updateUI();
  try {
    const imported = await bridge.importTranscript();
    if (imported.canceled) return;
    const title = imported.fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 100) || 'Imported meeting';
    const meeting = createMeeting({ title, transcript: imported.text, sourceFile: imported.fileName, segmentCount: 1 });
    meetings.unshift(meeting);
    selectMeeting(meeting.id); switchTab('tasks');
    queueAnalysis(meeting, { force: true, mode });
    toast(mode === 'demo' ? 'Transcript imported. Generating actions with local rules.' : 'Transcript imported. Generating actions with AI.');
  } catch (error) {
    showError(cleanError(error), previousId);
  } finally {
    importingTranscript = false; renderAll();
  }
}
const analysisQueue = createAnalysisQueue({
  analyze: (job) => bridge.analyze({ transcript: job.transcript, mode: job.mode }),
  onStart: (id) => { analysisErrors.delete(id); updateUI(); },
  onResult: (id, result, job) => {
    const meeting = meetings.find((item) => item.id === id); if (!meeting) return;
    saveReviewEdits();
    meeting.analysis = mergeAnalysis(meeting.analysis, result);
    if (result.title && !/^(?:your meeting recap|meeting recap|untitled meeting)$/i.test(result.title)) meeting.title = result.title;
    lastAnalyzed.set(id, job.transcript); touch(meeting); persist(); renderAll();
  },
  onError: (id, error) => { analysisErrors.set(id, cleanError(error)); },
  onIdle: () => updateUI(),
});
function queueAnalysis(meeting, { force = false, mode } = {}) {
  const transcript = meeting.transcript.replace(/^.*\[Transcription failed for this segment[^\n]*$/gm, '').trim();
  if (transcript.length < 20 || (!force && lastAnalyzed.get(meeting.id) === transcript)) return;
  if (transcript.length > MAX_TRANSCRIPT_LENGTH) { analysisErrors.set(meeting.id, 'Live actions paused: this transcript exceeds 20,000 characters. Export it, then shorten the text to refresh actions.'); updateUI(); return; }
  const selectedMode = mode || sessions.get(meeting.id)?.analysisMode || $('#summary-mode').value;
  if (selectedMode === 'ai' && !config.aiConfigured) { analysisErrors.set(meeting.id, 'Connect Google in Settings to use AI, or select Local rules demo.'); updateUI(); return; }
  analysisErrors.delete(meeting.id);
  analysisQueue.enqueue(meeting.id, { transcript, mode: selectedMode });
  updateUI();
}
function updateTranscript(session) {
  const meeting = meetings.find((item) => item.id === session.id);
  meeting.transcript = session.chunks.map((chunk) => {
    const stamp = `[${formatTime(chunk.startSeconds)}]`;
    if (chunk.status === 'done' && chunk.text) return `${stamp} ${chunk.text}`;
    if (chunk.status === 'error') return `${stamp} [Transcription failed for this segment. Retry to recover its words.]`;
    return '';
  }).filter(Boolean).join('\n\n');
  if (meeting.title === 'New meeting') {
    const firstWords = session.chunks.find((chunk) => chunk.status === 'done' && chunk.text)?.text;
    if (firstWords) meeting.title = firstWords.replace(/^[^:\n]{1,30}:\s*/, '').slice(0, 64);
  }
  touch(meeting); persist(); renderAll();
  if (session.chunks.some((chunk) => chunk.status === 'done' && chunk.text)) queueAnalysis(meeting, { mode: session.analysisMode });
}
async function drainQueue(session) {
  if (session.queueRunning) return;
  session.queueRunning = true;
  try {
    let next;
    while ((next = session.chunks.find((chunk) => chunk.status === 'queued'))) {
      next.status = 'processing'; updateUI();
      try {
        const result = await bridge.transcribe({ audio: next.audio, mimeType: 'audio/wav' });
        next.text = result.text; next.status = 'done'; next.error = '';
      } catch (error) {
        next.status = 'error'; next.error = cleanError(error);
        showError(next.error, session.id);
      }
      updateTranscript(session);
    }
  } finally {
    session.queueRunning = false;
    if (recordingId === session.id && phase === 'processing') phase = 'ready';
    updateUI();
  }
}
function acceptChunk(session, chunk) {
  session.audioSaved = false;
  session.chunks.push({ ...chunk, status: chunk.silent ? 'silent' : session.transcriptionEnabled ? 'queued' : 'local', text: '', error: '' });
  const meeting = meetings.find((item) => item.id === session.id);
  meeting.segmentCount = session.chunks.length; touch(meeting); persist(); renderAll();
  if (session.transcriptionEnabled && !chunk.silent) void drainQueue(session);
}
async function startRecording() {
  if (!runtimeReady || isBusy()) { notifyPet(); return; }
  let meeting = selectedMeeting();
  if (meeting.transcript || meeting.duration || meeting.analysis || meeting.segmentCount) meeting = newMeeting();
  if (!meeting) { notifyPet(); return; }
  selectedId = meeting.id; recordingId = meeting.id; switchTab('transcript');
  meetingErrors.delete(meeting.id); meetingWarnings.delete(meeting.id); warningText = '';
  const session = { id: meeting.id, chunks: [], queueRunning: false, audioSaved: true, transcriptionEnabled: $('#transcribe-enabled').checked && config.aiConfigured, analysisMode: $('#summary-mode').value, systemAudio: $('#audio-source').value === 'both' };
  sessions.set(meeting.id, session); phase = 'preparing'; renderAll();
  capture = new MeetingCapture({
    onChunk: (chunk) => acceptChunk(session, chunk),
    onLevels: (levels) => {
      if (selectedId !== meeting.id) return;
      $('#microphone-meter').value = levels.microphone; $('#system-meter').value = levels.system;
      $('#mic-level-label').textContent = levels.microphone >= CAPTURE_SIGNAL_THRESHOLD ? 'Signal' : 'Quiet';
      $('#system-level-label').textContent = !session.systemAudio ? 'Off' : levels.system >= CAPTURE_SIGNAL_THRESHOLD ? 'Signal' : 'Quiet';
    },
    onWarning: (message, detail) => showWarning(message, meeting.id, detail?.code),
    onEnded: (reason) => { showError(reason, meeting.id); void stopRecording(); },
  });
  try {
    await capture.start({ systemAudio: session.systemAudio });
    phase = 'recording'; const startedAt = performance.now();
    timer = setInterval(() => {
      meeting.duration = Math.min(MAX_SECONDS, Math.floor((performance.now() - startedAt) / 1000));
      if (selectedId === meeting.id) $('#timer').textContent = formatTime(meeting.duration);
      if (meeting.duration >= MAX_SECONDS) { showWarning('One-hour limit reached. This meeting has been stopped.', meeting.id); void stopRecording(); }
    }, 500);
    persist(); renderAll();
  } catch (error) {
    phase = 'idle'; capture = null; recordingId = null; showError(cleanError(error), meeting.id); renderAll();
    void bridge.openPanel();
  }
}
async function stopRecording() {
  if (phase !== 'recording') { notifyPet(); return; }
  const session = sessions.get(recordingId);
  const meeting = meetings.find((item) => item.id === recordingId);
  phase = 'stopping'; clearInterval(timer); updateUI();
  try { await capture.stop(); }
  catch (error) { showError(cleanError(error), meeting.id); }
  finally {
    capture = null; meeting.duration = session.chunks.reduce((sum, chunk) => sum + chunk.durationSeconds, 0);
    phase = pendingChunks(session).length || session.queueRunning ? 'processing' : 'ready';
    touch(meeting); persist(); renderAll();
  }
}

function renderAudioTest() {
  const result = audioTest || audioTestResult;
  $('#test-audio').disabled = !runtimeReady || isBusy();
  $('#test-audio').textContent = audioTest ? 'Testing audio…' : 'Test audio (5 seconds)';
  $('#audio-test-signals').hidden = !result;
  if (result) {
    $('#audio-test-mic').textContent = result.microphone ? 'Detected' : audioTest ? 'Not detected yet' : 'Not detected';
    $('#audio-test-system').textContent = !result.systemAudio ? 'Not selected' : result.system ? 'Detected' : audioTest ? 'Not detected yet' : 'Not detected';
  }
  const status = audioTest
    ? { preparing: 'Waiting for audio access. Allow the macOS prompts to continue.', running: 'Testing for 5 seconds. Speak and play computer audio now.', stopping: 'Stopping the test and releasing audio inputs…' }[audioTest.phase]
    : audioTestResult ? audioTestResult.message
      : `Uses ${$('#audio-source').value === 'both' ? 'microphone + computer sound' : 'microphone only'}, as selected above. Your meeting stays unchanged.`;
  $('#audio-test-status').textContent = status;
  $('#audio-test-error').textContent = result?.error || '';
  $('#audio-test-error').hidden = !result?.error;
}

function applyConfig(nextConfig, { resetForm = false, enableAI = false } = {}) {
  const becameReady = nextConfig.aiConfigured && (!config.aiConfigured || (nextConfig.backendAuth === 'google' && nextConfig.backendEmail !== config.backendEmail));
  config = nextConfig;
  runtimeReady = true;
  const backendUrl = config.backendUrl || 'https://tcfmjrlfhjbvczycoyxu.supabase.co/functions/v1/pip-api';
  if (!backendFormInitialized || resetForm) {
    $('#backend-url').value = backendUrl;
    backendFormInitialized = true;
  }
  $('#config-path').textContent = `Backend: ${backendUrl}`;
  const systemPermission = config.platform === 'darwin' ? 'Computer sound: verify with the local test' : `Screen: ${config.permissions?.screen || 'unknown'}`;
  $('#config-status').textContent = `Microphone: ${config.permissions?.microphone || 'unknown'} · ${systemPermission} · Transcription: ${config.aiConfigured ? config.transcriptionModel : 'not configured'}`;
  const connected = config.backendConnected ?? config.aiConfigured;
  $('#backend-connection-status').textContent = config.backendError || (config.backendAuth === 'google' ? 'Using Google sign-in. No connection code is needed.' : connected ? config.aiConfigured ? 'Custom backend connected. AI transcription and analysis are ready.' : 'Custom backend connected. AI setup is still needed on the server.' : 'No custom backend connected. Google sign-in is the normal setup.');
  $('#backend-connection-status').classList.toggle('error-text', Boolean(config.backendError));
  if (config.platform === 'darwin') $('#audio-permission-help').textContent = 'macOS asks when audio starts. Allow Pip under Microphone and System Audio Recording Only in System Settings → Privacy & Security. The audio-only permission may appear inside Screen & System Audio Recording. Pip uses its own window as the required video source; it does not capture your desktop.';
  if (!config.aiConfigured) {
    $('#transcribe-enabled').checked = false;
    $('#summary-mode').value = 'demo';
    $('#config-banner').innerHTML = googleStatus.connected ? 'AI is not ready yet. <button>Check Settings</button> for its status. Local rules demo is available.' : 'Connect Google in <button>Settings</button> to use AI. Local rules demo is available.';
    $('#config-banner').hidden = false;
  } else {
    $('#config-banner').hidden = true;
    if (enableAI || becameReady) { $('#summary-mode').value = 'ai'; $('#transcribe-enabled').checked = true; }
  }
  updateUI();
}

async function refreshConfig({ connectionVersion = googleConnectionVersion, allowDuringGoogleConnect = false, enableAI = false } = {}) {
  if (!bridge) throw new Error('Open the desktop app with npm run desktop. This recording window needs the native Pip runtime.');
  const requestVersion = ++configRequestVersion;
  const nextConfig = await bridge.getConfig();
  if (requestVersion === configRequestVersion && connectionVersion === googleConnectionVersion && !backendConnecting && (!googleConnectionBusy || allowDuringGoogleConnect)) {
    if (nextConfig.backendAuth === 'google' && (!googleStatus.connected || !sameAccount(nextConfig.backendEmail, googleStatus.email))) return;
    applyConfig(nextConfig, { enableAI });
  }
}

async function changeBackend(disconnect = false) {
  if (!runtimeReady || isBusy() || analysisQueue.busy) return;
  backendConnecting = true;
  ++configRequestVersion;
  $('#backend-connection-status').textContent = disconnect ? 'Disconnecting…' : 'Checking the backend connection…';
  $('#backend-connection-status').classList.remove('error-text');
  updateUI();
  try {
    const nextConfig = disconnect ? await bridge.disconnectBackend() : await bridge.connectBackend({ baseUrl: $('#backend-url').value, accessCode: $('#backend-access-code').value });
    $('#backend-access-code').value = '';
    applyConfig(nextConfig, { resetForm: true, enableAI: !disconnect });
    toast(disconnect ? 'Backend disconnected. Your meetings are kept.' : nextConfig.aiConfigured ? 'Backend connected. AI is ready.' : 'Backend connected. AI setup is still needed on the server.');
  } catch (error) {
    // Connection errors should not replace or alter the selected meeting.
    $('#backend-connection-status').textContent = cleanError(error);
    $('#backend-connection-status').classList.add('error-text');
  } finally {
    backendConnecting = false;
    updateUI();
  }
}

function openSettings() {
  void refreshGoogleStatus();
  if (!$('#settings-dialog').open) $('#settings-dialog').showModal();
}

function cancelAudioTest(reason) {
  if (!audioTest) return;
  audioTest.cancelled = true;
  audioTest.message = reason;
  audioTest.controller.abort();
  audioTest.finish?.();
}

async function testAudio() {
  if (!runtimeReady || isBusy()) return;
  const test = { phase: 'preparing', systemAudio: $('#audio-source').value === 'both', microphone: false, system: false, cancelled: false, error: '', message: '', timer: null, finish: null, capture: null, controller: new AbortController() };
  audioTest = test;
  audioTestResult = null;
  updateUI();
  // This probe has no chunk handler: nothing enters storage or the transcription queue.
  test.capture = new MeetingCapture({
    onLevels: (levels) => {
      test.microphone ||= levels.microphone >= CAPTURE_SIGNAL_THRESHOLD;
      test.system ||= levels.system >= CAPTURE_SIGNAL_THRESHOLD;
      if (audioTest === test) renderAudioTest();
    },
    onEnded: (reason) => {
      test.error = cleanError({ message: reason });
      cancelAudioTest('The audio test was interrupted. Check the input access below.');
    },
  });
  try {
    await test.capture.start({ systemAudio: test.systemAudio, signal: test.controller.signal });
    if (!test.cancelled) {
      test.phase = 'running'; renderAudioTest();
      await new Promise((resolve) => {
        test.finish = resolve;
        test.timer = setTimeout(resolve, 5000);
      });
    }
  } catch (error) {
    if (!test.cancelled) test.error = cleanError(error);
  } finally {
    clearTimeout(test.timer);
    test.finish = null;
    test.phase = 'stopping'; renderAudioTest();
    try { await test.capture.stop(); }
    catch (error) { test.error = test.error || cleanError(error); }
    finally {
      const allSignals = test.microphone && (!test.systemAudio || test.system);
      audioTestResult = {
        systemAudio: test.systemAudio, microphone: test.microphone, system: test.system, error: test.error,
        message: test.error ? 'Audio test could not finish. Your meeting was not changed.'
          : test.cancelled ? test.message
          : allSignals ? 'Test complete. The selected inputs produced a signal. No audio was saved or uploaded.'
          : 'Test complete. One or more inputs stayed quiet. Play sound and try again; silence alone does not confirm access. No audio was saved or uploaded.',
      };
      if (audioTest === test) audioTest = null;
      updateUI();
      try { await refreshConfig(); }
      catch (error) { $('#config-status').textContent = cleanError(error); }
    }
  }
}

const isGoogleTask = (task) => ['email', 'schedule'].includes(task?.type);
const actionComplete = (task) => ['simulated-action', 'google-action'].includes(task?.result?.kind);
const systemTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const sameAccount = (left, right) => Boolean(left && right && left.toLowerCase() === right.toLowerCase());
const googlePayloadSignature = (payload) => JSON.stringify(Object.keys(payload || {}).sort().map((key) => [key, payload[key]]));
const meetingWorkActive = () => isCapturing() || [...sessions.values()].some((session) => session.queueRunning || pendingChunks(session).length) || Boolean(audioTest) || importingTranscript || analysisQueue.busy;
function googleConnectionCopy() {
  if (googleConnectionError) return googleConnectionError;
  if (googleConnectionBusy || googleStatus.connecting) return googleConnectionAction === 'disconnect' ? 'Signing out…' : googleConnectionAction === 'cancel' ? 'Cancelling…' : 'Connecting… Finish in your browser, or cancel here.';
  if (!googleStatus.configured) return 'Google connection is not enabled in this build yet.';
  return googleStatus.connected ? `Connected as ${googleStatus.email}` : 'Connect Google to use AI, send email, and add calendar events after review.';
}
function renderGoogleSettings() {
  $('#google-connection-status').textContent = googleConnectionCopy() + (googleStatus.connected && !googleConnectionBusy && !googleStatus.connecting && !googleConnectionError ? '. This account is used for all meetings and tasks.' : '');
  const aiReady = Boolean(config.aiConfigured);
  $('#google-ai-status').textContent = googleConnectionBusy || (accountRefreshing && !aiReady) ? 'Connecting…' : aiReady ? 'AI ready' : googleStatus.connected ? 'AI unavailable' : 'Sign in to use AI';
  $('#google-ai-status').classList.toggle('ready', aiReady && !googleConnectionBusy);
  if (googleStatus.connected && !aiReady && config.backendError && !googleConnectionBusy && !googleConnectionError) $('#google-connection-status').textContent += ` ${config.backendError}`;
  $('#google-connection-status').classList.toggle('error-text', Boolean(googleConnectionError));
  $('#connect-google').hidden = googleConnectionBusy || googleStatus.connecting;
  $('#connect-google').textContent = googleStatus.connected ? 'Reconnect Google' : 'Connect Google';
  $('#connect-google').classList.toggle('primary', !googleStatus.connected);
  $('#connect-google').classList.toggle('secondary', googleStatus.connected);
  $('#connect-google').disabled = !googleStatus.configured || googleExecuting || backendConnecting || meetingWorkActive();
  $('#cancel-google').hidden = !(googleConnectionBusy || googleStatus.connecting);
  $('#disconnect-google').hidden = !googleStatus.connected || googleConnectionBusy;
  $('#disconnect-google').disabled = googleExecuting || backendConnecting || meetingWorkActive();
}
function applyGoogleStatus(value) {
  googleStatus = { configured: Boolean(value?.configured), connected: Boolean(value?.connected), connecting: Boolean(value?.connecting), email: typeof value?.email === 'string' ? value.email : '', capabilities: { sendEmail: Boolean(value?.capabilities?.sendEmail), addCalendarEvent: Boolean(value?.capabilities?.addCalendarEvent) } };
  if (config.backendAuth === 'google' && (!googleStatus.connected || !sameAccount(config.backendEmail, googleStatus.email))) {
    applyConfig({ ...config, aiConfigured: false, backendConnected: false, backendEmail: '', backendAuth: 'none', backendError: '' });
  }
  renderGoogleSettings();
}
function refreshOpenGoogleReview() {
  const { task } = reviewTask();
  if ($('#review-dialog').open && isGoogleTask(task) && !actionComplete(task)) openReview(task.id);
}
async function refreshGoogleStatus({ review = true } = {}) {
  if (googleConnectionBusy || backendConnecting) { renderGoogleSettings(); return; }
  const version = googleConnectionVersion;
  const requestVersion = ++googleStatusRequestVersion;
  accountRefreshing = true; renderGoogleSettings();
  let configRequested = false;
  try {
    const value = bridge?.getGoogleStatus ? await bridge.getGoogleStatus() : googleStatus;
    if (version !== googleConnectionVersion || requestVersion !== googleStatusRequestVersion) return;
    // A status read can succeed while OAuth itself failed. Keep that failure
    // visible until a connection succeeds or the user starts/cancels an attempt.
    if (value?.connected) googleConnectionError = '';
    applyGoogleStatus(value);
    configRequested = true;
    await refreshConfig({ connectionVersion: version });
  } catch (error) {
    if (version !== googleConnectionVersion || requestVersion !== googleStatusRequestVersion) return;
    googleConnectionError ||= cleanError(error); renderGoogleSettings();
    if (!configRequested) {
      try { await refreshConfig({ connectionVersion: version }); }
      catch { /* Keep the original account error visible; local history is intact. */ }
    }
  } finally {
    if (version === googleConnectionVersion && requestVersion === googleStatusRequestVersion) {
      accountRefreshing = false; renderGoogleSettings();
      if (review) refreshOpenGoogleReview();
    }
  }
}
async function changeGoogleConnection(action) {
  if (googleExecuting || backendConnecting || (action !== 'cancel' && (googleConnectionBusy || meetingWorkActive()))) return;
  const method = { connect: 'connectGoogle', cancel: 'cancelGoogleConnect', disconnect: 'disconnectGoogle' }[action];
  if (!bridge?.[method]) return;
  const version = ++googleConnectionVersion;
  ++googleStatusRequestVersion; ++configRequestVersion;
  accountRefreshing = false;
  googleConnectionBusy = true;
  googleConnectionAction = action;
  let connectionSucceeded = false;
  googleConnectionError = '';
  googleStatus.connecting = action === 'connect';
  updateUI(); refreshOpenGoogleReview();
  try {
    const value = await bridge[method]();
    if (version !== googleConnectionVersion) return;
    applyGoogleStatus(value);
    connectionSucceeded = true;
  } catch (error) {
    if (version !== googleConnectionVersion) return;
    googleConnectionError = cleanError(error);
  } finally {
    if (version === googleConnectionVersion) {
      try { await refreshConfig({ connectionVersion: version, allowDuringGoogleConnect: true, enableAI: action === 'connect' && connectionSucceeded }); }
      catch (error) { if (version === googleConnectionVersion) googleConnectionError ||= cleanError(error); }
      if (version === googleConnectionVersion) {
        googleConnectionBusy = false; googleConnectionAction = ''; googleStatus.connecting = false;
        updateUI(); refreshOpenGoogleReview();
      }
    }
  }
}
function ensureGoogleForm(task) {
  if (!task.googleAction) {
    const prepared = task.type === 'email' ? draftToGoogleEmail(task.draft) : draftToGoogleCalendar(task.draft);
    task.googleAction = { state: 'draft', form: task.type === 'email'
      ? { accountEmail: googleStatus.connected ? googleStatus.email : '', to: prepared.to.join(', '), subject: prepared.subject, body: prepared.body }
      : { accountEmail: googleStatus.connected ? googleStatus.email : '', title: prepared.title, description: prepared.description, startLocal: '', endLocal: '', timeZone: systemTimeZone() } };
  }
  if (!task.googleAction.form.accountEmail && !task.googleAction.requestId && googleStatus.connected) task.googleAction.form.accountEmail = googleStatus.email;
  return task.googleAction;
}
function googleDraftText(task) {
  if (task.result?.kind === 'google-action') return task.result.text;
  const form = task.googleAction?.form;
  if (!form) return task.draft;
  return task.type === 'email'
    ? `From: ${form.accountEmail}\nTo: ${form.to}\nSubject: ${form.subject}\n\n${form.body}`
    : `Title: ${form.title}\nStart: ${form.startLocal || '[Choose a date and time]'}\nEnd: ${form.endLocal || '[Choose a date and time]'}\nTime zone: ${form.timeZone}\nCalendar: ${form.accountEmail} (primary)\n\n${form.description}`;
}
function googleReviewContent(task) {
  const action = ensureGoogleForm(task);
  const form = action.form;
  const unknown = action.state === 'delivery_unknown';
  const sending = googleRequests.has(action.requestId);
  const locked = unknown || sending || googleExecuting;
  const connected = googleStatus.connected && sameAccount(form.accountEmail, googleStatus.email);
  const allowed = task.type === 'email' ? googleStatus.capabilities.sendEmail : googleStatus.capabilities.addCalendarEvent;
  const accountChanged = googleStatus.connected && form.accountEmail && !connected;
  const zoneChanged = task.type === 'schedule' && form.timeZone !== systemTimeZone();
  const disabled = locked ? ' disabled' : '';
  const accountControl = googleConnectionBusy || googleStatus.connecting ? '<button class="text-button" data-google-connection="cancel">Cancel connection</button>' : !googleStatus.connected ? `<button class="button secondary" data-google-connection="connect"${!googleStatus.configured || googleExecuting ? ' disabled' : ''}>Connect Google</button>` : accountChanged && !unknown && !sending ? '<button class="text-button" id="use-google-account">Use this account</button>' : '';
  const account = `<div class="google-account"><p><strong>${escapeHTML(googleConnectionCopy())}</strong></p>${accountChanged ? `<p>This draft was reviewed for ${escapeHTML(form.accountEmail)}. ${unknown ? 'Reconnect that account to check this request.' : 'Choose the connected account and review the details again.'}</p>` : connected ? `<p>${task.type === 'email' ? 'From' : 'Primary calendar'}: ${escapeHTML(form.accountEmail)}</p>` : ''}${accountControl ? `<div class="connection-actions">${accountControl}</div>` : ''}</div>`;
  const fields = task.type === 'email'
    ? `<label class="field-label" for="google-to">To</label><input class="connection-input" id="google-to" data-google-field="to" type="text" maxlength="5200" placeholder="name@example.com, another@example.com" value="${escapeHTML(form.to)}"${disabled}><label class="field-label" for="google-subject">Subject</label><input class="connection-input" id="google-subject" data-google-field="subject" type="text" maxlength="200" value="${escapeHTML(form.subject)}"${disabled}><label class="field-label" for="google-body">Message</label><textarea id="google-body" data-google-field="body" rows="8" maxlength="20000"${disabled}>${escapeHTML(form.body)}</textarea>`
    : `<label class="field-label" for="google-title-field">Title</label><input class="connection-input" id="google-title-field" data-google-field="title" type="text" maxlength="200" value="${escapeHTML(form.title)}"${disabled}><div class="google-time-grid"><label class="field-label" for="google-start">Start<input class="connection-input" id="google-start" data-google-field="startLocal" type="datetime-local" value="${escapeHTML(form.startLocal)}"${disabled}></label><label class="field-label" for="google-end">End<input class="connection-input" id="google-end" data-google-field="endLocal" type="datetime-local" value="${escapeHTML(form.endLocal)}"${disabled}></label></div><label class="field-label" for="google-timezone">Time zone · this computer</label><input class="connection-input" id="google-timezone" value="${escapeHTML(form.timeZone)}" readonly>${zoneChanged && !locked ? `<p class="notice warning">Your computer now uses ${escapeHTML(systemTimeZone())}. Review these times before changing the zone.</p><button class="text-button" id="use-current-timezone">Use current time zone</button>` : ''}<label class="field-label" for="google-description">Description</label><textarea id="google-description" data-google-field="description" rows="4" maxlength="20000"${disabled}>${escapeHTML(form.description)}</textarea>`;
  const canCheckCalendar = unknown && task.type === 'schedule' && action.payload && connected && allowed && !googleExecuting && !googleConnectionBusy;
  const canSubmit = !locked && connected && allowed && !zoneChanged && !googleConnectionBusy && !googleStatus.connecting;
  const unknownGuidance = task.type === 'email' ? 'Delivery is not confirmed. Check Sent in Gmail. Pip will not send this email again automatically.' : 'The event is not confirmed. Check Calendar looks for this event and adds the reviewed event only if it is absent, using this same request.';
  const message = unknown ? [action.error?.message, unknownGuidance].filter(Boolean).join(' ') : action.error?.message || (connected && !allowed ? 'Reconnect Google and allow this action to continue.' : '');
  return `${account}<div class="google-form">${fields}</div><div class="review-tools"><button class="text-button" id="copy-draft">Copy</button><button class="text-button" id="export-draft">Save .txt</button></div><p class="google-action-note">${task.type === 'email' ? 'Send email sends this message to the listed addresses from the account above.' : 'Add to Google Calendar creates this event in the primary calendar above. No invitations are sent.'}</p><div class="notice ${unknown ? 'warning' : 'error'}" id="review-error" role="alert"${message ? '' : ' hidden'}>${escapeHTML(message)}</div><div class="dialog-actions"><button class="text-button" id="dismiss-task"${locked ? ' disabled' : ''}>Dismiss</button>${unknown ? task.type === 'schedule' ? `<button class="button primary" id="check-calendar"${canCheckCalendar ? '' : ' disabled'}>Check Calendar</button>` : '<span class="small-note">Check Gmail Sent before taking another action.</span>' : `<button class="button primary" id="execute-google"${canSubmit ? '' : ' disabled'}>${sending ? task.type === 'email' ? 'Sending…' : 'Adding…' : task.type === 'email' ? 'Send email' : 'Add to Google Calendar'}</button>`}</div>`;
}
function showReviewError(message) {
  const error = $('#review-error'); if (error) { error.textContent = message; error.hidden = false; }
}
async function executeGoogleAction({ checkCalendar = false } = {}) {
  const review = currentReview && { ...currentReview };
  const { meeting, task } = reviewTask();
  if (!task || !isGoogleTask(task) || actionComplete(task) || googleExecuting || googleConnectionBusy) return;
  const action = ensureGoogleForm(task);
  if (action.state === 'delivery_unknown' && !(checkCalendar && task.type === 'schedule')) return;
  saveReviewEdits();
  const reviewedForm = { ...action.form };
  googleExecuting = true; renderGoogleSettings(); openReview(task.id);
  let request;
  let activeRequestId;
  try {
    const current = await bridge.getGoogleStatus(); applyGoogleStatus(current);
    if (!googleStatus.connected || !sameAccount(reviewedForm.accountEmail, googleStatus.email)) throw new Error('The Google account changed. Review the connected account before continuing.');
    if (!(task.type === 'email' ? googleStatus.capabilities.sendEmail : googleStatus.capabilities.addCalendarEvent)) throw new Error('Reconnect Google and allow this action to continue.');
    if (checkCalendar) {
      if (!action.requestId || !action.payload) throw new Error('This request cannot be checked automatically. Check Google Calendar directly.');
      request = validateGoogleCalendarEvent({ ...action.payload, requestId: action.requestId });
    } else {
      const form = reviewedForm;
      const proposedId = action.requestId || crypto.randomUUID();
      if (task.type === 'email') request = validateGoogleEmail({ requestId: proposedId, accountEmail: form.accountEmail, to: form.to.split(/[;,\n]/u).map((value) => value.trim()).filter(Boolean), subject: form.subject, body: form.body });
      else {
        if (form.timeZone !== systemTimeZone()) throw new Error('Your computer’s time zone changed. Review the event times and time zone.');
        request = validateGoogleCalendarEvent({ requestId: proposedId, accountEmail: form.accountEmail, title: form.title, description: form.description, start: toRfc3339Local(form.startLocal), end: toRfc3339Local(form.endLocal), timeZone: form.timeZone });
      }
      const { requestId: ignored, ...content } = request;
      if (action.requestId && googlePayloadSignature(action.payload) !== googlePayloadSignature(content)) request.requestId = crypto.randomUUID();
    }
    const { requestId, ...payload } = request;
    const currentMeeting = meetings.find((item) => item.id === review.meetingId);
    const currentTask = currentMeeting?.analysis?.tasks.find((item) => item.id === review.taskId);
    if (!currentTask || actionComplete(currentTask)) throw new Error('This action changed. Open it again to review.');
    const previous = currentTask.googleAction;
    currentTask.googleAction = { ...action, form: reviewedForm, requestId, payload, accountEmail: request.accountEmail, state: 'sending', startedAt: new Date().toISOString() };
    delete currentTask.googleAction.error;
    touch(currentMeeting);
    if (!persist()) { currentTask.googleAction = previous; throw new Error('Pip could not save this request. Free some storage before sending; nothing was submitted.'); }
    activeRequestId = requestId;
    googleRequests.add(requestId);
    if (currentReview?.meetingId === review.meetingId && currentReview?.taskId === review.taskId) openReview(task.id);
    let result;
    try { result = await (task.type === 'email' ? bridge.sendGoogleEmail(request) : bridge.addGoogleCalendarEvent(request)); }
    catch { result = { ok: false, error: { code: task.type === 'email' ? 'delivery_unknown' : 'calendar_unknown', message: 'The connection ended before Pip could confirm the result.' } }; }
    const targetMeeting = meetings.find((item) => item.id === review.meetingId);
    const target = targetMeeting?.analysis?.tasks.find((item) => item.id === review.taskId);
    if (!target || target.googleAction?.requestId !== requestId) return;
    if (result?.ok === true && result.status === 'completed' && result.requestId === requestId && sameAccount(result.accountEmail, request.accountEmail) && typeof result.providerId === 'string' && result.providerId) {
      const receipt = { requestId, providerId: result.providerId, accountEmail: request.accountEmail, ...(typeof result.url === 'string' ? { url: result.url } : {}) };
      target.googleAction.state = 'completed'; target.googleAction.receipt = receipt;
      target.status = 'completed'; target.completedAt = new Date().toISOString(); target.approvedAt = target.googleAction.startedAt;
      target.result = { kind: 'google-action', action: target.type === 'email' ? 'send-email' : 'add-calendar-event', text: googleDraftText(target), ...receipt };
      target.approvedDraft = target.result.text;
      toast(target.type === 'email' ? 'Email sent.' : 'Added to Google Calendar.');
    } else {
      const failure = result?.ok === false && result.error && typeof result.error.code === 'string' ? result.error : { code: task.type === 'email' ? 'delivery_unknown' : 'calendar_unknown', message: 'Pip could not confirm the result. Check your Google account before trying another action.' };
      // A failed lookup cannot establish whether the earlier calendar insert
      // succeeded. Keep the exact request locked until Google confirms it.
      target.googleAction.state = checkCalendar || ['delivery_unknown', 'calendar_unknown'].includes(failure.code) ? 'delivery_unknown' : 'failed';
      target.googleAction.error = { code: failure.code, message: typeof failure.message === 'string' ? failure.message : 'The action could not be completed.' };
    }
    touch(targetMeeting);
    if (!persist() && target.googleAction.state === 'completed') toast('Completed, but the receipt could not be saved. Do not repeat this action.');
  } catch (error) {
    if (currentReview?.meetingId === review?.meetingId && currentReview?.taskId === review?.taskId) showReviewError(cleanError(error));
    else toast(cleanError(error));
  } finally {
    if (activeRequestId) googleRequests.delete(activeRequestId);
    googleExecuting = false; renderAll();
    if (currentReview?.meetingId === review?.meetingId && currentReview?.taskId === review?.taskId && activeRequestId) openReview(review.taskId);
    else if (currentReview?.meetingId === review?.meetingId && currentReview?.taskId === review?.taskId) {
      const message = $('#review-error')?.textContent;
      openReview(review.taskId); if (message) showReviewError(message);
    } else refreshOpenGoogleReview();
  }
}

function renderTasks() {
  const meeting = selectedMeeting();
  const analysis = meeting.analysis;
  const tasks = analysis?.tasks || [];
  const completed = tasks.filter(actionComplete).length;
  const working = analysisQueue.has(meeting.id);
  const live = meeting.id === recordingId && isCapturing();
  const error = analysisErrors.get(meeting.id);
  $('#meeting-summary-title').textContent = 'Actions';
  if ($('#action-progress')) $('#action-progress').textContent = tasks.length ? `${completed} of ${tasks.length} complete` : 'No actions yet';
  if ($('#actions-status')) {
    $('#actions-status').hidden = false;
    $('#actions-status').textContent = error ? `Actions could not update: ${error}` : working ? meeting.sourceFile ? 'Reading your transcript and preparing action items…' : 'Finding follow-ups in the latest words…' : live ? 'Actions appear here as the conversation unfolds.' : tasks.length ? 'Review the details, then take care of each follow-up.' : analysis ? 'No follow-up tasks were found in this transcript.' : 'Pip will collect the small things to do next.';
    $('#actions-status').classList.toggle('error-text', Boolean(error));
  }
  $('#meeting-summary').innerHTML = analysis?.summary.length ? `<details class="meeting-recap"><summary>Meeting recap</summary><ul>${analysis.summary.map((line) => `<li>${escapeHTML(line)}</li>`).join('')}</ul>${analysis.actionItems.length ? `<p class="field-label">For your judgment</p><ul>${analysis.actionItems.map((item) => `<li>${escapeHTML(item.title)}</li>`).join('')}</ul>` : ''}</details>` : '';
  // Keep existing cards when content is unchanged; incoming items animate once.
  const content = tasks.length ? tasks.map((task) => {
    const done = actionComplete(task);
    const status = task.result?.kind === 'google-action' ? task.type === 'email' ? 'Email sent' : 'Added to Google Calendar' : done ? getTaskAction(task).completedLabel : task.googleAction?.state === 'sending' ? 'Submitting…' : task.googleAction?.state === 'delivery_unknown' ? 'Check Google · result not confirmed' : task.googleAction?.state === 'failed' ? 'Needs attention' : task.status === 'completed' ? 'Draft ready' : task.status === 'dismissed' ? 'Dismissed' : 'To review';
    return `<article class="task-card${done ? ' task-done' : ''}${task.status === 'dismissed' ? ' task-dismissed' : ''}"><span class="task-marker" aria-hidden="true">${done ? '✓' : task.status === 'dismissed' ? '−' : '○'}</span><div class="task-card-content"><span class="task-type">${escapeHTML(task.type)}</span><h3>${escapeHTML(task.title)}</h3><p>${escapeHTML(task.description)}</p><small>${escapeHTML(task.owner)} · ${escapeHTML(status)}</small></div><button class="button secondary" data-task-id="${escapeHTML(task.id)}">${done ? 'View' : task.status === 'dismissed' ? 'Restore' : 'Review'}<span aria-hidden="true"> ↗</span></button></article>`;
  }).join('') : `<div class="empty"><span class="empty-symbol" aria-hidden="true">${live || working ? '◌' : '✓'}</span><p>${working && meeting.sourceFile ? 'Preparing your follow-ups.' : live || working ? 'Listening for the little things.' : 'A little less to keep in your head.'}</p><small>${working && meeting.sourceFile ? 'Your transcript is being analyzed. Action items will appear here.' : live || working ? 'Follow-ups will arrive after each transcript segment.' : meeting.sourceFile ? 'Review the imported transcript, then refresh actions if you make changes.' : 'Record a meeting or refresh actions from your transcript.'}</small></div>`;
  if ($('#task-list').innerHTML !== content) $('#task-list').innerHTML = content;
}
function reviewTask() {
  const meeting = meetings.find((item) => item.id === currentReview?.meetingId);
  return { meeting, task: meeting?.analysis?.tasks.find((item) => item.id === currentReview?.taskId) };
}
function saveReviewEdits() {
  const { meeting, task } = reviewTask();
  const editor = $('#draft-editor');
  if (!meeting || !task || actionComplete(task) || task.status === 'dismissed') return;
  if (isGoogleTask(task)) {
    const action = task.googleAction;
    if (!action || googleExecuting || action.state === 'delivery_unknown' || action.state === 'sending') return;
    let changed = false;
    for (const field of $('#review-content').querySelectorAll('[data-google-field]')) {
      if (action.form[field.dataset.googleField] !== field.value) { action.form[field.dataset.googleField] = field.value; changed = true; }
    }
    if (changed) {
      touch(meeting); persist();
      if (!action.error && $('#review-error')) $('#review-error').hidden = true;
    }
    return;
  }
  if (!editor) return;
  if (task.draft !== editor.value) { task.draft = editor.value; task.draftEdited = true; touch(meeting); persist(); }
}
function openReview(id) {
  const meeting = selectedMeeting();
  const task = meeting.analysis?.tasks.find((item) => item.id === id);
  if (!task) return;
  if (task.status === 'dismissed') { task.status = 'suggested'; touch(meeting); persist(); renderAll(); return; }
  currentReview = { meetingId: meeting.id, taskId: id };
  const action = getTaskAction(task);
  const done = task.result?.kind === 'simulated-action';
  if (task.result?.kind === 'google-action') {
    $('#review-content').innerHTML = `<div class="dialog-header"><div><span class="prototype-badge">${escapeHTML(task.type)} · completed</span><h2 id="review-title">${escapeHTML(task.title)}</h2></div><button class="icon-button close-dialog" aria-label="Close">×</button></div><div class="action-result" role="status"><strong>✓ ${task.type === 'email' ? 'Email sent' : 'Added to Google Calendar'}</strong><p>${escapeHTML(task.result.accountEmail)}</p></div><pre class="draft-output">${escapeHTML(task.result.text)}</pre><p class="google-receipt">Confirmed by Google · ${escapeHTML(task.result.providerId)}</p><div class="dialog-actions"><button class="button secondary" id="export-draft">Save .txt</button><button class="button primary" id="copy-draft">Copy</button></div>`;
  } else if (isGoogleTask(task) && !done) {
    $('#review-content').innerHTML = `<div class="dialog-header"><div><span class="prototype-badge">${escapeHTML(task.type)} · Google</span><h2 id="review-title">${escapeHTML(task.title)}</h2></div><button class="icon-button close-dialog" aria-label="Close">×</button></div><p class="field-label">From the conversation</p><blockquote class="source-quote">${escapeHTML(task.evidence)}</blockquote>${googleReviewContent(task)}`;
    persist();
  } else {
  $('#review-content').innerHTML = `<div class="dialog-header"><div><span class="prototype-badge">${escapeHTML(task.type)} · demo</span><h2 id="review-title">${escapeHTML(task.title)}</h2></div><button class="icon-button close-dialog" aria-label="Close">×</button></div><p class="field-label">From the conversation</p><blockquote class="source-quote">${escapeHTML(task.evidence)}</blockquote>${done ? `<div class="action-result" role="status"><strong>✓ ${escapeHTML(action.completedLabel)}</strong><p>${escapeHTML(action.toast)}</p></div><pre class="draft-output">${escapeHTML(task.result.text)}</pre><div class="dialog-actions"><button class="button secondary" id="export-draft">Save .txt</button><button class="button primary" id="copy-draft">Copy</button></div>` : `<label class="field-label" for="draft-editor">${escapeHTML(action.draftLabel)}</label><textarea id="draft-editor" rows="10" maxlength="20000">${escapeHTML(task.draft)}</textarea><div class="review-tools"><button class="text-button" id="copy-draft">Copy</button><button class="text-button" id="export-draft">Save .txt</button></div><p class="prototype-note">Demo action · nothing is sent or changed in another app.</p><div class="notice error" id="review-error" role="alert" hidden></div><div class="dialog-actions"><button class="text-button" id="dismiss-task">Dismiss</button><button class="button primary" id="approve-task">${escapeHTML(action.label)} ↗</button></div>`}`;
  }
  if (!$('#review-dialog').open) $('#review-dialog').showModal();
}
$('#start-recording').addEventListener('click', () => void startRecording());
$('#demo-workflow').addEventListener('click', () => void demoWorkflow());
$('#stop-recording').addEventListener('click', () => void stopRecording());
$('#hide-window').addEventListener('click', () => bridge.hidePanel());
$('#new-meeting').addEventListener('click', () => newMeeting());
$('#live-meeting').addEventListener('click', () => { if (recordingId) selectMeeting(recordingId); });
$('#meeting-list').addEventListener('click', (event) => { const button = event.target.closest('[data-meeting-id]'); if (button) selectMeeting(button.dataset.meetingId); });
document.querySelector('.tabs').addEventListener('click', (event) => { const button = event.target.closest('[data-tab]'); if (button) switchTab(button.dataset.tab); });
document.addEventListener('click', (event) => { if (event.target.closest('.close-dialog')) event.target.closest('dialog').close(); });
$('#settings-button').addEventListener('click', openSettings);
$('#backend-connection-form').addEventListener('submit', (event) => { event.preventDefault(); void changeBackend(); });
$('#disconnect-backend').addEventListener('click', () => void changeBackend(true));
$('#connect-google').addEventListener('click', () => void changeGoogleConnection('connect'));
$('#cancel-google').addEventListener('click', () => void changeGoogleConnection('cancel'));
$('#disconnect-google').addEventListener('click', () => void changeGoogleConnection('disconnect'));
$('#config-banner').addEventListener('click', (event) => { if (event.target.closest('button')) openSettings(); });
$('#test-audio').addEventListener('click', () => void testAudio());
$('#audio-source').addEventListener('change', renderAudioTest);
$('#settings-dialog').addEventListener('close', () => cancelAudioTest('Audio test stopped. No audio was saved or uploaded.'));
$('#transcript-editor').addEventListener('input', () => { const meeting = selectedMeeting(); meeting.transcript = $('#transcript-editor').value; touch(meeting); persist(); updateUI(); });
$('#retry-transcription').addEventListener('click', () => {
  const session = selectedSession(); if (!session || session.queueRunning || audioTest || !config.aiConfigured) return;
  for (const chunk of session.chunks) if (chunk.status === 'error') chunk.status = 'queued';
  meetingErrors.delete(session.id); $('#capture-error').hidden = true; void drainQueue(session);
});
$('#save-transcript').addEventListener('click', async () => {
  const meeting = selectedMeeting();
  try { if ((await bridge.saveText({ text: meeting.transcript, suggestedName: `pip-${meeting.title}.txt` })).saved) toast('Transcript saved.'); }
  catch (error) { showError(cleanError(error)); }
});
$('#save-audio').addEventListener('click', async () => {
  const meeting = selectedMeeting(); const session = selectedSession();
  if (!session?.chunks.length || (meeting.id === recordingId && isCapturing())) return;
  $('#save-audio').disabled = true;
  try {
    if ((await bridge.saveAudio({ audio: concatenateWavChunks(session.chunks.map((chunk) => chunk.audio)), suggestedName: `pip-${meeting.title}.wav` })).saved) { session.audioSaved = true; toast('Audio saved.'); }
  } catch (error) { showError(cleanError(error)); }
  finally { updateUI(); }
});
$('#find-tasks').addEventListener('click', () => {
  if (selectedSession()?.chunks.some((chunk) => chunk.status === 'error')) { showError('Retry the missing transcript segments first.'); return; }
  queueAnalysis(selectedMeeting(), { force: true, mode: $('#summary-mode').value });
});
$('#task-list').addEventListener('click', (event) => { const button = event.target.closest('[data-task-id]'); if (button) openReview(button.dataset.taskId); });
$('#review-content').addEventListener('input', (event) => { if (event.target.id === 'draft-editor' || event.target.dataset.googleField) saveReviewEdits(); });
$('#review-content').addEventListener('click', async (event) => {
  const button = event.target.closest('button'); if (!button || button.disabled) return;
  const { meeting, task } = reviewTask(); if (!task) return;
  const index = meeting.analysis.tasks.indexOf(task);
  if (button.dataset.googleConnection) { void changeGoogleConnection(button.dataset.googleConnection); return; }
  if (button.id === 'execute-google' || button.id === 'check-calendar') { await executeGoogleAction({ checkCalendar: button.id === 'check-calendar' }); return; }
  if (button.id === 'use-google-account' || button.id === 'use-current-timezone') {
    if (googleExecuting || ['sending', 'delivery_unknown', 'completed'].includes(task.googleAction?.state)) return;
    saveReviewEdits();
    if (button.id === 'use-google-account') task.googleAction.form.accountEmail = googleStatus.email;
    else task.googleAction.form.timeZone = systemTimeZone();
    touch(meeting); persist(); openReview(task.id); return;
  }
  if (button.id === 'approve-task' && !isGoogleTask(task)) {
    try {
      const editable = task.status === 'completed' && task.result?.kind !== 'simulated-action' ? { ...task, status: 'suggested' } : task;
      meeting.analysis.tasks[index] = simulateApprovedTask(approveTask(editable, $('#draft-editor').value));
      touch(meeting); persist(); renderAll(); openReview(task.id); toast(getTaskAction(task).toast);
    } catch (error) { $('#review-error').textContent = cleanError(error); $('#review-error').hidden = false; }
  } else if (button.id === 'dismiss-task') {
    if (googleExecuting || ['sending', 'delivery_unknown'].includes(task.googleAction?.state)) return;
    meeting.analysis.tasks[index] = dismissTask({ ...task, status: 'suggested' }); touch(meeting); persist(); renderAll(); $('#review-dialog').close();
  } else if (button.id === 'export-draft') {
    try { if ((await bridge.saveText({ text: isGoogleTask(task) && task.result?.kind !== 'simulated-action' ? googleDraftText(task) : $('#draft-editor')?.value ?? task.result.text, suggestedName: `pip-${task.type}.txt` })).saved) toast('Draft saved.'); }
    catch (error) { toast(cleanError(error)); }
  } else if (button.id === 'copy-draft') {
    try { await navigator.clipboard.writeText(isGoogleTask(task) && task.result?.kind !== 'simulated-action' ? googleDraftText(task) : $('#draft-editor')?.value ?? task.result.text); toast('Copied.'); }
    catch { toast('Clipboard unavailable. Use Save .txt.'); }
  }
});
$('#review-dialog').addEventListener('close', () => { if ($('#review-dialog').open) return; saveReviewEdits(); currentReview = null; });
bridge?.onRecordingCommand?.((action) => {
  if (action === 'start') void startRecording();
  else if (action === 'stop') void stopRecording();
});
bridge?.onDemoWorkflow?.(() => void demoWorkflow());
bridge?.onSuspend(() => {
  cancelAudioTest('Audio test stopped because the computer is sleeping.');
  if (phase === 'recording') { showWarning('Recording stopped because the computer is sleeping.'); void stopRecording(); }
});
window.addEventListener('beforeunload', () => {
  cancelAudioTest('Audio test stopped.');
  if (audioTest?.capture) void audioTest.capture.cleanup().catch(() => {});
  persist(); if (capture) void capture.stop();
});
try { await refreshGoogleStatus({ review: false }); await bridge.panelReady?.(); }
catch (error) { showError(cleanError(error)); }
window.addEventListener('focus', () => { if (!googleExecuting) void refreshGoogleStatus(); });
persist(); renderAll(); switchTab(activeTab);
