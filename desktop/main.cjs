const { app, BrowserWindow, desktopCapturer, dialog, ipcMain, Menu, nativeImage, powerMonitor, safeStorage, screen, session, shell, systemPreferences, Tray } = require('electron');
const { readFile, writeFile, mkdir, rename, rm } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const PET_FILE = path.join(__dirname, 'pet.html');
const PANEL_FILE = path.join(__dirname, 'meeting.html');
const PET_URL = pathToFileURL(PET_FILE).href;
const PANEL_URL = pathToFileURL(PANEL_FILE).href;
const PET_SIZE = { width: 300, height: 190 };
const DEFAULT_BACKEND_URL = 'https://tcfmjrlfhjbvczycoyxu.supabase.co/functions/v1/pip-api';
let petWindow;
let panelWindow;
let tray;
let quitApproved = false;
let quitDialogOpen = false;
let captureGrantUntil = 0;
let systemCaptureError = '';
let microphoneGrantUntil = 0;
let recordingStatus = { recording: false, phase: 'idle', audioTesting: false, pendingCount: 0, transcribing: false, hasUnsavedAudio: false, importingTranscript: false, connectingBackend: false };
let panelReady = false;
let recordingCommandPending = false;
let demoCommandPending = false;
let transcriptImportActive = false;
let activeTranscriptions = 0;
let analysisRunning = false;
let backendConnection = { baseUrl: 'https://tcfmjrlfhjbvczycoyxu.supabase.co/functions/v1/pip-api', accessCode: '' };
let backendDetails = { aiConfigured: false, analysisModel: 'gpt-4o-mini', transcriptionModel: 'gpt-transcribe' };
let backendConnected = false;
let backendError = '';
let backendConnectionMutation = false;
let backendAuthMode = 'google';
let backendAuth = 'none';
let backendEmail = null;
let backendGeneration = 0;
let backendConfigSequence = 0;
let googleServicePromise;
let googleOperation = '';

app.setName('Pip');
if (process.env.PIP_TEST_USER_DATA) app.setPath('userData', path.resolve(process.env.PIP_TEST_USER_DATA));

const safeError = (error, extraSecret = '') => {
  let message = typeof error?.message === 'string' ? error.message : 'The operation could not be completed.';
  for (const secret of [backendConnection.accessCode, extraSecret]) if (secret) message = message.split(secret).join('[redacted]');
  return new Error(message);
};

function loadBackendModule() { return import('./backend-client.mjs'); }
function loadGoogleModules() { return Promise.all([import('./google-service.mjs'), import('./google-store.mjs')]); }
const GOOGLE_ERRORS = Object.freeze({
  not_configured: 'Google connection is not configured in this build. Ask the project owner to add its public Google client ID.',
  storage_unavailable: 'Google credentials could not be opened or saved securely. Unlock your system keychain and try again.',
  not_connected: 'Connect your Google account in Settings first.',
  account_changed: 'Your Google account changed. Review this action again before continuing.',
  busy: 'Another Google operation is still in progress. Please wait or cancel the connection in Settings.',
  oauth_cancelled: 'Google connection was cancelled.',
  oauth_timeout: 'Google connection timed out. Try connecting again.',
  oauth_denied: 'Google access was not granted. Connect again when you are ready.',
  oauth_failed: 'Google connection could not be completed. Try connecting again.',
  oauth_client_secret_required: 'This Pip build is missing its Google desktop client configuration. Ask the project owner to update Pip.',
  permissions_missing: 'Google did not grant the required access. Reconnect and approve Gmail and Calendar access.',
  reconnect_required: 'Your Google connection expired or was revoked. Reconnect in Settings.',
  invalid_request: 'Review the recipients, message, or meeting details before continuing.',
  request_conflict: 'This action has already been submitted with different details. Review its result before trying again.',
  delivery_unknown: 'Gmail may have sent this email, but Pip could not confirm it. Check Sent mail before sending anything again.',
  calendar_unknown: 'Google Calendar may have created this event, but Pip could not confirm it. Check your calendar before adding it again.',
  google_unavailable: 'Google could not complete this request. Check your connection and try again.',
  google_rate_limited: 'Google temporarily limited requests. Please wait and try again.',
  google_rejected: 'Google rejected this request. Review its details and your account access.',
  journal_full: 'Pip has reached its saved Google action limit. Existing delivery records have been kept.',
});
function googleFailure(error) {
  const code = Object.hasOwn(GOOGLE_ERRORS, error?.code) ? error.code : 'google_unavailable';
  return { ok: false, error: { code, message: GOOGLE_ERRORS[code] } };
}
function googleStatusSnapshot(status) {
  return {
    configured: status?.configured === true,
    connected: status?.connected === true,
    connecting: status?.connecting === true,
    email: typeof status?.email === 'string' && status.email.length <= 320 ? status.email : null,
    capabilities: { sendEmail: status?.capabilities?.sendEmail === true, addCalendarEvent: status?.capabilities?.addCalendarEvent === true },
  };
}
async function googleService() {
  if (!googleServicePromise) {
    googleServicePromise = (async () => {
      let clientId = '';
      let clientSecret;
      const validSecret = (value) => typeof value === 'string' && value.length >= 1 && value.length <= 512 && !/[\s\p{Cc}]/u.test(value);
      try {
        const raw = await readFile(path.join(__dirname, 'google-config.json'), 'utf8');
        if (Buffer.byteLength(raw, 'utf8') > 16384) throw new Error();
        const config = JSON.parse(raw);
        if (typeof config?.clientId !== 'string' || (config.clientId !== '' && !/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/u.test(config.clientId))) throw new Error();
        clientId = config.clientId;
        if (Object.hasOwn(config, 'clientSecret')) {
          if (!validSecret(config.clientSecret)) throw Object.assign(new Error(), { code: 'oauth_client_secret_required' });
          clientSecret = config.clientSecret;
        }
      } catch (error) { if (error?.code !== 'ENOENT') throw Object.assign(new Error(), { code: error?.code === 'oauth_client_secret_required' ? error.code : 'not_configured' }); }
      if (!app.isPackaged) {
        try {
          const raw = await readFile(path.join(__dirname, '.google-client.json'), 'utf8');
          if (Buffer.byteLength(raw, 'utf8') > 16384) throw new Error();
          const hidden = JSON.parse(raw);
          if (!hidden || typeof hidden !== 'object' || Array.isArray(hidden) || Object.keys(hidden).some((key) => !['clientId', 'clientSecret'].includes(key)) || !clientId || hidden.clientId !== clientId || !validSecret(hidden.clientSecret)) throw new Error();
          clientSecret = hidden.clientSecret;
        } catch (error) { if (error?.code !== 'ENOENT') throw Object.assign(new Error(), { code: 'oauth_client_secret_required' }); }
      }
      const [{ createGoogleService }, { createGoogleStore }] = await loadGoogleModules();
      const storage = createGoogleStore({ filePath: path.join(app.getPath('userData'), 'google-connection.json'), safeStorage });
      return createGoogleService({ clientId, ...(clientSecret ? { clientSecret } : {}), storage, openExternal: async (value) => {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.hostname !== 'accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth' || url.port || url.username || url.password || url.hash) throw Object.assign(new Error(), { code: 'oauth_failed' });
        await shell.openExternal(url.href);
      } });
    })();
    googleServicePromise.catch(() => { googleServicePromise = undefined; });
  }
  return googleServicePromise;
}
async function googleStatusAction(method) {
  if (method === 'cancelConnect' && googleOperation && googleOperation !== 'connect') throw new Error(GOOGLE_ERRORS.busy);
  try { return googleStatusSnapshot(await (await googleService())[method]()); }
  catch (error) { throw new Error(googleFailure(error).error.message); }
}
async function runGoogleOperation(method, value, execution = false) {
  const changesAccount = ['connect', 'disconnect'].includes(method);
  if (googleOperation || quitApproved || quitDialogOpen || (changesAccount && backendMutationBlocked())) {
    const failure = googleFailure({ code: 'busy' });
    if (execution) return failure;
    throw new Error(failure.error.message);
  }
  googleOperation = method;
  if (changesAccount) { backendAuthMode = 'google'; invalidateBackend(); }
  try {
    if (changesAccount) await saveBackendAuthMode('google');
    const result = await (await googleService())[method](value);
    if (!execution) return googleStatusSnapshot(result);
    if (!result || result.ok !== true || result.status !== 'completed' || typeof result.requestId !== 'string' || typeof result.providerId !== 'string' || typeof result.accountEmail !== 'string') throw new Error();
    const output = { ok: true, status: 'completed', requestId: result.requestId, providerId: result.providerId, accountEmail: result.accountEmail };
    if (typeof result.url === 'string') {
      try {
        const url = new URL(result.url);
        if (url.protocol === 'https:' && !url.username && !url.password && !url.port && (url.hostname === 'calendar.google.com' || (url.hostname === 'www.google.com' && url.pathname.startsWith('/calendar/')) || url.hostname === 'mail.google.com')) output.url = url.href;
      } catch { /* Ignore an unexpected provider link. */ }
    }
    return output;
  } catch (error) {
    const failure = googleFailure(execution && !Object.hasOwn(GOOGLE_ERRORS, error?.code)
      ? { code: method === 'sendEmail' ? 'delivery_unknown' : 'calendar_unknown' } : error);
    if (execution) return failure;
    throw new Error(failure.error.message);
  } finally { googleOperation = ''; }
}
const connectionPath = () => path.join(app.getPath('userData'), 'backend-connection.json');
const authModePath = () => path.join(app.getPath('userData'), 'backend-auth.json');
function invalidateBackend() { backendGeneration += 1; backendConnected = false; backendAuth = 'none'; backendEmail = null; backendError = ''; }
async function loadBackendAuthMode() {
  backendAuthMode = 'google';
  try {
    const raw = await readFile(authModePath(), 'utf8');
    if (raw.length > 1024) return;
    const saved = JSON.parse(raw);
    if (saved?.authMode === 'code') backendAuthMode = 'code';
  } catch { /* Missing or damaged preferences always use Google, never a saved code. */ }
}
async function saveBackendAuthMode(authMode) {
  const destination = authModePath();
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify({ authMode }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temporary, destination);
  } catch { throw Object.assign(new Error('Pip could not save the sign-in preference. Check that its application data folder is writable.'), { code: 'storage_unavailable' }); }
  finally { await rm(temporary, { force: true }).catch(() => {}); }
}
function ensureSecureStorage() {
  if (!safeStorage?.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    throw new Error('Secure credential storage is unavailable. Unlock your system keychain or password manager, then reconnect Pip.');
  }
}

async function loadBackendConnection() {
  try {
    const raw = await readFile(connectionPath(), 'utf8');
    if (raw.length > 16384) throw new Error('Invalid saved connection.');
    const saved = JSON.parse(raw);
    if (!saved || saved.version !== 1 || typeof saved.baseUrl !== 'string' || typeof saved.accessCodeCiphertext !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/u.test(saved.accessCodeCiphertext) || saved.accessCodeCiphertext.length > 4096) throw new Error('Invalid saved connection.');
    ensureSecureStorage();
    const accessCode = safeStorage.decryptString(Buffer.from(saved.accessCodeCiphertext, 'base64'));
    const { normalizeBackendConnection } = await loadBackendModule();
    const connection = normalizeBackendConnection({ baseUrl: saved.baseUrl, accessCode });
    if (!connection.accessCode) throw new Error('Invalid saved connection.');
    backendConnection = connection;
    backendError = '';
  } catch (error) {
    if (error?.code !== 'ENOENT') backendError = 'The saved backend connection could not be opened. Unlock your system keychain and reconnect in Settings.';
  }
}

async function saveBackendConnection(connection) {
  ensureSecureStorage();
  let encrypted;
  try { encrypted = safeStorage.encryptString(connection.accessCode).toString('base64'); }
  catch { throw new Error('The backend access code could not be encrypted. Unlock your system keychain and reconnect.'); }
  const destination = connectionPath();
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify({ version: 1, baseUrl: connection.baseUrl, accessCodeCiphertext: encrypted }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temporary, destination);
  } catch {
    throw new Error('Pip could not save the backend connection. Check that its application data folder is writable and try again.');
  } finally { await rm(temporary, { force: true }).catch(() => {}); }
}

function backendMutationBlocked() {
  return backendConnectionMutation || googleOperation || recordingCommandPending || demoCommandPending || transcriptImportActive || recordingStatus.recording || recordingStatus.transcribing || recordingStatus.audioTesting || recordingStatus.importingTranscript || activeTranscriptions || analysisRunning;
}
function backendAuthChanging() { return backendConnectionMutation || recordingStatus.connectingBackend || ['connect', 'disconnect'].includes(googleOperation); }

async function backendClient(connection) {
  const { createBackendClient } = await loadBackendModule();
  return createBackendClient(connection);
}
async function backendContext() {
  const generation = backendGeneration;
  const changed = () => generation !== backendGeneration || ['connect', 'disconnect'].includes(googleOperation);
  const stale = () => new Error('Your AI sign-in changed. Review the connected account and try again.');
  if (changed()) return null;
  if (backendAuthMode === 'code') {
    const connection = backendConnection;
    if (!connection.accessCode) return null;
    return { auth: 'code', email: null, url: connection.baseUrl, client: await backendClient(connection), check: async () => { if (changed() || backendAuthMode !== 'code' || backendConnection !== connection) throw stale(); } };
  }
  let service; let status;
  try { service = await googleService(); status = await service.getStatus(); }
  catch (error) { throw new Error(googleFailure(error).error.message); }
  if (changed()) throw stale();
  if (!status.connected || !status.email) return null;
  const email = status.email;
  const check = async () => {
    if (changed() || backendAuthMode !== 'google') throw stale();
    let current;
    try { current = await service.getStatus(); }
    catch (error) { throw new Error(googleFailure(error).error.message); }
    if (changed() || !current.connected || current.email !== email) throw stale();
  };
  const client = await backendClient({ baseUrl: DEFAULT_BACKEND_URL, credentialProvider: async () => {
    await check();
    const credential = await service.getBackendCredential();
    await check();
    if (credential.accountEmail !== email) throw stale();
    return credential;
  } });
  return { auth: 'google', email, url: DEFAULT_BACKEND_URL, client, check };
}
async function runBackendRequest(method, value) {
  const context = await backendContext();
  if (!context) throw new Error('Sign in to Google in Settings before using Pip AI.');
  await context.check();
  const result = await context.client[method](value);
  await context.check();
  return result;
}

function senderIs(event, role = 'either') {
  if (role === 'either') return senderIs(event, 'panel') || senderIs(event, 'pet');
  const win = role === 'panel' ? panelWindow : petWindow;
  return Boolean(win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame && event.senderFrame.url === (role === 'panel' ? PANEL_URL : PET_URL));
}

function handle(channel, role, action) {
  ipcMain.handle(channel, async (event, value) => {
    if (!senderIs(event, role)) throw new Error('This action is only available inside Pip.');
    try { return await action(value, event); }
    catch (error) { throw safeError(error); }
  });
}

function permissionStatus(type) {
  if (!['darwin', 'win32'].includes(process.platform)) return 'unknown';
  try { return systemPreferences.getMediaAccessStatus(type); }
  catch { return 'unknown'; }
}

function configSnapshot() {
  return {
    aiConfigured: backendConnected && backendDetails.aiConfigured,
    transcriptionModel: backendDetails.transcriptionModel,
    analysisModel: backendDetails.analysisModel,
    backendUrl: backendAuthMode === 'code' ? backendConnection.baseUrl : DEFAULT_BACKEND_URL,
    backendAuth,
    backendEmail,
    backendConnected,
    backendSaved: Boolean(backendConnection.accessCode),
    backendError,
    platform: process.platform,
    packaged: app.isPackaged,
    version: app.getVersion(),
    permissions: { microphone: permissionStatus('microphone'), screen: permissionStatus('screen'), systemAudio: 'check-input-meter' },
  };
}

async function getConfig() {
  const generation = backendGeneration;
  const sequence = ++backendConfigSequence;
  if (backendConnectionMutation || ['connect', 'disconnect'].includes(googleOperation)) return configSnapshot();
  try {
    const context = await backendContext();
    if (generation !== backendGeneration || sequence !== backendConfigSequence) return configSnapshot();
    backendAuth = context?.auth || 'none'; backendEmail = context?.email || null;
    if (!context) { backendConnected = false; backendError = ''; return configSnapshot(); }
    const details = await context.client.getConfig();
    await context.check();
    if (generation === backendGeneration && sequence === backendConfigSequence) { backendDetails = details; backendConnected = true; backendError = ''; }
  } catch (error) {
    if (generation === backendGeneration && sequence === backendConfigSequence) { backendConnected = false; backendError = safeError(error).message; }
  }
  return configSnapshot();
}

function setBackendMutation(active) {
  backendConnectionMutation = active;
  recordingStatus = { ...recordingStatus, connectingBackend: active };
  broadcastStatus();
}

function clampPosition(x, y) {
  const area = screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) }).workArea;
  return {
    x: Math.max(area.x, Math.min(Math.round(x), area.x + area.width - PET_SIZE.width)),
    y: Math.max(area.y, Math.min(Math.round(y), area.y + area.height - PET_SIZE.height)),
  };
}

function broadcastStatus() {
  for (const win of [petWindow, panelWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send('pip:status', recordingStatus);
  }
  if (tray) {
    tray.setToolTip(recordingStatus.recording ? 'Pip — meeting recording in progress' : 'Pip — your meeting companion');
    if (process.platform === 'darwin') tray.setTitle(recordingStatus.recording ? '●' : '');
  }
}

function secureWindow(win, expectedURL) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => { if (url !== expectedURL) event.preventDefault(); });
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());
  win.webContents.on('did-finish-load', broadcastStatus);
}

function createWindows() {
  const area = screen.getPrimaryDisplay().workArea;
  const sharedPreferences = { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: false };
  petWindow = new BrowserWindow({
    ...PET_SIZE,
    x: area.x + area.width - PET_SIZE.width - 28,
    y: area.y + area.height - PET_SIZE.height - 26,
    transparent: true, frame: false, backgroundColor: '#00000000', hasShadow: false,
    alwaysOnTop: true, resizable: false, minimizable: false, maximizable: false,
    fullscreenable: false, skipTaskbar: true, show: false,
    webPreferences: sharedPreferences,
  });
  petWindow.setAlwaysOnTop(true, 'floating');
  if (process.platform === 'darwin') petWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  secureWindow(petWindow, PET_URL);
  petWindow.once('ready-to-show', () => petWindow.show());
  petWindow.on('close', (event) => { if (!quitApproved) { event.preventDefault(); requestQuit(); } });
  petWindow.loadFile(PET_FILE);

  panelWindow = new BrowserWindow({
    width: 920, height: 790, minWidth: 720, minHeight: 600, show: false,
    backgroundColor: '#fafbf7', title: 'Pip · Meeting companion',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: sharedPreferences,
  });
  secureWindow(panelWindow, PANEL_URL);
  panelWindow.webContents.on('did-start-loading', () => { panelReady = false; recordingCommandPending = false; demoCommandPending = false; });
  panelWindow.on('close', (event) => { if (!quitApproved) { event.preventDefault(); panelWindow.hide(); } });
  panelWindow.webContents.on('render-process-gone', () => {
    panelReady = false; recordingCommandPending = false; demoCommandPending = false;
    recordingStatus = { ...recordingStatus, recording: false, phase: 'idle', audioTesting: false, transcribing: false, importingTranscript: false, connectingBackend: backendConnectionMutation };
    captureGrantUntil = 0; microphoneGrantUntil = 0;
    broadcastStatus();
  });
  panelWindow.loadFile(PANEL_FILE);
}

function openPanel() {
  if (!panelWindow || panelWindow.isDestroyed()) return;
  if (panelWindow.isMinimized()) panelWindow.restore();
  panelWindow.show(); panelWindow.focus();
}

async function requestQuit() {
  if (quitDialogOpen) return;
  if (googleOperation) {
    quitDialogOpen = true;
    openPanel();
    try {
      await dialog.showMessageBox(panelWindow || petWindow, {
        type: 'info', title: 'Google operation in progress',
        message: googleOperation === 'connect' ? 'Finish or cancel your Google connection in Settings first.' : 'Wait for your Google action to finish before quitting Pip.',
        detail: 'Pip is keeping its delivery record up to date so this action is not accidentally repeated.',
        buttons: ['Keep Pip open'], defaultId: 0, cancelId: 0,
      });
    } finally { quitDialogOpen = false; }
    return;
  }
  if (recordingStatus.recording || recordingStatus.transcribing || recordingStatus.hasUnsavedAudio || activeTranscriptions) {
    quitDialogOpen = true;
    openPanel();
    const result = await dialog.showMessageBox(panelWindow || petWindow, {
      type: 'question', title: 'Finish this meeting first?',
      message: recordingStatus.recording || recordingStatus.transcribing || activeTranscriptions ? 'A recording or transcription is still in progress.' : 'Your meeting audio has not been exported.',
      detail: 'Keep Pip open to finish and save it. Quitting stops capture and may lose audio that has not been exported.',
      buttons: ['Keep Pip open', 'Quit Pip'], defaultId: 0, cancelId: 0,
    });
    quitDialogOpen = false;
    if (result.response !== 1) { openPanel(); return; }
  }
  quitApproved = true;
  app.quit();
}

function configurePermissions() {
  const isPanel = (contents) => panelWindow && !panelWindow.isDestroyed() && contents === panelWindow.webContents && contents.getURL() === PANEL_URL;
  const canUseMedia = (permission, details = {}) => {
    if (permission === 'clipboard-sanitized-write') return true;
    if (permission === 'display-capture') return Date.now() < captureGrantUntil;
    if (permission === 'media') {
      if (details.mediaTypes?.some((type) => type !== 'audio')) return false;
      if (details.mediaType && !['audio', 'unknown'].includes(details.mediaType)) return false;
      return Date.now() < microphoneGrantUntil;
    }
    return false;
  };
  session.defaultSession.setPermissionCheckHandler((contents, permission, origin, details) => isPanel(contents) && canUseMedia(permission, details));
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(Boolean(isPanel(contents) && (!details.requestingUrl || details.requestingUrl === PANEL_URL) && canUseMedia(permission, details)));
  });
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    const authorized = request.frame && panelWindow && !panelWindow.isDestroyed() && request.frame === panelWindow.webContents.mainFrame && request.frame.url === PANEL_URL && request.audioRequested && Date.now() < captureGrantUntil;
    captureGrantUntil = 0;
    if (!authorized) {
      systemCaptureError = 'The system-audio request expired or did not come from the meeting window. Try starting again.';
      callback(null); return;
    }
    try {
      if (process.platform === 'darwin') {
        // CoreAudio loopback is independent of the required video source.
        // Use Pip's own frame instead of enumerating/capturing the desktop;
        // only audio is processed, and the renderer disables this video track.
        callback({ video: request.frame, audio: 'loopback' });
        return;
      }
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false });
      if (!sources.length) {
        systemCaptureError = `No display source was returned (screen permission: ${permissionStatus('screen')}). Check the screen-recording permission for Pip, then fully quit and reopen Pip.`;
        callback(null); return;
      }
      // Chromium requires a display source for loopback capture. The renderer
      // uses only audio; screen frames are never recorded, stored or uploaded.
      callback({ video: sources[0], audio: 'loopback' });
    } catch (error) {
      // Electron turns callback(null) into a generic capture-constraints error.
      // Preserve the actual failure for the meeting window, without source names.
      systemCaptureError = `Display source lookup failed (screen permission: ${permissionStatus('screen')}): ${safeError(error).message}`;
      callback(null);
    }
  }, { useSystemPicker: false });
}

function audioBytes(audio, maximum = 25 * 1024 * 1024) {
  if (!(audio instanceof ArrayBuffer) || audio.byteLength < 44 || audio.byteLength > maximum) throw new Error('The audio data is missing or too large.');
  const bytes = Buffer.from(audio);
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Pip expects a WAV recording.');
  return bytes;
}

function safeName(value, fallback, extension) {
  if (typeof value !== 'string') return fallback;
  const name = path.basename(value).replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').slice(0, 120);
  return !name ? fallback : name.endsWith(extension) ? name : `${name}${extension}`;
}

function registerIPC() {
  handle('pip:google-status', 'panel', () => googleStatusAction('getStatus'));
  handle('pip:google-connect', 'panel', () => runGoogleOperation('connect'));
  handle('pip:google-cancel-connect', 'panel', () => googleStatusAction('cancelConnect'));
  handle('pip:google-disconnect', 'panel', () => runGoogleOperation('disconnect'));
  handle('pip:google-send-email', 'panel', (value) => runGoogleOperation('sendEmail', value, true));
  handle('pip:google-add-calendar-event', 'panel', (value) => runGoogleOperation('addCalendarEvent', value, true));
  handle('pip:get-config', 'either', getConfig);
  handle('pip:connect-backend', 'panel', async (value) => {
    if (backendMutationBlocked()) throw new Error('Finish the current recording, import, or analysis before changing the backend connection.');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Enter a backend URL and access code.');
    setBackendMutation(true);
    try {
      ensureSecureStorage();
      const { normalizeBackendConnection } = await loadBackendModule();
      const connection = normalizeBackendConnection(value);
      const details = await (await backendClient(connection)).getConfig();
      await saveBackendConnection(connection);
      await saveBackendAuthMode('code');
      backendAuthMode = 'code'; invalidateBackend();
      backendConnection = connection;
      backendDetails = details;
      backendConnected = true;
      backendAuth = 'code';
      backendError = '';
      return configSnapshot();
    } catch (error) { throw safeError(error, typeof value.accessCode === 'string' ? value.accessCode.trim() : ''); }
    finally { setBackendMutation(false); }
  });
  handle('pip:disconnect-backend', 'panel', async () => {
    if (backendMutationBlocked()) throw new Error('Finish the current recording, import, or analysis before changing the backend connection.');
    setBackendMutation(true);
    try {
      try { await rm(connectionPath(), { force: true }); }
      catch { throw new Error('Pip could not remove the saved connection. Check that its application data folder is writable and try again.'); }
      backendConnection = { ...backendConnection, accessCode: '' };
      await saveBackendAuthMode('google'); backendAuthMode = 'google'; invalidateBackend();
      backendConnected = false;
      backendError = '';
      return configSnapshot();
    } finally { setBackendMutation(false); }
  });
  handle('pip:open-panel', 'either', () => { openPanel(); return true; });
  handle('pip:hide-panel', 'panel', () => { panelWindow.hide(); return true; });
  handle('pip:panel-ready', 'panel', () => { panelReady = true; broadcastStatus(); return true; });
  handle('pip:recording-command', 'pet', (action) => {
    if (!['start', 'stop'].includes(action)) throw new Error('Choose start or stop recording.');
    if (!panelReady || !panelWindow || panelWindow.isDestroyed()) throw new Error('Pip is still opening. Try again in a moment.');
    if (backendAuthChanging()) throw new Error('Please wait for the backend connection to finish.');
    if (recordingCommandPending || recordingStatus.audioTesting || ['preparing', 'stopping'].includes(recordingStatus.phase)) throw new Error('Pip is connecting or finishing audio. Please wait.');
    if (demoCommandPending || transcriptImportActive || recordingStatus.importingTranscript) throw new Error('Please finish choosing the transcript first.');
    if (action === 'start' && (recordingStatus.recording || recordingStatus.transcribing)) throw new Error('Finish the current recording first.');
    if (action === 'stop' && recordingStatus.phase !== 'recording') throw new Error('There is no active recording to stop.');
    recordingCommandPending = true;
    recordingStatus = { ...recordingStatus, recording: true, phase: action === 'start' ? 'preparing' : 'stopping' };
    broadcastStatus();
    panelWindow.webContents.send('pip:recording-command', action);
    return true;
  });
  handle('pip:demo-workflow', 'pet', () => {
    if (!panelReady || !panelWindow || panelWindow.isDestroyed()) throw new Error('Pip is still opening. Try again in a moment.');
    if (backendAuthChanging()) throw new Error('Please wait for the backend connection to finish.');
    if (recordingCommandPending || recordingStatus.recording || recordingStatus.transcribing || recordingStatus.audioTesting || activeTranscriptions) throw new Error('Finish the current recording or audio test before importing a transcript.');
    if (demoCommandPending || transcriptImportActive || recordingStatus.importingTranscript) throw new Error('Please finish choosing the transcript first.');
    demoCommandPending = true;
    recordingStatus = { ...recordingStatus, importingTranscript: true };
    broadcastStatus();
    openPanel();
    panelWindow.webContents.send('pip:demo-workflow');
    return true;
  });
  handle('pip:import-transcript', 'panel', async () => {
    if (backendAuthChanging()) throw new Error('Please wait for the backend connection to finish.');
    if (recordingCommandPending || recordingStatus.recording || recordingStatus.transcribing || recordingStatus.audioTesting || activeTranscriptions) throw new Error('Finish the current recording or audio test before importing a transcript.');
    // The renderer announces importingTranscript before invoking this handler.
    // Only this main-process lock distinguishes a second native file dialog.
    if (transcriptImportActive) throw new Error('A transcript picker is already open.');
    demoCommandPending = false;
    transcriptImportActive = true;
    recordingStatus = { ...recordingStatus, importingTranscript: true };
    broadcastStatus();
    try {
      const result = await dialog.showOpenDialog(panelWindow, {
        title: 'Demo the workflow', buttonLabel: 'Use transcript',
        message: 'Choose meeting notes (.txt, .md, .vtt, or .srt), up to 20,000 characters.',
        properties: ['openFile'],
        filters: [{ name: 'Meeting transcripts', extensions: ['txt', 'md', 'vtt', 'srt'] }],
      });
      if (result.canceled || !result.filePaths?.[0]) return { canceled: true };
      const { readTranscriptFile } = await import('./transcript-import.mjs');
      return { canceled: false, ...await readTranscriptFile(result.filePaths[0]) };
    } finally {
      transcriptImportActive = false;
      recordingStatus = { ...recordingStatus, importingTranscript: false };
      broadcastStatus();
    }
  });
  handle('pip:quit', 'either', requestQuit);
  handle('pip:pet-position', 'pet', () => { const [x, y] = petWindow.getPosition(); return { x, y }; });
  handle('pip:move-pet', 'pet', (point) => {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new Error('Invalid pet position.');
    const position = clampPosition(point.x, point.y);
    petWindow.setPosition(position.x, position.y, false);
    return position;
  });
  handle('pip:set-status', 'panel', (value) => {
    if (!value || typeof value.recording !== 'boolean' || typeof value.transcribing !== 'boolean' || !Number.isFinite(value.pendingCount) || (value.hasUnsavedAudio !== undefined && typeof value.hasUnsavedAudio !== 'boolean') || (value.importingTranscript !== undefined && typeof value.importingTranscript !== 'boolean') || (value.connectingBackend !== undefined && typeof value.connectingBackend !== 'boolean')) throw new Error('Invalid meeting status.');
    if (value.phase !== undefined && !['idle', 'preparing', 'recording', 'stopping', 'processing', 'ready'].includes(value.phase)) throw new Error('Invalid recording phase.');
    recordingCommandPending = false;
    if (value.importingTranscript !== undefined) demoCommandPending = false;
    recordingStatus = { recording: value.recording, phase: value.phase || (value.recording ? 'recording' : 'idle'), audioTesting: Boolean(value.audioTesting), transcribing: value.transcribing, hasUnsavedAudio: Boolean(value.hasUnsavedAudio), importingTranscript: Boolean(value.importingTranscript) || transcriptImportActive || demoCommandPending, connectingBackend: Boolean(value.connectingBackend) || backendConnectionMutation, pendingCount: Math.max(0, Math.min(999, Math.floor(value.pendingCount))) };
    broadcastStatus(); return recordingStatus;
  });
  handle('pip:microphone', 'panel', async () => {
    if (backendAuthChanging()) throw new Error('Please wait for the backend connection to finish.');
    if (transcriptImportActive || demoCommandPending || recordingStatus.importingTranscript) throw new Error('Please finish choosing the transcript first.');
    let allowed = true;
    if (process.platform === 'darwin') allowed = await systemPreferences.askForMediaAccess('microphone');
    microphoneGrantUntil = allowed ? Date.now() + 60000 : 0;
    return allowed;
  });
  handle('pip:begin-system-capture', 'panel', () => {
    if (backendAuthChanging()) throw new Error('Please wait for the backend connection to finish.');
    systemCaptureError = ''; captureGrantUntil = Date.now() + 30000; return true;
  });
  handle('pip:system-capture-error', 'panel', () => systemCaptureError);
  handle('pip:transcribe', 'panel', async (value) => {
    if (backendAuthChanging()) throw new Error('Please wait for the backend connection to finish.');
    if (!value || value.mimeType !== 'audio/wav') throw new Error('Only WAV audio can be transcribed.');
    audioBytes(value.audio);
    if (value.language != null && (typeof value.language !== 'string' || !/^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(value.language))) throw new Error('Choose a valid transcription language.');
    if (activeTranscriptions >= 2) throw new Error('Two transcription requests are already running. Try again after they finish.');
    activeTranscriptions += 1;
    try {
      return await runBackendRequest('transcribe', { audio: value.audio, mimeType: value.mimeType, language: value.language });
    } finally { activeTranscriptions -= 1; }
  });
  handle('pip:analyze', 'panel', async (value) => {
    if (!value || !['demo', 'ai'].includes(value.mode)) throw new Error('Choose demo or AI analysis.');
    const { analyzeTranscript, validateTranscript } = await import('../extension/lib/analyzer.mjs');
    const transcript = validateTranscript(value.transcript);
    if (value.mode === 'demo') return analyzeTranscript(transcript);
    if (backendAuthChanging()) throw new Error('Please wait for the backend connection to finish.');
    if (analysisRunning) throw new Error('An analysis is already running.');
    analysisRunning = true;
    try {
      return await runBackendRequest('analyze', { transcript });
    } finally { analysisRunning = false; }
  });
  handle('pip:save-text', 'panel', async (value) => {
    if (!value || typeof value.text !== 'string' || value.text.length > 2000000) throw new Error('The text is missing or too large.');
    const result = await dialog.showSaveDialog(panelWindow, { title: 'Save meeting text', defaultPath: safeName(value.suggestedName, 'pip-meeting.txt', '.txt'), filters: [{ name: 'Text', extensions: ['txt'] }] });
    if (result.canceled || !result.filePath) return { saved: false };
    await writeFile(result.filePath, value.text, { encoding: 'utf8', mode: 0o600 });
    return { saved: true };
  });
  handle('pip:save-audio', 'panel', async (value) => {
    const bytes = audioBytes(value?.audio, 240 * 1024 * 1024);
    const result = await dialog.showSaveDialog(panelWindow, { title: 'Save meeting audio', defaultPath: safeName(value.suggestedName, 'pip-meeting.wav', '.wav'), filters: [{ name: 'WAV audio', extensions: ['wav'] }] });
    if (result.canceled || !result.filePath) return { saved: false };
    await writeFile(result.filePath, bytes, { mode: 0o600 });
    return { saved: true };
  });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', openPanel);
  app.on('before-quit', (event) => { if (!quitApproved) { event.preventDefault(); requestQuit(); } });
  app.on('activate', openPanel);
  app.on('window-all-closed', () => { if (quitApproved) app.quit(); });
  app.whenReady().then(async () => {
    await loadBackendAuthMode();
    await loadBackendConnection();
    createWindows(); configurePermissions(); registerIPC();
    const trayImage = nativeImage.createFromPath(path.join(ROOT, 'extension', 'icons', 'pip-32.png')).resize({ width: 18, height: 18 });
    tray = new Tray(trayImage);
    tray.setToolTip('Pip — your meeting companion');
    tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Open meeting', click: openPanel }, { label: 'Show Pip', click: () => petWindow.show() }, { type: 'separator' }, { label: 'Quit Pip', click: requestQuit }]));
    tray.on('click', openPanel);
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'Pip', submenu: [{ label: 'Open meeting', click: openPanel }, { type: 'separator' }, { label: 'Quit Pip', accelerator: 'CmdOrCtrl+Q', click: requestQuit }] },
      { role: 'editMenu' },
      { label: 'Window', submenu: [{ role: 'minimize' }, { label: 'Show Pip', click: () => petWindow.show() }] },
    ]));
    screen.on('display-removed', () => { const [x, y] = petWindow.getPosition(); const next = clampPosition(x, y); petWindow.setPosition(next.x, next.y); });
    powerMonitor.on('suspend', () => { if (panelWindow && !panelWindow.isDestroyed()) panelWindow.webContents.send('pip:suspend'); });
  }).catch((error) => { console.error(safeError(error).message); quitApproved = true; app.quit(); });
}
