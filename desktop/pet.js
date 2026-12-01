const bridge = window.pipDesktop;
const pet = document.querySelector('#pet');
const record = document.querySelector('#record');
const demo = document.querySelector('#demo-workflow');
const statusLabel = document.querySelector('#pet-status');
let status = { recording: false, phase: 'idle', transcribing: false, pendingCount: 0 };
let commandPending = '';
let commandError = '';
let drag;
let suppressClick = false;
let moveQueue = Promise.resolve();

pet.addEventListener('pointerdown', async (event) => {
  if (event.button !== 0) return;
  const gesture = { pointerId: event.pointerId, screenX: event.screenX, screenY: event.screenY, latestX: event.screenX, latestY: event.screenY, moved: false };
  drag = gesture;
  suppressClick = false;
  pet.setPointerCapture(event.pointerId);
  try { const position = await bridge.getPetPosition(); if (drag === gesture) gesture.position = position; }
  catch { drag = null; }
});
pet.addEventListener('pointermove', (event) => {
  if (!drag || drag.pointerId !== event.pointerId) return;
  const dx = event.screenX - drag.screenX;
  const dy = event.screenY - drag.screenY;
  if (Math.hypot(dx, dy) > 4) drag.moved = true;
  if (drag.moved && drag.position) {
    const target = { x: drag.position.x + dx, y: drag.position.y + dy };
    moveQueue = moveQueue.then(() => bridge.movePet(target)).catch(() => {});
  }
});
pet.addEventListener('pointerup', () => { suppressClick = Boolean(drag?.moved); drag = null; });
pet.addEventListener('pointercancel', () => { suppressClick = true; drag = null; });
pet.addEventListener('click', (event) => {
  if (suppressClick && event.detail !== 0) { suppressClick = false; return; }
  suppressClick = false;
  bridge.openPanel();
});
pet.addEventListener('keydown', async (event) => {
  const step = event.shiftKey ? 40 : 12;
  const offset = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[event.key];
  if (!offset) return;
  event.preventDefault();
  const current = await bridge.getPetPosition();
  await bridge.movePet({ x: current.x + offset[0], y: current.y + offset[1] });
});
function renderStatus() {
  const preparing = status.phase === 'preparing' || commandPending === 'start';
  const stopping = status.phase === 'stopping' || commandPending === 'stop';
  const activeRecording = status.recording && status.phase === 'recording';
  const waitingForTranscript = status.transcribing && !activeRecording;
  const importing = status.importingTranscript || commandPending === 'demo';
  const busy = preparing || stopping || waitingForTranscript || status.audioTesting || importing || status.connectingBackend;
  record.textContent = status.connectingBackend ? 'Connecting…' : preparing ? 'Starting…' : stopping ? 'Stopping…' : status.audioTesting ? 'Testing audio…' : waitingForTranscript ? 'Transcribing…' : status.recording ? 'Stop recording' : 'Start recording';
  record.disabled = Boolean(busy);
  demo.disabled = Boolean(busy || status.recording || status.transcribing);
  demo.textContent = importing ? 'Opening transcript…' : 'Demo the workflow';
  record.dataset.recording = String(status.recording);
  statusLabel.textContent = commandError || (status.connectingBackend ? 'Connecting to Pip backend' : preparing ? 'Preparing microphone and audio' : stopping ? 'Finishing recording' : status.audioTesting ? 'Audio test in progress' : importing ? 'Choose a transcript to try the workflow' : status.recording ? 'Recording · click Pip for notes' : status.transcribing ? 'Preparing transcript' : status.pendingCount ? `${status.pendingCount} ${status.pendingCount === 1 ? 'task' : 'tasks'} to review` : status.hasUnsavedAudio ? 'Recording ready to review' : 'Click Pip to open notes');
  statusLabel.classList.toggle('error', Boolean(commandError));
  document.querySelector('#recording-light').hidden = !status.recording;
  pet.setAttribute('aria-label', `${status.recording ? 'Recording in progress. ' : ''}Open Pip notes. Drag to move; arrow keys also move Pip.`);
  const badge = document.querySelector('#badge');
  badge.textContent = status.pendingCount || '';
  badge.hidden = !status.pendingCount || status.recording;
}

record.addEventListener('click', async (event) => {
  event.stopPropagation();
  if (record.disabled || commandPending) return;
  const action = status.recording ? 'stop' : 'start';
  commandPending = action;
  commandError = '';
  renderStatus();
  try { await bridge.recordingCommand(action); }
  catch { commandError = `Could not ${action}. Open Pip to retry.`; }
  finally { commandPending = ''; renderStatus(); }
});

demo.addEventListener('click', async (event) => {
  event.stopPropagation();
  if (demo.disabled || commandPending) return;
  commandPending = 'demo';
  commandError = '';
  renderStatus();
  try { await bridge.demoWorkflow(); }
  catch { commandError = 'Could not open demo. Open Pip to retry.'; }
  finally { commandPending = ''; renderStatus(); }
});

bridge.onStatus((value) => {
  status = value;
  if (value.phase === 'preparing' || value.recording || value.importingTranscript) commandError = '';
  renderStatus();
});
renderStatus();
