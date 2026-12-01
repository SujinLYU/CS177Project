const MAX_AUDIO_BYTES = 24 * 1024 * 1024;
const ERRORS = {
  invalid_access_code: [401, 'Connect Pip with a valid backend connection code.'],
  google_auth_required: [401, 'Sign in to Google again to use Pip AI.'],
  google_auth_unavailable: [503, 'Google sign-in verification is temporarily unavailable. Try again shortly.'],
  account_blocked: [403, 'This account cannot use the Pip AI demo. Contact the project owner.'],
  daily_quota: [429, 'The daily Pip AI demo allowance has been reached. Try again tomorrow.'],
  service_quota: [429, 'The Pip AI demo allowance has been reached. Contact the project owner.'],
  not_configured: [503, 'The backend owner has not configured the AI service yet.'],
  rate_limited: [429, 'The backend request limit was reached. Please wait a minute.'],
  demo_quota: [429, 'This demo connection has used its request allowance. Ask the backend owner for a new code.'],
  busy: [429, 'The backend is processing other requests. Try again shortly.'],
  invalid_request: [400, 'Check the transcript or recorded audio and try again.'],
  request_too_large: [413, 'The request is too large. Keep transcripts under 20,000 characters and audio under 24 MB.'],
  provider_auth: [502, 'The AI service rejected the backend credentials or model access. Ask the backend owner to check Setup.'],
  provider_quota: [429, 'The AI service reached a rate or usage limit. Ask the backend owner to check usage.'],
  provider_timeout: [504, 'The AI service timed out. Your meeting is still on your device; try again.'],
  provider_unavailable: [502, 'The backend could not complete the AI request. Your meeting is still on your device; try again.'],
  analysis_incomplete: [502, 'The AI response was incomplete. Existing tasks were kept; try a shorter transcript.'],
  analysis_evidence: [502, 'Task evidence did not match the transcript. Existing tasks were kept; refresh actions to try again.'],
  analysis_format: [502, 'The AI returned an unexpected analysis format. Existing tasks were kept; refresh actions to try again.'],
  analysis_declined: [502, 'The AI service declined to analyze this transcript. Existing tasks were kept.'],
  forbidden: [403, 'Browser requests are not supported by this desktop backend.'],
  not_found: [404, 'Endpoint not found.'],
  backend_error: [503, 'The backend is not ready. Ask its owner to check the Supabase setup.'],
};
class BackendError extends Error { constructor(code) { super(code); this.code = code; } }
function json(value, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } }); }
function failure(code) { const [status, error] = ERRORS[code] || ERRORS.backend_error; return json({ code: ERRORS[code] ? code : 'backend_error', error }, status); }
function upstreamCode(error) {
  const message = String(error?.message || '');
  const providerStatus = Number(message.match(/\bHTTP ([1-5][0-9]{2})\b/i)?.[1]);
  if ([401, 403, 404].includes(providerStatus)) return 'provider_auth';
  if (providerStatus === 429) return 'provider_quota';
  if (providerStatus === 504) return 'provider_timeout';
  if (providerStatus >= 500) return 'provider_unavailable';
  if (/\bauthentication\b|invalid API key|rejected (?:the )?(?:backend credential|API key)|denied permission/i.test(message)) return 'provider_auth';
  if (/quota|credits|spend limit|usage limit|rate.*limit|HTTP 429/i.test(message) || error?.status === 429) return 'provider_quota';
  if (/timed out|timeout/i.test(message) || error?.status === 504) return 'provider_timeout';
  if (/evidence.*transcript/i.test(message)) return 'analysis_evidence';
  if (/cut off|incomplete/i.test(message)) return 'analysis_incomplete';
  if (/declined/i.test(message)) return 'analysis_declined';
  if (/unreadable|format|no analysis/i.test(message)) return 'analysis_format';
  return 'provider_unavailable';
}
async function limitedBody(request, max) {
  const length = request.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > max)) throw new BackendError('request_too_large');
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader(); const chunks = []; let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      bytes += value.byteLength;
      if (bytes > max) { await reader.cancel(); throw new BackendError('request_too_large'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const result = new Uint8Array(bytes); let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}
async function tokenDigest(token) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))].map((byte) => byte.toString(16).padStart(2, '0')).join(''); }

/** Injected RPC/providers make the security boundary testable without a cloud account. */
export function createPipHandler({ rpc, analyze, transcribe, validateAudio, verifyGoogleIdToken }) {
  return async function handler(request) {
    let lease;
    try {
      const path = new URL(request.url).pathname.replace(/^\/functions\/v1\/pip-api(?=\/|$)|^\/pip-api(?=\/|$)/, '') || '/';
      if (path === '/health' && request.method === 'GET') return json({ ok: true, service: 'pip-backend' });
      if (request.headers.has('origin')) return failure('forbidden');
      if (!['/v1/config', '/v1/analyze', '/v1/transcribe'].includes(path) || request.method !== (path === '/v1/config' ? 'GET' : 'POST')) return failure('not_found');
      const authMode = request.headers.get('x-pip-auth');
      let authorize;
      if (authMode !== null) {
        if (authMode !== 'google') return failure('google_auth_required');
        const bearer = request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_.-]{1,16384})$/)?.[1];
        if (!bearer) return failure('google_auth_required');
        if (typeof verifyGoogleIdToken !== 'function') return failure('backend_error');
        let identity;
        try { identity = await verifyGoogleIdToken(bearer); } catch (error) { return failure(error?.code === 'google_auth_unavailable' ? 'google_auth_unavailable' : 'google_auth_required'); }
        if (!identity || typeof identity.sub !== 'string' || typeof identity.email !== 'string') return failure('google_auth_required');
        authorize = (consume) => rpc('pip_backend_authorize_google', { p_subject: identity.sub, p_email: identity.email, p_consume: consume });
      } else {
        const bearer = request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{32,200})$/)?.[1];
        if (!bearer) return failure('invalid_access_code');
        const hash = await tokenDigest(bearer);
        authorize = (consume) => rpc('pip_backend_authorize', { p_token_hash: hash, p_consume: consume });
      }
      const initial = await authorize(false);
      if (!initial?.ok) return failure(initial?.code || 'invalid_access_code');
      if (path === '/v1/config') return json({ aiConfigured: Boolean(initial.aiConfigured), analysisModel: initial.analysisModel, transcriptionModel: initial.transcriptionModel });
      if (!initial.aiConfigured) return failure('not_configured');
      let transcript; let audio; let language;
      if (path === '/v1/analyze') {
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) return failure('invalid_request');
        const bytes = await limitedBody(request, 100000);
        try { transcript = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))?.transcript; } catch { return failure('invalid_request'); }
        if (typeof transcript !== 'string' || transcript.trim().length < 20 || transcript.length > 20000) return failure('invalid_request');
        transcript = transcript.trim();
      } else {
        if (request.headers.get('content-type') !== 'application/octet-stream') return failure('invalid_request');
        language = request.headers.get('x-pip-language') || undefined;
        if (language !== undefined && !/^[a-z]{2,3}$/.test(language)) return failure('invalid_request');
        audio = (await limitedBody(request, MAX_AUDIO_BYTES)).buffer;
        try { validateAudio(audio, 'audio/wav'); } catch { return failure('invalid_request'); }
      }
      const access = await authorize(true);
      if (!access?.ok) return failure(access?.code || 'invalid_access_code');
      lease = access.requestId;
      if (!access.aiConfigured || !access.apiKey) return failure('not_configured');
      let result;
      try {
        result = path === '/v1/analyze' ? await analyze(transcript, { apiKey: access.apiKey, model: access.analysisModel }) : await transcribe({ audio, mimeType: 'audio/wav', language, apiKey: access.apiKey, model: access.transcriptionModel });
      } catch (error) { return failure(upstreamCode(error)); }
      return json(result);
    } catch (error) { return failure(error instanceof BackendError ? error.code : 'backend_error'); }
    finally { if (lease) await rpc('pip_backend_release', { p_request_id: lease }).catch(() => {}); }
  };
}

/** Supabase-provided service credentials stay in the Edge Function. */
export function createSupabaseRpc({ projectUrl, serviceRoleKey, fetchImpl = fetch }) {
  const url = new URL(projectUrl);
  if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', 'kong'].includes(url.hostname)) throw new Error('Use a Supabase HTTPS project URL.');
  if (!serviceRoleKey) throw new Error('Supabase service credentials are unavailable.');
  return async (name, parameters) => {
    if (!['pip_backend_authorize', 'pip_backend_authorize_google', 'pip_backend_release'].includes(name)) throw new Error('Unsupported backend RPC.');
    const response = await fetchImpl(`${url.origin}/rest/v1/rpc/${name}`, { method: 'POST', headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(parameters), signal: AbortSignal.timeout(10000), redirect: 'error' });
    if (!response.ok) throw new Error('Backend authorization storage is unavailable.');
    return await response.json();
  };
}
