const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel) => (value) => ipcRenderer.invoke(channel, value);
function subscribe(channel, callback) {
  if (typeof callback !== 'function') throw new TypeError('A callback is required.');
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('pipDesktop', Object.freeze({
  getConfig: invoke('pip:get-config'),
  connectBackend: invoke('pip:connect-backend'),
  disconnectBackend: invoke('pip:disconnect-backend'),
  getGoogleStatus: invoke('pip:google-status'),
  connectGoogle: invoke('pip:google-connect'),
  cancelGoogleConnect: invoke('pip:google-cancel-connect'),
  disconnectGoogle: invoke('pip:google-disconnect'),
  sendGoogleEmail: invoke('pip:google-send-email'),
  addGoogleCalendarEvent: invoke('pip:google-add-calendar-event'),
  openPanel: invoke('pip:open-panel'),
  hidePanel: invoke('pip:hide-panel'),
  quit: invoke('pip:quit'),
  getPetPosition: invoke('pip:pet-position'),
  movePet: invoke('pip:move-pet'),
  setStatus: invoke('pip:set-status'),
  panelReady: invoke('pip:panel-ready'),
  recordingCommand: invoke('pip:recording-command'),
  demoWorkflow: invoke('pip:demo-workflow'),
  importTranscript: invoke('pip:import-transcript'),
  requestMicrophone: invoke('pip:microphone'),
  beginSystemCapture: invoke('pip:begin-system-capture'),
  getSystemCaptureError: invoke('pip:system-capture-error'),
  transcribe: invoke('pip:transcribe'),
  analyze: invoke('pip:analyze'),
  saveText: invoke('pip:save-text'),
  saveAudio: invoke('pip:save-audio'),
  onStatus: (callback) => subscribe('pip:status', callback),
  onRecordingCommand: (callback) => subscribe('pip:recording-command', callback),
  onDemoWorkflow: (callback) => subscribe('pip:demo-workflow', callback),
  onSuspend: (callback) => subscribe('pip:suspend', callback),
}));
