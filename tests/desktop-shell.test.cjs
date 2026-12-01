const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../desktop/main.cjs'), 'utf8');

function shell({ platform = 'darwin', getSources = async () => [{ id: 'screen:1', name: 'Screen' }], getMediaAccessStatus = () => 'not-determined', chooseTranscript = async () => ({ canceled: true }), accessCode, encryptionAvailable = true, storageBackend = 'gnome_libsecret', fetchConfig = async () => ({ aiConfigured: true, analysisModel: 'gpt-4o-mini', transcriptionModel: 'gpt-transcribe' }) } = {}) {
  const handlers = new Map();
  const calls = [];
  const messages = [];
  const permissions = {};
  const files = new Map();
  const fileWrites = [];
  const encryptedValues = new Map();
  const backendCalls = [];
  const fileSystem = {
    readFile: async (name) => { if (files.has(name)) return files.get(name); const error = new Error('Missing'); error.code = 'ENOENT'; throw error; },
    writeFile: async (name, value, options) => { files.set(name, value); fileWrites.push({ name, value, options }); },
    mkdir: async () => {},
    rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from); },
    rm: async (name) => { files.delete(name); },
  };
  const pending = new Promise(() => {});
  const electron = {
    app: { setName() {}, isPackaged: false, getPath: () => '/tmp/pip-shell-test', getVersion: () => 'test', requestSingleInstanceLock: () => true, on() {}, whenReady: () => pending, quit: () => calls.push('quit') },
    BrowserWindow: class {},
    desktopCapturer: { getSources: async () => { calls.push('enumerate-screens'); return getSources(); } },
    dialog: {
      showMessageBox: async () => { calls.push('quit-confirmation'); return { response: 0 }; },
      showOpenDialog: async (_window, options) => { calls.push('choose-transcript'); return chooseTranscript(options); },
    },
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    safeStorage: {
      isEncryptionAvailable: () => encryptionAvailable,
      getSelectedStorageBackend: () => storageBackend,
      encryptString: (value) => { const encrypted = `encrypted-credential-${encryptedValues.size + 1}`; encryptedValues.set(encrypted, value); return Buffer.from(encrypted); },
      decryptString: (value) => { const plain = encryptedValues.get(value.toString()); if (!plain) throw new Error('Cannot decrypt'); return plain; },
    },
    screen: { getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 800 } }) },
    session: { defaultSession: {
      setPermissionCheckHandler: (fn) => { permissions.check = fn; },
      setPermissionRequestHandler: (fn) => { permissions.request = fn; },
      setDisplayMediaRequestHandler: (fn) => { permissions.display = fn; },
    } },
    systemPreferences: { getMediaAccessStatus, askForMediaAccess: async () => { calls.push('microphone-prompt'); return true; } },
  };
  const context = vm.createContext({
    require: (name) => name === 'electron' ? electron : name === 'node:fs/promises' ? fileSystem : require(name),
    __dirname: path.join(__dirname, '../desktop'), console, Buffer, URL,
    recordMessage: (url, channel, value) => messages.push({ url, channel, value }),
    process: { env: {}, platform, execPath: '/tmp/Pip.app/Contents/MacOS/Pip' },
    initialAccessCode: accessCode || '',
    mockBackendModule: async () => ({
      ...await import('../desktop/backend-client.mjs'),
      createBackendClient: (connection) => ({
        getConfig: async () => { backendCalls.push({ method: 'getConfig', connection }); return fetchConfig(connection); },
        analyze: async (value) => { backendCalls.push({ method: 'analyze', connection, value }); return { mode: 'ai', tasks: [] }; },
        transcribe: async (value) => { backendCalls.push({ method: 'transcribe', connection, value }); return { text: 'Synthetic transcript' }; },
      }),
    }),
  });
  vm.runInContext(source, context);
  vm.runInContext(`
    function fakeWindow(url) {
      const mainFrame = { url };
      return { isDestroyed: () => false, webContents: { mainFrame, getURL: () => url, send(channel, value) { recordMessage(url, channel, value); } },
        hide() {}, show() {}, focus() {}, isMinimized: () => false,
        getPosition: () => [10,20], setPosition() {} };
    }
    petWindow = fakeWindow(PET_URL); panelWindow = fakeWindow(PANEL_URL);
    backendConnection = { ...backendConnection, accessCode: initialAccessCode };
    loadBackendModule = mockBackendModule;
    registerIPC(); configurePermissions();
  `, context);
  const pet = vm.runInContext('({ sender: petWindow.webContents, senderFrame: petWindow.webContents.mainFrame })', context);
  const panel = vm.runInContext('({ sender: panelWindow.webContents, senderFrame: panelWindow.webContents.mainFrame })', context);
  return { handlers, calls, messages, permissions, context, pet, panel, files, fileWrites, backendCalls };
}

test('desktop startup does not ask for microphone or enumerate displays', () => {
  const { calls } = shell();
  assert.deepEqual(calls, []);
});

test('desktop IPC rejects unknown pages, subframes, and privileged pet requests', async () => {
  const { handlers, panel, pet } = shell();
  await assert.rejects(handlers.get('pip:get-config')({ sender: {}, senderFrame: { url: 'https://example.com' } }), /inside Pip/);
  await assert.rejects(handlers.get('pip:get-config')({ sender: panel.sender, senderFrame: { url: panel.senderFrame.url } }), /inside Pip/);
  await assert.rejects(handlers.get('pip:microphone')(pet), /inside Pip/);
  const config = await handlers.get('pip:get-config')(panel);
  assert.equal(config.aiConfigured, false);
  assert.equal(config.transcriptionModel, 'gpt-transcribe');
  assert.equal('apiKey' in config, false);
});

test('pet recording commands wait for the meeting panel to subscribe and only forward a command', async () => {
  const { handlers, panel, pet, calls, messages } = shell();
  const command = handlers.get('pip:recording-command');
  await assert.rejects(command(pet, 'start'), /still opening/);
  await assert.rejects(handlers.get('pip:panel-ready')(pet), /inside Pip/);
  await handlers.get('pip:panel-ready')(panel);
  assert.equal(await command(pet, 'start'), true);
  const forwarded = messages.filter((message) => message.channel === 'pip:recording-command');
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].url, panel.senderFrame.url);
  assert.equal(forwarded[0].value, 'start');
  const status = messages.filter((message) => message.channel === 'pip:status').at(-1).value;
  assert.equal(status.phase, 'preparing');
  assert.deepEqual(calls, [], 'forwarding must not open recording devices in the main process');
});

test('recording commands reject the panel, unknown pages, subframes, and invalid actions', async () => {
  const { handlers, panel, pet } = shell();
  await handlers.get('pip:panel-ready')(panel);
  const command = handlers.get('pip:recording-command');
  await assert.rejects(command(panel, 'start'), /inside Pip/);
  await assert.rejects(command({ sender: {}, senderFrame: { url: 'https://example.com' } }, 'start'), /inside Pip/);
  await assert.rejects(command({ sender: pet.sender, senderFrame: { url: pet.senderFrame.url } }, 'start'), /inside Pip/);
  for (const action of [undefined, 'toggle', { action: 'start' }]) {
    await assert.rejects(command(pet, action), /Choose start or stop/);
  }
});

test('duplicate pet commands stay blocked until a recording acknowledgement allows stop', async () => {
  const { handlers, panel, pet, messages } = shell();
  await handlers.get('pip:panel-ready')(panel);
  const command = handlers.get('pip:recording-command');
  await command(pet, 'start');
  await assert.rejects(command(pet, 'start'), /Please wait/);
  await assert.rejects(command(pet, 'stop'), /Please wait/);
  await handlers.get('pip:set-status')(panel, { recording: true, phase: 'preparing', transcribing: false, pendingCount: 0 });
  await assert.rejects(command(pet, 'stop'), /Please wait/);
  await handlers.get('pip:set-status')(panel, { recording: true, phase: 'recording', transcribing: false, pendingCount: 0 });
  assert.equal(await command(pet, 'stop'), true);
  await assert.rejects(command(pet, 'stop'), /Please wait/);
  assert.deepEqual(messages.filter((message) => message.channel === 'pip:recording-command').map((message) => message.value), ['start', 'stop']);
  assert.equal(messages.filter((message) => message.channel === 'pip:status').at(-1).value.phase, 'stopping');
});

test('pet start waits for audio tests and transcription, and stop requires a recording', async () => {
  const { handlers, panel, pet } = shell();
  await handlers.get('pip:panel-ready')(panel);
  const command = handlers.get('pip:recording-command');
  await assert.rejects(command(pet, 'stop'), /no active recording/);
  await handlers.get('pip:set-status')(panel, { recording: false, phase: 'idle', audioTesting: true, transcribing: false, pendingCount: 0 });
  await assert.rejects(command(pet, 'start'), /Please wait/);
  await handlers.get('pip:set-status')(panel, { recording: false, phase: 'idle', audioTesting: false, transcribing: true, pendingCount: 0 });
  await assert.rejects(command(pet, 'start'), /Finish the current recording/);
});

test('macOS loopback uses the meeting frame with a fresh single-use grant and never enumerates displays', async () => {
  const { handlers, panel, permissions, calls } = shell();
  const request = { frame: panel.senderFrame, audioRequested: true, videoRequested: true };
  let result;
  await permissions.display(request, (value) => { result = value; });
  assert.equal(result, null);
  assert.deepEqual(calls, []);
  await handlers.get('pip:begin-system-capture')(panel);
  await permissions.display(request, (value) => { result = value; });
  assert.equal(result.audio, 'loopback');
  assert.equal(result.video, panel.senderFrame);
  await permissions.display(request, (value) => { result = value; });
  assert.equal(result, null);
  assert.deepEqual(calls, []);
});

test('macOS capture rejects another frame or a request without audio even with a fresh grant', async () => {
  const { handlers, panel, pet, permissions, calls } = shell();
  for (const request of [
    { frame: pet.senderFrame, audioRequested: true },
    { frame: { url: panel.senderFrame.url }, audioRequested: true },
    { frame: panel.senderFrame, audioRequested: false },
  ]) {
    await handlers.get('pip:begin-system-capture')(panel);
    let result;
    await permissions.display(request, (value) => { result = value; });
    assert.equal(result, null);
  }
  assert.deepEqual(calls, []);
});

test('Windows loopback still uses the enumerated display source', async () => {
  const { handlers, panel, permissions, calls } = shell({ platform: 'win32' });
  await handlers.get('pip:begin-system-capture')(panel);
  let result;
  await permissions.display({ frame: panel.senderFrame, audioRequested: true, videoRequested: true }, (value) => { result = value; });
  assert.equal(result.audio, 'loopback');
  assert.equal(result.video.id, 'screen:1');
  assert.deepEqual(calls, ['enumerate-screens']);
});

test('capture diagnostics are available only to the meeting main frame', async () => {
  const { handlers, panel, pet } = shell();
  const diagnostics = handlers.get('pip:system-capture-error');
  assert.equal(await diagnostics(panel), '');
  await assert.rejects(diagnostics(pet), /inside Pip/);
  await assert.rejects(diagnostics({ sender: panel.sender, senderFrame: { url: panel.senderFrame.url } }), /inside Pip/);
  await assert.rejects(diagnostics({ sender: {}, senderFrame: { url: 'https://example.com' } }), /inside Pip/);
});

test('empty display sources retain the current permission diagnosis until the next attempt', async () => {
  let screenStatus = 'not-determined';
  const { handlers, panel, permissions } = shell({
    platform: 'win32',
    getSources: async () => [],
    getMediaAccessStatus: (type) => type === 'screen' ? screenStatus : 'granted',
  });
  const diagnostics = () => handlers.get('pip:system-capture-error')(panel);
  await handlers.get('pip:begin-system-capture')(panel);
  screenStatus = 'denied';
  let result;
  await permissions.display({ frame: panel.senderFrame, audioRequested: true, videoRequested: true }, (value) => { result = value; });
  assert.equal(result, null);
  assert.match(await diagnostics(), /No display source.*screen permission: denied/);
  assert.match(await diagnostics(), /fully quit and reopen Pip/);
  await handlers.get('pip:begin-system-capture')(panel);
  assert.equal(await diagnostics(), '', 'a fresh attempt must not display a previous failure');
});

test('display lookup exceptions retain permission context and redact the backend access code', async () => {
  const accessCode = 'test-capture-secret';
  const { handlers, panel, permissions } = shell({
    platform: 'win32',
    accessCode,
    getSources: async () => { throw new Error(`screen service unavailable ${accessCode}`); },
    getMediaAccessStatus: () => 'granted',
  });
  await handlers.get('pip:begin-system-capture')(panel);
  let result;
  await permissions.display({ frame: panel.senderFrame, audioRequested: true, videoRequested: true }, (value) => { result = value; });
  assert.equal(result, null);
  const detail = await handlers.get('pip:system-capture-error')(panel);
  assert.match(detail, /Display source lookup failed.*screen permission: granted/);
  assert.match(detail, /screen service unavailable \[redacted\]/);
  assert.equal(detail.includes(accessCode), false);
});

test('preload exposes capture diagnostics through the restricted IPC channel', async () => {
  let bridge;
  const calls = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
    ipcRenderer: { invoke: async (channel) => { calls.push(channel); return 'capture diagnosis'; } },
  };
  vm.runInNewContext(readFileSync(path.join(__dirname, '../desktop/preload.cjs'), 'utf8'), { require: () => electron });
  assert.equal(await bridge.getSystemCaptureError(), 'capture diagnosis');
  assert.deepEqual(calls, ['pip:system-capture-error']);
});

test('desktop microphone grant is explicit and camera permission stays denied', async () => {
  const { handlers, panel, permissions, calls } = shell();
  assert.equal(permissions.check(panel.sender, 'media', 'file://', { mediaType: 'audio' }), false);
  assert.equal(await handlers.get('pip:microphone')(panel), true);
  assert.equal(permissions.check(panel.sender, 'media', 'file://', { mediaType: 'audio' }), true);
  assert.equal(permissions.check(panel.sender, 'media', 'file://', { mediaType: 'video' }), false);
  assert.deepEqual(calls, ['microphone-prompt']);
});

test('finished unsaved audio is protected by the quit confirmation', async () => {
  const { handlers, panel, pet, calls } = shell();
  await handlers.get('pip:set-status')(panel, { recording: false, transcribing: false, pendingCount: 3, hasUnsavedAudio: true });
  await handlers.get('pip:quit')(pet);
  assert.deepEqual(calls, ['quit-confirmation']);
});

test('pet demo opens the ready panel, forwards one import request, and blocks duplicate or recording commands', async () => {
  const { handlers, panel, pet, messages, calls } = shell();
  const demo = handlers.get('pip:demo-workflow');
  await assert.rejects(demo(pet), /still opening/);
  await handlers.get('pip:panel-ready')(panel);
  await assert.rejects(demo(panel), /inside Pip/);
  await assert.rejects(demo({ sender: {}, senderFrame: { url: 'https://example.com' } }), /inside Pip/);
  assert.equal(await demo(pet), true);
  assert.equal(messages.filter((item) => item.channel === 'pip:demo-workflow').length, 1);
  assert.equal(messages.filter((item) => item.channel === 'pip:demo-workflow')[0].url, panel.senderFrame.url);
  assert.equal(messages.filter((item) => item.channel === 'pip:status').at(-1).value.importingTranscript, true);
  await assert.rejects(demo(pet), /finish choosing/);
  await assert.rejects(handlers.get('pip:recording-command')(pet, 'start'), /finish choosing/);
  await assert.rejects(handlers.get('pip:microphone')(panel), /finish choosing/);
  assert.deepEqual(calls, [], 'forwarding never requests capture or opens a file directly');
});

test('the transcript picker is panel-only, permits its own importing status, and releases its lock on cancel', async () => {
  let completePicker;
  const { handlers, panel, pet, calls, messages } = shell({ chooseTranscript: (options) => {
    assert.equal(options.title, 'Demo the workflow');
    assert.equal(options.properties.join(','), 'openFile');
    assert.equal(options.filters[0].extensions.join(','), 'txt,md,vtt,srt');
    return new Promise((resolve) => { completePicker = resolve; });
  } });
  const picker = handlers.get('pip:import-transcript');
  await assert.rejects(picker(pet), /inside Pip/);
  await assert.rejects(picker({ sender: panel.sender, senderFrame: { url: panel.senderFrame.url } }), /inside Pip/);
  await handlers.get('pip:set-status')(panel, { recording: false, transcribing: false, pendingCount: 0, importingTranscript: true });
  const pending = picker(panel);
  await assert.rejects(picker(panel), /already open/);
  completePicker({ canceled: true });
  assert.equal((await pending).canceled, true);
  assert.equal(messages.filter((item) => item.channel === 'pip:status').at(-1).value.importingTranscript, false);
  const next = picker(panel);
  completePicker({ canceled: true });
  assert.equal((await next).canceled, true);
  assert.deepEqual(calls, ['choose-transcript', 'choose-transcript']);
});

test('demo import waits for recording, transcription and audio tests to finish', async () => {
  const { handlers, panel, pet, calls } = shell();
  await handlers.get('pip:panel-ready')(panel);
  for (const busy of [{ recording: true }, { transcribing: true }, { audioTesting: true }]) {
    await handlers.get('pip:set-status')(panel, { recording: false, transcribing: false, audioTesting: false, pendingCount: 0, ...busy });
    await assert.rejects(handlers.get('pip:demo-workflow')(pet), /Finish the current/);
    await assert.rejects(handlers.get('pip:import-transcript')(panel), /Finish the current/);
  }
  assert.deepEqual(calls, []);
});

test('backend configuration is read-only and makes no request before connecting', async () => {
  const { handlers, panel, context, backendCalls } = shell();
  vm.runInContext("process.env.OPENAI_API_KEY = 'ignored-old-provider-key'", context);
  const config = await handlers.get('pip:get-config')(panel);
  assert.equal(config.aiConfigured, false);
  assert.equal(config.backendConnected, false);
  assert.equal(config.backendSaved, false);
  assert.equal(config.backendUrl, 'https://tcfmjrlfhjbvczycoyxu.supabase.co/functions/v1/pip-api');
  assert.equal('accessCode' in config, false);
  assert.equal('envPath' in config, false);
  assert.equal(JSON.stringify(config).includes('ignored-old-provider-key'), false);
  assert.deepEqual(backendCalls, []);
});

test('only the meeting panel may connect or disconnect its backend', async () => {
  const { handlers, panel, pet, fileWrites, backendCalls } = shell();
  for (const channel of ['pip:connect-backend', 'pip:disconnect-backend']) {
    await assert.rejects(handlers.get(channel)(pet, {}), /inside Pip/);
    await assert.rejects(handlers.get(channel)({ sender: panel.sender, senderFrame: { url: panel.senderFrame.url } }, {}), /inside Pip/);
    await assert.rejects(handlers.get(channel)({ sender: {}, senderFrame: { url: 'https://example.com' } }, {}), /inside Pip/);
  }
  assert.deepEqual(fileWrites, []);
  assert.deepEqual(backendCalls, []);
});

test('a verified backend connection is encrypted, persisted privately, restored, and removable', async () => {
  const { handlers, panel, files, fileWrites, context, backendCalls } = shell();
  const connection = { baseUrl: 'https://demo.example.test/functions/v1/pip-api/', accessCode: 'private-demo-access' };
  await handlers.get('pip:set-status')(panel, { recording: false, transcribing: false, pendingCount: 0, connectingBackend: true });
  const result = await handlers.get('pip:connect-backend')(panel, connection);
  assert.equal(result.backendUrl, 'https://demo.example.test/functions/v1/pip-api');
  assert.equal(result.aiConfigured, true);
  assert.equal(result.backendConnected, true);
  assert.equal(result.backendSaved, true);
  assert.equal(JSON.stringify(result).includes(connection.accessCode), false);
  assert.equal(backendCalls.length, 1, 'connection is checked once before saving');
  assert.equal(fileWrites.length, 1);
  assert.equal(fileWrites[0].options.mode, 0o600);
  assert.equal(fileWrites[0].options.flag, 'wx');
  const saved = files.get('/tmp/pip-shell-test/backend-connection.json');
  assert.ok(saved);
  assert.equal(saved.includes(connection.accessCode), false);
  assert.equal(typeof JSON.parse(saved).accessCodeCiphertext, 'string');
  vm.runInContext("backendConnection = { baseUrl: 'https://empty.example.test', accessCode: '' }; backendConnected = false", context);
  await vm.runInContext('loadBackendConnection()', context);
  const restored = await handlers.get('pip:get-config')(panel);
  assert.equal(restored.backendUrl, result.backendUrl);
  assert.equal(restored.backendSaved, true);
  assert.equal(restored.backendConnected, true);
  const disconnected = await handlers.get('pip:disconnect-backend')(panel);
  assert.equal(disconnected.backendConnected, false);
  assert.equal(disconnected.backendSaved, false);
  assert.equal(disconnected.aiConfigured, false);
  assert.equal(files.has('/tmp/pip-shell-test/backend-connection.json'), false);
});

test('connection failure keeps the previous connection and sanitizes the attempted code', async () => {
  const candidateCode = 'new-private-code';
  const { handlers, panel, context, fileWrites } = shell({ accessCode: 'old-private-code', fetchConfig: async (connection) => {
    if (connection.accessCode === candidateCode) throw new Error(`Cannot connect ${candidateCode}`);
    return { aiConfigured: true, analysisModel: 'gpt-4o-mini', transcriptionModel: 'gpt-transcribe' };
  } });
  await assert.rejects(handlers.get('pip:connect-backend')(panel, { baseUrl: 'https://new.example.test', accessCode: candidateCode }), (error) => {
    assert.doesNotMatch(error.message, /new-private-code|old-private-code/);
    assert.match(error.message, /redacted/);
    return true;
  });
  assert.equal(vm.runInContext('backendConnection.accessCode', context), 'old-private-code');
  assert.equal(vm.runInContext('backendConnectionMutation', context), false);
  assert.equal((await handlers.get('pip:get-config')(panel)).backendConnected, true);
  assert.deepEqual(fileWrites, []);
});

test('backend mutation blocks audio and import commands until the verified connection is saved', async () => {
  let resolveConfig;
  const { handlers, panel, pet, messages } = shell({ fetchConfig: () => new Promise((resolve) => { resolveConfig = resolve; }) });
  await handlers.get('pip:panel-ready')(panel);
  const pending = handlers.get('pip:connect-backend')(panel, { baseUrl: 'https://demo.example.test', accessCode: 'demo-access' });
  for (let count = 0; !resolveConfig && count < 20; count++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof resolveConfig, 'function');
  for (const [channel, sender, value] of [
    ['pip:connect-backend', panel, {}], ['pip:disconnect-backend', panel],
    ['pip:recording-command', pet, 'start'], ['pip:demo-workflow', pet],
    ['pip:import-transcript', panel], ['pip:microphone', panel], ['pip:begin-system-capture', panel],
  ]) {
    await assert.rejects(handlers.get(channel)(sender, value), /connection|backend/i);
  }
  await handlers.get('pip:set-status')(panel, { recording: false, transcribing: false, pendingCount: 0, connectingBackend: false });
  assert.equal(messages.filter((message) => message.channel === 'pip:status').at(-1).value.connectingBackend, true, 'renderer updates cannot clear the native lock');
  resolveConfig({ aiConfigured: true, analysisModel: 'gpt-4o-mini', transcriptionModel: 'gpt-transcribe' });
  await pending;
  assert.equal(messages.filter((message) => message.channel === 'pip:status').at(-1).value.connectingBackend, false);
});

test('backend connection refuses insecure storage and waits for in-flight meeting work', async () => {
  for (const options of [{ encryptionAvailable: false }, { platform: 'linux', storageBackend: 'basic_text' }]) {
    const { handlers, panel, fileWrites, backendCalls } = shell(options);
    await assert.rejects(handlers.get('pip:connect-backend')(panel, { baseUrl: 'https://demo.example.test', accessCode: 'demo-access' }), /Secure credential storage/);
    assert.deepEqual(fileWrites, []);
    assert.deepEqual(backendCalls, []);
  }
  const { handlers, panel, context } = shell();
  for (const flag of ['recording', 'transcribing', 'audioTesting', 'importingTranscript']) {
    await handlers.get('pip:set-status')(panel, { recording: false, transcribing: false, audioTesting: false, importingTranscript: false, pendingCount: 0, [flag]: true });
    await assert.rejects(handlers.get('pip:connect-backend')(panel, {}), /Finish the current/);
    await assert.rejects(handlers.get('pip:disconnect-backend')(panel), /Finish the current/);
  }
  await handlers.get('pip:set-status')(panel, { recording: false, transcribing: false, pendingCount: 0 });
  vm.runInContext('analysisRunning = true', context);
  await assert.rejects(handlers.get('pip:disconnect-backend')(panel), /Finish the current/);
});

test('a failed backend refresh keeps saved credentials while reporting connection trouble', async () => {
  const { handlers, panel, context } = shell({ accessCode: 'saved-private-code', fetchConfig: async () => { throw new Error('Network failure saved-private-code'); } });
  const config = await handlers.get('pip:get-config')(panel);
  assert.equal(config.backendConnected, false);
  assert.equal(config.aiConfigured, false);
  assert.equal(config.backendSaved, true);
  assert.match(config.backendError, /Network failure/);
  assert.doesNotMatch(config.backendError, /saved-private-code/);
  assert.equal(vm.runInContext('backendConnection.accessCode', context), 'saved-private-code');
});
