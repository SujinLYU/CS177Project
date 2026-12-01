const $ = (selector) => document.querySelector(selector);
let configured = false;
let pending = false;
function status(message, error = false) { $('#status').textContent = message; $('#status').classList.toggle('error', error); }
function busy(value) { pending = value; for (const button of document.querySelectorAll('button')) button.disabled = value; }
function render(config) {
  configured = config.configured;
  $('#analysis-model').value = config.analysisModel;
  $('#transcription-model').value = config.transcriptionModel;
  $('#client-token').value = config.clientToken;
  $('#backend-url').value = location.origin;
  $('#api-key').value = '';
  $('#api-key').placeholder = configured ? 'Saved — leave blank to keep the current key' : 'Paste your API key here';
  $('#api-key').required = !configured;
  $('#key-note').textContent = configured ? 'A key is saved on the backend. It is not returned to this page or the desktop app.' : 'The key stays on this backend computer. It is never sent to the Pip desktop app.';
}
async function request(values) {
  const response = await fetch('/admin/config', values === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'The backend could not save settings.');
  return result;
}
$('#settings-form').addEventListener('submit', async (event) => {
  event.preventDefault(); if (pending) return; busy(true); status('Saving backend settings…');
  try {
    render(await request({ apiKey: $('#api-key').value, analysisModel: $('#analysis-model').value.trim(), transcriptionModel: $('#transcription-model').value.trim() }));
    status('Settings saved. Connect Pip with the address and connection code below. The API key will be checked when an AI request runs.');
  } catch (error) { status(error.message, true); }
  finally { busy(false); }
});
$('#show-code').addEventListener('click', () => { const show = $('#client-token').type === 'password'; $('#client-token').type = show ? 'text' : 'password'; $('#show-code').textContent = show ? 'Hide' : 'Show'; });
$('#copy-code').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#client-token').value); status('Connection code copied. Paste it in Pip’s backend settings.'); }
  catch { $('#client-token').type = 'text'; $('#show-code').textContent = 'Hide'; $('#client-token').focus(); $('#client-token').select(); status('Select and copy the connection code, then paste it in Pip.'); }
});
$('#rotate-code').addEventListener('click', async () => {
  if (pending || !confirm('Replace the connection code? Existing copies of Pip will need the new code.')) return;
  busy(true);
  try { render(await request({ rotateClientToken: true })); status('A new connection code is ready. Reconnect Pip with it.'); }
  catch (error) { status(error.message, true); }
  finally { busy(false); }
});
busy(true);
try { render(await request()); status(configured ? 'AI settings are saved. The backend is ready for Pip to connect.' : 'Add your OpenAI key to enable transcription and AI analysis.'); }
catch { status('Could not load backend settings. Open this page on the backend computer and try again.', true); }
finally { busy(false); }
