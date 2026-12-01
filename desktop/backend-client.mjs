import { validateTranscript } from '../extension/lib/analyzer.mjs';
import { validateAudio } from './transcription.mjs';

export const DEFAULT_BACKEND_URL = 'https://tcfmjrlfhjbvczycoyxu.supabase.co/functions/v1/pip-api';
const TYPES = new Set(['email', 'schedule', 'update', 'document']);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max) => typeof value === 'string' && Boolean(value.trim()) && value.length <= max;
const invalidResponse = () => new Error('The Pip backend returned an invalid response. Your meeting has been kept; check the backend and try again.');

/** The desktop stores a backend connection, never a provider API key. */
export function normalizeBackendConnection({ baseUrl = DEFAULT_BACKEND_URL, accessCode = '' } = {}) {
  if (typeof baseUrl !== 'string' || baseUrl.length > 2048 || /[\u0000-\u0020\u007f\\]/u.test(baseUrl.trim())) throw new Error('Enter a valid Pip backend URL.');
  let url;
  try { url = new URL(baseUrl.trim()); }
  catch { throw new Error('Enter a valid Pip backend URL, such as http://127.0.0.1:4174.'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('Use HTTPS for a hosted backend. HTTP is allowed only for a backend on this computer.');
  }
  if (url.username || url.password || /[?#]/u.test(baseUrl) || !/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]*$/u.test(url.pathname)) {
    throw new Error('Use a clean backend URL without sign-in details, a query, or a fragment.');
  }
  if (typeof accessCode !== 'string' || accessCode.length > 512 || (accessCode.trim() && !/^[A-Za-z0-9._~+/-]+=*$/u.test(accessCode.trim()))) {
    throw new Error('Enter a valid backend access code.');
  }
  return { baseUrl: `${url.origin}${url.pathname.replace(/\/$/u, '')}`, accessCode: accessCode.trim() };
}

const DIAGNOSTICS = {
  google_auth_required: 'Sign in to Google again to use Pip AI.',
  google_auth_unavailable: 'Google sign-in could not be verified right now. Please try again shortly.',
  account_blocked: 'AI access for this Google account is unavailable. Contact the project owner.',
  daily_quota: 'Pip has reached its daily AI allowance. Please try again tomorrow.',
  service_quota: 'The project’s AI allowance has been reached. Ask the project owner to renew it.',
  invalid_access_code: 'Pip backend rejected the access code. Open Settings and reconnect.',
  not_configured: 'The backend owner needs to finish AI setup in the backend dashboard.',
  rate_limited: 'Pip backend is busy or its request limit was reached. Wait a moment and try again.',
  busy: 'The Pip backend is handling other requests. Wait a moment and try again.',
  demo_quota: 'This demo access code has reached its usage limit. Ask the backend owner for more demo access.',
  analysis_incomplete: 'The AI answer was incomplete. Existing tasks were kept; try a shorter transcript.',
  analysis_format: 'The AI returned an unexpected analysis format. Existing tasks were kept; refresh actions to try again.',
  analysis_evidence: 'The AI returned task evidence that does not match the transcript. Existing tasks were kept; refresh actions to try again.',
  analysis_declined: 'The AI declined to analyze these notes. Existing tasks were kept.',
  provider_auth: 'The backend could not authenticate with its AI provider. Ask the backend owner to check the provider connection.',
  provider_quota: 'The backend AI account reached a rate or usage limit. Ask the backend owner to check its credits and limits.',
  provider_unavailable: 'The AI provider is unavailable through the backend. Try again when the service recovers.',
  provider_timeout: 'The backend AI request timed out. Your meeting has been kept; try again.',
  invalid_request: 'The backend rejected this request. Check the transcript or recording format and try again.',
};

function requestError(status, code) {
  const fallback = {
    400: DIAGNOSTICS.invalid_request,
    401: DIAGNOSTICS.invalid_access_code,
    403: 'The Pip backend denied this request. Check the connection settings.',
    404: 'This address does not provide the Pip backend API. Check the backend URL.',
    413: 'The backend rejected a large request. Use a shorter transcript or audio segment.',
    429: DIAGNOSTICS.rate_limited,
    502: 'The backend could not complete the AI request. Check the backend service and try again.',
    503: 'The Pip backend is not ready. Ask the backend owner to finish its setup.',
    504: 'The backend AI request timed out. Your meeting has been kept; try again.',
  };
  const error = new Error(DIAGNOSTICS[code] || fallback[status] || 'The Pip backend could not complete the request. Your meeting has been kept; try again later.');
  error.status = status;
  return error;
}

async function boundedJSON(response, maximum) {
  if (!response.body?.getReader) throw invalidResponse();
  const reader = response.body.getReader();
  const parts = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maximum) {
        await reader.cancel().catch(() => {});
        throw invalidResponse();
      }
      parts.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } finally { reader.releaseLock(); }
}

function analysisResult(result, transcript) {
  if (!object(result) || result.mode !== 'ai' || !text(result.title, 200)) throw invalidResponse();
  for (const key of ['summary', 'decisions']) {
    if (!Array.isArray(result[key]) || result[key].length > 10 || result[key].some((line) => !text(line, 2000))) throw invalidResponse();
  }
  if (!Array.isArray(result.tasks) || result.tasks.length > 20 || !Array.isArray(result.actionItems) || result.actionItems.length > 10) throw invalidResponse();
  const item = (value) => {
    if (!object(value) || !text(value.title, 1000) || !text(value.owner, 100) || !text(value.evidence, 5000) || !transcript.includes(value.evidence)) throw invalidResponse();
    return { title: value.title, owner: value.owner, evidence: value.evidence };
  };
  const actionItems = result.actionItems.map(item);
  const tasks = result.tasks.map((task, index) => {
    const common = item(task);
    if (!TYPES.has(task.type) || !text(task.description, 3000) || !text(task.draft, 8000) || !Number.isInteger(task.estimateMinutes) || task.estimateMinutes < 1 || task.estimateMinutes > 30) throw invalidResponse();
    return { ...common, id: `task-${index + 1}`, type: task.type, description: task.description, draft: task.draft, estimateMinutes: task.estimateMinutes, status: 'suggested' };
  });
  return { title: result.title, summary: [...result.summary], decisions: [...result.decisions], actionItems, tasks, mode: 'ai' };
}

export function createBackendClient({ baseUrl, accessCode, credentialProvider, fetchImpl = fetch } = {}) {
  const connection = normalizeBackendConnection({ baseUrl, accessCode });
  const google = credentialProvider !== undefined;
  if (google && (typeof credentialProvider !== 'function' || connection.baseUrl !== DEFAULT_BACKEND_URL)) throw new Error('Google sign-in can be used only with the built-in Pip backend.');
  if (!google && !connection.accessCode) throw new Error('Connect Pip to Google before using AI.');
  async function request(route, { method = 'GET', body, contentType, language, timeout = 10000, maximum = 1048576 } = {}) {
    let credential = connection.accessCode;
    if (google) {
      let value;
      try { value = await credentialProvider(); }
      catch { throw requestError(401, 'google_auth_required'); }
      if (!value || typeof value.idToken !== 'string' || value.idToken.length > 16384 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(value.idToken) || typeof value.accountEmail !== 'string' || !value.accountEmail || value.accountEmail.length > 320) throw requestError(401, 'google_auth_required');
      credential = value.idToken;
    }
    let response;
    try {
      response = await fetchImpl(`${connection.baseUrl}${route}`, {
        method, body,
        headers: { Authorization: `Bearer ${credential}`, ...(google ? { 'X-Pip-Auth': 'google' } : {}), Accept: 'application/json', ...(contentType ? { 'Content-Type': contentType } : {}), ...(language ? { 'X-Pip-Language': language } : {}) },
        signal: AbortSignal.timeout(timeout), redirect: 'error', credentials: 'omit', cache: 'no-store',
      });
    } catch (error) {
      if (['TimeoutError', 'AbortError'].includes(error?.name)) throw new Error('The Pip backend request timed out. Your meeting has been kept; try again.');
      throw new Error('Could not reach the Pip backend. Check its URL and that the backend is running.');
    }
    if (!response.ok) {
      let code;
      try { const payload = await boundedJSON(response, 8192); code = typeof payload?.code === 'string' && Object.hasOwn(DIAGNOSTICS, payload.code) ? payload.code : undefined; }
      catch { /* Never expose an arbitrary backend body or parsing error. */ }
      if (google && response.status === 401) code = 'google_auth_required';
      throw requestError(response.status, code);
    }
    try { return await boundedJSON(response, maximum); }
    catch (error) {
      if (['TimeoutError', 'AbortError'].includes(error?.name)) throw new Error('The Pip backend response timed out. Your meeting has been kept; try again.');
      throw invalidResponse();
    }
  }
  return Object.freeze({
    async getConfig() {
      const result = await request('/v1/config', { maximum: 16384 });
      if (!object(result) || typeof result.aiConfigured !== 'boolean' || !text(result.analysisModel, 100) || !text(result.transcriptionModel, 100)) throw invalidResponse();
      return { aiConfigured: result.aiConfigured, analysisModel: result.analysisModel, transcriptionModel: result.transcriptionModel };
    },
    async analyze({ transcript } = {}) {
      const cleanTranscript = validateTranscript(transcript);
      const result = await request('/v1/analyze', { method: 'POST', body: JSON.stringify({ transcript: cleanTranscript }), contentType: 'application/json', timeout: 90000 });
      return analysisResult(result, cleanTranscript);
    },
    async transcribe({ audio, mimeType = 'audio/wav', language } = {}) {
      validateAudio(audio, mimeType);
      if (language != null && (typeof language !== 'string' || !/^[a-z]{2,3}$/u.test(language))) throw new Error('Choose a two-letter language code or automatic language detection.');
      const result = await request('/v1/transcribe', { method: 'POST', body: audio, contentType: 'application/octet-stream', language, timeout: 105000, maximum: 500000 });
      if (!object(result) || typeof result.text !== 'string' || result.text.length > 100000) throw invalidResponse();
      return { text: result.text.trim() };
    },
  });
}
