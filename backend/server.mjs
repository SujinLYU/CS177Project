import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { analyzeWithAI } from '../extension/lib/ai-analysis.mjs';
import { validateTranscript } from '../extension/lib/analyzer.mjs';
import { MAX_TRANSCRIPTION_BYTES, transcribeAudio, validateAudio } from '../desktop/transcription.mjs';

const SETUP_FILES = new Map([
  ['/setup', ['setup.html', 'text/html; charset=utf-8']],
  ['/setup/', ['setup.html', 'text/html; charset=utf-8']],
  ['/setup.js', ['setup.js', 'text/javascript; charset=utf-8']],
  ['/setup.css', ['setup.css', 'text/css; charset=utf-8']],
]);
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
class RequestError extends Error {
  constructor(status, message, code = ({ 400: 'invalid_request', 401: 'invalid_access_code', 403: 'forbidden', 404: 'not_found', 413: 'invalid_request', 415: 'invalid_request', 429: 'rate_limited', 503: 'not_configured' })[status] || 'backend_error') {
    super(message); this.status = status; this.code = code;
  }
}
const headers = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
function json(res, status, value) { res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); }
function authorized(req, token) {
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(req.headers.authorization || '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function localAdmin(req, bindHost) {
  const port = req.socket.localPort;
  return ['127.0.0.1', '::1', 'localhost'].includes(bindHost) && LOOPBACK.has(req.socket.remoteAddress) &&
    [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(req.headers.host);
}
function sameOrigin(req, required = false) {
  const origin = req.headers.origin;
  if (origin) return origin === `http://${req.headers.host}`;
  return !required && (!req.headers['sec-fetch-site'] || ['none', 'same-origin'].includes(req.headers['sec-fetch-site']));
}
async function body(req, max) {
  const length = req.headers['content-length'];
  if (length && (!/^\d+$/.test(length) || Number(length) > max)) throw new RequestError(413, 'The request is too large.');
  const chunks = []; let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > max) throw new RequestError(413, 'The request is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function bodyJson(req, max = 100000) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw new RequestError(415, 'Use Content-Type: application/json.');
  const bytes = await body(req, max);
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new RequestError(400, 'Send valid JSON.'); }
}
function configSummary(config, owner = false) {
  return { [owner ? 'configured' : 'aiConfigured']: Boolean(config.apiKey), analysisModel: config.analysisModel, transcriptionModel: config.transcriptionModel, ...(owner ? { clientToken: config.clientToken } : {}) };
}
function providerFailure(error) {
  // Diagnostics are selected locally, never reflected from provider bodies or
  // exception text, which can contain transcript data or authentication tokens.
  const message = String(error?.message || '');
  const providerStatus = Number(message.match(/\bHTTP ([1-5][0-9]{2})\b/i)?.[1]);
  if ([401, 403, 404].includes(providerStatus) || /\bauthentication\b|invalid API key|rejected (?:the )?(?:backend credential|API key)|denied permission/i.test(message)) return new RequestError(502, 'The AI service rejected the backend credentials or model access. Ask the backend owner to check Setup.', 'provider_auth');
  if (providerStatus >= 500 && providerStatus !== 504) return new RequestError(502, 'The backend could not complete the AI request. Your meeting is still on your device; try again.', 'provider_unavailable');
  if (/quota|credits|spend limit|usage limit|rate.*limit|HTTP 429/i.test(message) || error?.status === 429) return new RequestError(429, 'The AI service reached a rate or usage limit. Ask the backend owner to check usage, then try again.', 'provider_quota');
  if (/timed out|timeout/i.test(message) || error?.status === 504 || providerStatus === 504) return new RequestError(504, 'The AI service timed out. Your meeting is still on your device; try again.', 'provider_timeout');
  if (/evidence.*transcript/i.test(message)) return new RequestError(502, 'Task evidence did not match the transcript. Existing tasks were kept; refresh actions to try again.', 'analysis_evidence');
  if (/cut off|incomplete/i.test(message)) return new RequestError(502, 'The AI response was incomplete. Existing tasks were kept; try a shorter transcript.', 'analysis_incomplete');
  if (/declined/i.test(message)) return new RequestError(502, 'The AI service declined to analyze this transcript. Existing tasks were kept.', 'analysis_declined');
  if (/unreadable|format|no analysis/i.test(message)) return new RequestError(502, 'The AI returned an unexpected analysis format. Existing tasks were kept; refresh actions to try again.', 'analysis_format');
  return new RequestError(502, 'The backend could not complete the AI request. Your meeting is still on your device; try again.', 'provider_unavailable');
}

/** All provider requests require an owner-issued connection code. */
export function createBackendServer({ store, bindHost = '127.0.0.1', analyze = analyzeWithAI, transcribe = transcribeAudio, now = Date.now, requestLimit = 60, maxConcurrent = 2 } = {}) {
  if (!store?.get || !store?.update) throw new TypeError('A backend settings store is required.');
  let active = 0; let windowStart = now(); let requests = 0;
  const server = createServer(async (req, res) => {
    try {
      const route = new URL(req.url, 'http://pip.invalid').pathname;
      if (route === '/health' && req.method === 'GET') { json(res, 200, { ok: true, service: 'pip-backend' }); return; }
      if (route.startsWith('/admin/') || SETUP_FILES.has(route)) {
        if (!localAdmin(req, bindHost) || !sameOrigin(req)) throw new RequestError(403, 'Backend setup is available only on the server’s local computer.');
        if (SETUP_FILES.has(route) && req.method === 'GET') {
          const [name, mime] = SETUP_FILES.get(route);
          const content = await readFile(new URL(name, import.meta.url));
          res.writeHead(200, { ...headers, 'Content-Type': mime }); res.end(content); return;
        }
        if (route === '/admin/config' && req.method === 'GET') { json(res, 200, configSummary(store.get(), true)); return; }
        if (route === '/admin/config' && req.method === 'POST') {
          if (!sameOrigin(req, true)) throw new RequestError(403, 'Save settings from the local Setup page.');
          const values = await bodyJson(req, 8192);
          let config;
          try { config = await store.update(values); }
          catch { throw new RequestError(400, 'Settings could not be saved. Check the API key, model names, and private data directory.'); }
          json(res, 200, configSummary(config, true)); return;
        }
        throw new RequestError(404, 'Endpoint not found.');
      }
      if (!route.startsWith('/v1/')) throw new RequestError(404, 'Endpoint not found.');
      const config = store.get();
      if (!authorized(req, config.clientToken)) throw new RequestError(401, 'Connect Pip using a valid backend connection code.');
      if (!sameOrigin(req)) throw new RequestError(403, 'Browser origin is not allowed.');
      if (route === '/v1/config' && req.method === 'GET') { json(res, 200, configSummary(config)); return; }
      if (!['/v1/analyze', '/v1/transcribe'].includes(route) || req.method !== 'POST') throw new RequestError(404, 'Endpoint not found.');
      if (!config.apiKey) throw new RequestError(503, 'The backend owner has not configured the AI service yet.');
      if (active >= maxConcurrent) throw new RequestError(429, 'The backend is processing other requests. Please try again shortly.');
      if (now() - windowStart >= 60000) { windowStart = now(); requests = 0; }
      if (requests >= requestLimit) throw new RequestError(429, 'The backend request limit was reached. Please wait a minute.');
      requests += 1; active += 1;
      try {
        if (route === '/v1/analyze') {
          const value = await bodyJson(req);
          let transcript;
          try { transcript = validateTranscript(value?.transcript); }
          catch { throw new RequestError(400, 'Provide a transcript containing 20–20,000 characters.'); }
          let result;
          try { result = await analyze(transcript, { apiKey: config.apiKey, model: config.analysisModel }); }
          catch (error) { throw providerFailure(error); }
          json(res, 200, result);
        } else {
          if (req.headers['content-type'] !== 'application/octet-stream') throw new RequestError(415, 'Send recorded WAV bytes as application/octet-stream.');
          const language = req.headers['x-pip-language'];
          if (language !== undefined && !/^[a-z]{2,3}$/.test(language)) throw new RequestError(400, 'Choose a two-letter language code or automatic detection.');
          const bytes = await body(req, MAX_TRANSCRIPTION_BYTES);
          const audio = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          try { validateAudio(audio, 'audio/wav'); }
          catch { throw new RequestError(400, 'Send valid 16 kHz mono PCM16 WAV audio under 24 MB.'); }
          let result;
          try { result = await transcribe({ audio, mimeType: 'audio/wav', language, apiKey: config.apiKey, model: config.transcriptionModel }); }
          catch (error) { throw providerFailure(error); }
          json(res, 200, result);
        }
      } finally { active -= 1; }
    } catch (error) {
      if (!res.headersSent && !res.destroyed) json(res, error instanceof RequestError ? error.status : 500, { error: error instanceof RequestError ? error.message : 'The backend could not complete this request.', code: error instanceof RequestError ? error.code : 'backend_error' });
      else if (!res.destroyed) res.end();
    }
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 70000;
  return server;
}
