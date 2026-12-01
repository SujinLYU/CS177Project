const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../desktop/main.cjs'), 'utf8');

function shell({ platform = 'darwin', isPackaged = false, getSources = async () => [{ id: 'screen:1', name: 'Screen' }], getMediaAccessStatus = () => 'not-determined', chooseTranscript = async () => ({ canceled: true }), accessCode, encryptionAvailable = true, storageBackend = 'gnome_libsecret', fetchConfig = async () => ({ aiConfigured: true, analysisModel: 'gpt-4o-mini', transcriptionModel: 'gpt-transcribe' }), googleMethods = {} } = {}) {
  const handlers = new Map();
  const calls = [];
  const messages = [];
  const permissions = {};
  const files = new Map();
  const fileWrites = [];
  const fileReads = [];
  const encryptedValues = new Map();
  const backendCalls = [];
  const googleCalls = [];
  const googleOptions = [];
  const googleStoreOptions = [];
  const fileSystem = {
    readFile: async (name) => { fileReads.push(name); if (files.has(name)) return files.get(name); const error = new Error('Missing'); error.code = 'ENOENT'; throw error; },
    writeFile: async (name, value, options) => { files.set(name, value); fileWrites.push({ name, value, options }); },
    mkdir: async () => {},
    rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from); },
    rm: async (name) => { files.delete(name); },
  };
  const pending = new Promise(() => {});
  const electron = {
    app: { setName() {}, isPackaged, getPath: () => '/tmp/pip-shell-test', getVersion: () => 'test', requestSingleInstanceLock: () => true, on() {}, whenReady: () => pending, quit: () => calls.push('quit') },
    BrowserWindow: class {},
    desktopCapturer: { getSources: async () => { calls.push('enumerate-screens'); return getSources(); } },
    dialog: {
      showMessageBox: async () => { calls.push('quit-confirmation'); return { response: 0 }; },
      showOpenDialog: async (_window, options) => { calls.push('choose-transcript'); return chooseTranscript(options); },
    },
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    shell: { openExternal: async (url) => { calls.push({ external: url }); } },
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
    mockGoogleModules: async () => [{ createGoogleService: (options) => {
      googleOptions.push(options);
      const status = { configured: Boolean(options.clientId), connected: false, connecting: false, email: null, capabilities: { sendEmail: false, addCalendarEvent: false }, accessToken: 'must-not-reach-renderer' };
      const methods = { getStatus: async () => status, connect: async () => status, cancelConnect: async () => status, disconnect: async () => status, ...googleMethods };
      return Object.fromEntries(Object.entries(methods).map(([method, fn]) => [method, async (value) => { googleCalls.push({ method, value }); return fn(value); }]));
    } }, { createGoogleStore: (options) => { googleStoreOptions.push(options); return { load: async () => null, save: async () => {} }; } }],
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
    backendAuthMode = initialAccessCode ? 'code' : 'google';
    loadBackendModule = mockBackendModule;
    loadGoogleModules = mockGoogleModules;
    registerIPC(); configurePermissions();
  `, context);
  const pet = vm.runInContext('({ sender: petWindow.webContents, senderFrame: petWindow.webContents.mainFrame })', context);
  const panel = vm.runInContext('({ sender: panelWindow.webContents, senderFrame: panelWindow.webContents.mainFrame })', context);
  return { handlers, calls, messages, permissions, context, pet, panel, files, fileWrites, fileReads, backendCalls, googleCalls, googleOptions, googleStoreOptions };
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
  assert.equal(fileWrites.length, 2);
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

test('Google IPC is restricted to the meeting main frame and never returns credentials', async () => {
  const { handlers, panel, pet, googleCalls, googleStoreOptions } = shell();
  for (const name of ['status', 'connect', 'cancel-connect', 'disconnect', 'send-email', 'add-calendar-event']) {
    const action = handlers.get(`pip:google-${name}`);
    for (const sender of [pet, { sender: panel.sender, senderFrame: { url: panel.senderFrame.url } }, { sender: {}, senderFrame: { url: 'https://example.com' } }]) await assert.rejects(action(sender, {}), /inside Pip/);
  }
  assert.equal(googleCalls.length, 0);
  const status = await handlers.get('pip:google-status')(panel);
  assert.deepEqual(JSON.parse(JSON.stringify(status)), { configured: false, connected: false, connecting: false, email: null, capabilities: { sendEmail: false, addCalendarEvent: false } });
  assert.equal(googleStoreOptions[0].filePath, '/tmp/pip-shell-test/google-connection.json');
});

test('Google accepts a public client ID without a secret and opens only the Google OAuth URL', async () => {
  const { handlers, panel, files, googleOptions, calls } = shell();
  files.set(path.join(__dirname, '../desktop/google-config.json'), JSON.stringify({ clientId: '123-public.apps.googleusercontent.com' }));
  const status = await handlers.get('pip:google-status')(panel);
  assert.equal(status.configured, true);
  assert.equal(googleOptions[0].clientId, '123-public.apps.googleusercontent.com');
  assert.equal(Object.hasOwn(googleOptions[0], 'clientSecret'), false);
  const { createGoogleService } = await import('../desktop/google-service.mjs');
  const realService = createGoogleService({ ...googleOptions[0], fetchImpl: async () => { throw new Error('Status must not make a network request.'); } });
  assert.equal((await realService.getStatus()).configured, true, 'omitting a registration secret must satisfy the real service factory contract');
  const open = googleOptions[0].openExternal;
  for (const url of ['http://accounts.google.com/o/oauth2/v2/auth', 'https://accounts.google.com.evil.test/o/oauth2/v2/auth', 'https://accounts.google.com:444/o/oauth2/v2/auth', 'https://a:b@accounts.google.com/o/oauth2/v2/auth', 'file:///tmp/local', 'https://accounts.google.com/other', 'https://accounts.google.com/o/oauth2/v2/auth#fragment']) await assert.rejects(open(url));
  assert.deepEqual(calls, []);
  await open('https://accounts.google.com/o/oauth2/v2/auth?client_id=123-public.apps.googleusercontent.com');
  assert.equal(calls.length, 1);
  assert.match(calls[0].external, /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
  const invalid = shell();
  invalid.files.set(path.join(__dirname, '../desktop/google-config.json'), '{"clientId":"private-token-not-a-client-id"}');
  await assert.rejects(invalid.handlers.get('pip:google-status')(invalid.panel), /public Google client ID/);
  assert.equal(invalid.googleOptions.length, 0);
});

test('packaged Google client configuration stays in main and never reads development credentials', async () => {
  const clientSecret = 'synthetic-registration-secret';
  const { handlers, panel, files, googleOptions, fileReads, fileWrites } = shell({ isPackaged: true });
  files.set(path.join(__dirname, '../desktop/google-config.json'), JSON.stringify({ clientId: '123-public.apps.googleusercontent.com', clientSecret }));
  files.set(path.join(__dirname, '../desktop/.google-client.json'), 'malformed developer data must not be read');
  const status = await handlers.get('pip:google-status')(panel);
  assert.equal(googleOptions[0].clientSecret, clientSecret);
  assert.equal(status.configured, true);
  assert.doesNotMatch(JSON.stringify(status), /synthetic-registration-secret|clientSecret/);
  assert.ok(!fileReads.some((name) => name.endsWith('/.google-client.json')));
  assert.deepEqual(fileWrites, [], 'registration config must not be copied to user token storage');
});

test('development Google configuration merges only a hidden secret for the same public client ID', async () => {
  const clientId = '123-public.apps.googleusercontent.com';
  const { handlers, panel, files, googleOptions, fileWrites } = shell();
  files.set(path.join(__dirname, '../desktop/google-config.json'), JSON.stringify({ clientId }));
  files.set(path.join(__dirname, '../desktop/.google-client.json'), JSON.stringify({ clientId, clientSecret: 'synthetic-local-registration-secret' }));
  const status = await handlers.get('pip:google-status')(panel);
  assert.equal(googleOptions[0].clientId, clientId);
  assert.equal(googleOptions[0].clientSecret, 'synthetic-local-registration-secret');
  assert.doesNotMatch(JSON.stringify(status), /synthetic-local-registration-secret|clientSecret/);
  assert.deepEqual(fileWrites, []);
  for (const raw of [
    'not JSON', JSON.stringify({ clientId: '456-other.apps.googleusercontent.com', clientSecret: 'synthetic-wrong-client-secret' }),
    JSON.stringify({ clientId, clientSecret: 'synthetic-secret', unexpected: true }),
    JSON.stringify({ clientId }), JSON.stringify({ clientId, clientSecret: 'synthetic-secret', excess: 'x'.repeat(16384) }),
  ]) {
    const invalid = shell();
    invalid.files.set(path.join(__dirname, '../desktop/google-config.json'), JSON.stringify({ clientId }));
    invalid.files.set(path.join(__dirname, '../desktop/.google-client.json'), raw);
    await assert.rejects(invalid.handlers.get('pip:google-status')(invalid.panel), (error) => /missing its Google desktop client configuration/.test(error.message) && !/synthetic|wrong-client|not JSON/.test(error.message));
    assert.equal(invalid.googleOptions.length, 0, 'malformed or mismatched private config must fail closed');
  }
});

test('Google registration secrets are bounded and reject spaces and control characters', async () => {
  const clientId = '123-public.apps.googleusercontent.com';
  for (const clientSecret of ['', null, 123, 'with space', 'with\nnewline', 'with\u0000null', 'with\u0085control', 'x'.repeat(513)]) {
    for (const hidden of [false, true]) {
      const instance = shell({ isPackaged: !hidden });
      instance.files.set(path.join(__dirname, '../desktop/google-config.json'), JSON.stringify(hidden ? { clientId } : { clientId, clientSecret }));
      if (hidden) instance.files.set(path.join(__dirname, '../desktop/.google-client.json'), JSON.stringify({ clientId, clientSecret }));
      await assert.rejects(instance.handlers.get('pip:google-status')(instance.panel), /missing its Google desktop client configuration/);
      assert.equal(instance.googleOptions.length, 0);
    }
  }
  const oversized = shell({ isPackaged: true });
  oversized.files.set(path.join(__dirname, '../desktop/google-config.json'), JSON.stringify({ clientId, clientSecret: 'synthetic-secret', extra: 'x'.repeat(16384) }));
  await assert.rejects(oversized.handlers.get('pip:google-status')(oversized.panel), /public Google client ID/);
});

test('missing Google client secret diagnostics are fixed and do not expose registration details', async () => {
  const code = 'oauth_client_secret_required';
  const { handlers, panel } = shell({ googleMethods: {
    connect: async () => { throw Object.assign(new Error('provider text synthetic-registration-secret'), { code }); },
    sendEmail: async () => { throw Object.assign(new Error('provider text synthetic-registration-secret'), { code }); },
  } });
  await assert.rejects(handlers.get('pip:google-connect')(panel), (error) => error.message === 'This Pip build is missing its Google desktop client configuration. Ask the project owner to update Pip.');
  const result = await handlers.get('pip:google-send-email')(panel, {});
  assert.equal(result.error.code, code);
  assert.equal(result.error.message, 'This Pip build is missing its Google desktop client configuration. Ask the project owner to update Pip.');
  assert.doesNotMatch(JSON.stringify(result), /synthetic-registration-secret|provider text/);
});

test('Google execution serializes mutations and blocks quitting until the delivery record finishes', async () => {
  let finish;
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const success = { ok: true, status: 'completed', requestId: 'request-1', providerId: 'provider-1', accountEmail: 'owner@example.com', url: 'https://attacker.invalid/steal', accessToken: 'private-token' };
  const { handlers, panel, pet, calls, googleCalls } = shell({ googleMethods: { sendEmail: async () => { started(); return new Promise((resolve) => { finish = resolve; }); } } });
  const execution = handlers.get('pip:google-send-email')(panel, { requestId: 'request-1' });
  await startedPromise;
  for (const name of ['connect', 'disconnect', 'cancel-connect']) await assert.rejects(handlers.get(`pip:google-${name}`)(panel), /in progress/);
  const duplicate = await handlers.get('pip:google-add-calendar-event')(panel, {});
  assert.equal(duplicate.error.code, 'busy');
  await handlers.get('pip:quit')(pet);
  assert.deepEqual(calls, ['quit-confirmation']);
  assert.deepEqual(googleCalls.map((entry) => entry.method), ['sendEmail']);
  finish(success);
  const result = await execution;
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { ok: true, status: 'completed', requestId: 'request-1', providerId: 'provider-1', accountEmail: 'owner@example.com' });
  await handlers.get('pip:quit')(pet);
  assert.equal(calls.at(-1), 'quit');
});

test('Google OAuth cancellation stays available during a pending connection', async () => {
  let rejectConnect;
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const status = { configured: true, connected: false, connecting: false, email: null, capabilities: {} };
  const { handlers, panel, googleCalls } = shell({ googleMethods: {
    connect: async () => { started(); return new Promise((_resolve, reject) => { rejectConnect = reject; }); },
    cancelConnect: async () => { rejectConnect(Object.assign(new Error('private-provider-text'), { code: 'oauth_cancelled' })); return status; },
  } });
  const connection = handlers.get('pip:google-connect')(panel);
  const rejected = assert.rejects(connection, /connection was cancelled/);
  await startedPromise;
  assert.equal((await handlers.get('pip:google-cancel-connect')(panel)).connecting, false);
  await rejected;
  await handlers.get('pip:google-disconnect')(panel);
  assert.deepEqual(googleCalls.map((entry) => entry.method), ['connect', 'cancelConnect', 'disconnect']);
});

test('Google execution exposes fixed diagnostics and preserves uncertainty without leaking errors', async () => {
  for (const [method, code, expected] of [
    ['send-email', 'delivery_unknown', 'delivery_unknown'], ['add-calendar-event', 'calendar_unknown', 'calendar_unknown'],
    ['send-email', 'account_changed', 'account_changed'], ['send-email', '__proto__', 'delivery_unknown'], ['add-calendar-event', undefined, 'calendar_unknown'],
  ]) {
    const { handlers, panel } = shell({ googleMethods: { [method === 'send-email' ? 'sendEmail' : 'addCalendarEvent']: async () => { throw Object.assign(new Error('private-refresh-token user transcript'), { code }); } } });
    const result = await handlers.get(`pip:google-${method}`)(panel, {});
    assert.equal(result.ok, false);
    assert.equal(result.error.code, expected);
    assert.doesNotMatch(JSON.stringify(result), /private-refresh-token|user transcript/);
  }
});

test('preload exposes Google operations through their specific IPC channels only', async () => {
  let bridge;
  const sent = [];
  vm.runInNewContext(readFileSync(path.join(__dirname, '../desktop/preload.cjs'), 'utf8'), { require: () => ({
    contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
    ipcRenderer: { invoke: async (channel, value) => { sent.push({ channel, value }); } },
  }) });
  for (const method of ['getGoogleStatus', 'connectGoogle', 'cancelGoogleConnect', 'disconnectGoogle', 'sendGoogleEmail', 'addGoogleCalendarEvent']) await bridge[method]({ marker: method });
  assert.deepEqual(sent.map((item) => item.channel), ['pip:google-status', 'pip:google-connect', 'pip:google-cancel-connect', 'pip:google-disconnect', 'pip:google-send-email', 'pip:google-add-calendar-event']);
  assert.equal(bridge.openExternal, undefined);
  assert.equal(bridge.getBackendCredential, undefined);
});

test('Google sign-in configures the built-in AI backend without a code, including identity-only consent', async () => {
  const status = { configured: true, connected: true, connecting: false, email: 'reviewer@example.com', capabilities: { sendEmail: false, addCalendarEvent: false } };
  let credentials = 0;
  const { handlers, panel, backendCalls, context } = shell({
    accessCode: 'legacy-owner-code',
    googleMethods: { getStatus: async () => status, getBackendCredential: async () => { credentials++; return { idToken: 'header.payload.synthetic-signature', accountEmail: status.email }; } },
    fetchConfig: async (connection) => {
      assert.equal(connection.baseUrl, 'https://tcfmjrlfhjbvczycoyxu.supabase.co/functions/v1/pip-api');
      assert.equal(connection.accessCode, undefined);
      assert.equal((await connection.credentialProvider()).accountEmail, status.email);
      return { aiConfigured: true, analysisModel: 'gpt-4o-mini', transcriptionModel: 'gpt-transcribe' };
    },
  });
  vm.runInContext("backendAuthMode = 'google'; backendConnection.baseUrl = 'https://owner-custom.example.test'", context);
  const result = await handlers.get('pip:get-config')(panel);
  assert.equal(result.backendAuth, 'google'); assert.equal(result.backendEmail, status.email);
  assert.equal(result.backendConnected, true); assert.equal(result.aiConfigured, true);
  assert.equal(credentials, 1); assert.equal(backendCalls.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-signature|legacy-owner-code|idToken/);
});

test('Google logout suppresses saved owner codes across restart and ignores stale AI-ready responses', async () => {
  let connected = true; let finish; let requested;
  const requestStarted = new Promise((resolve) => { requested = resolve; });
  const status = () => ({ configured: true, connected, connecting: false, email: connected ? 'owner@example.com' : null, capabilities: {} });
  const instance = shell({ accessCode: 'saved-legacy-code', googleMethods: {
    getStatus: async () => status(), disconnect: async () => { connected = false; return status(); },
  }, fetchConfig: async () => { requested(); return new Promise((resolve) => { finish = resolve; }); } });
  vm.runInContext("backendAuthMode = 'google'", instance.context);
  const pending = instance.handlers.get('pip:get-config')(instance.panel);
  await requestStarted;
  await instance.handlers.get('pip:google-disconnect')(instance.panel);
  assert.deepEqual(JSON.parse(instance.files.get('/tmp/pip-shell-test/backend-auth.json')), { authMode: 'google' });
  finish({ aiConfigured: true, analysisModel: 'a', transcriptionModel: 't' });
  const stale = await pending;
  assert.equal(stale.backendConnected, false); assert.equal(stale.backendAuth, 'none'); assert.equal(stale.backendEmail, null);
  vm.runInContext("backendAuthMode = 'code'", instance.context);
  await vm.runInContext('loadBackendAuthMode()', instance.context);
  const result = await instance.handlers.get('pip:get-config')(instance.panel);
  assert.equal(result.backendSaved, true); assert.equal(result.backendAuth, 'none'); assert.equal(result.aiConfigured, false);
  assert.equal(instance.backendCalls.length, 1, 'logout must not try the saved legacy code');
});

test('a legacy code alone does not enable AI on a fresh install and Advanced Connect explicitly selects it', async () => {
  const instance = shell({ accessCode: 'saved-legacy-code' });
  await vm.runInContext('loadBackendAuthMode()', instance.context);
  assert.equal((await instance.handlers.get('pip:get-config')(instance.panel)).backendAuth, 'none');
  assert.equal(instance.backendCalls.length, 0);
  const configured = await instance.handlers.get('pip:connect-backend')(instance.panel, { baseUrl: 'http://127.0.0.1:4174', accessCode: 'explicit-owner-code' });
  assert.equal(configured.backendAuth, 'code'); assert.equal(configured.backendEmail, null);
  assert.deepEqual(JSON.parse(instance.files.get('/tmp/pip-shell-test/backend-auth.json')), { authMode: 'code' });
  await vm.runInContext('loadBackendAuthMode()', instance.context);
  assert.equal((await instance.handlers.get('pip:get-config')(instance.panel)).backendAuth, 'code');
});

test('AI results are rejected if their Google account changes while the request is running', async () => {
  let email = 'first@example.com'; let release; let started;
  const waiting = new Promise((resolve) => { started = resolve; });
  const instance = shell({ googleMethods: { getStatus: async () => ({ configured: true, connected: true, connecting: false, email, capabilities: {} }) } });
  instance.context.waitForBackend = async () => { started(); await new Promise((resolve) => { release = resolve; }); return { mode: 'ai', tasks: [] }; };
  vm.runInContext(`loadBackendModule = async () => ({ createBackendClient: () => ({ analyze: waitForBackend }) })`, instance.context);
  const pending = vm.runInContext("runBackendRequest('analyze', {transcript:'A synthetic transcript for testing.'})", instance.context);
  const rejected = assert.rejects(pending, /sign-in changed/);
  await waiting; email = 'second@example.com'; release(); await rejected;
});

test('Google account changes wait for active meeting work while cancellation remains available', async () => {
  const instance = shell();
  await instance.handlers.get('pip:set-status')(instance.panel, { recording: true, phase: 'recording', transcribing: false, pendingCount: 0 });
  for (const operation of ['connect', 'disconnect']) await assert.rejects(instance.handlers.get(`pip:google-${operation}`)(instance.panel), /in progress/);
  assert.deepEqual(instance.googleCalls, []);
  await instance.handlers.get('pip:google-cancel-connect')(instance.panel);
  assert.deepEqual(instance.googleCalls.map((entry) => entry.method), ['cancelConnect']);
});
