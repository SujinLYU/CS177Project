export const MAX_TRANSCRIPTION_BYTES = 24 * 1024 * 1024;
const MAX_ERROR_BYTES = 8192;
const ERROR_CODES = new Set([
  'invalid_api_key', 'model_not_found', 'model_not_available', 'model_access_denied',
  'permission_denied', 'insufficient_permissions', 'unsupported_country_region_territory',
  'insufficient_quota', 'credit_balance_exhausted', 'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded', 'organization_usage_limit_exceeded',
  'rate_limit_exceeded', 'rate_limit_error', 'slow_down',
]);

/** Read a small diagnostic envelope, never forwarding provider messages or IDs. */
async function errorCodes(response) {
  if (!response.body?.getReader) return new Set();
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_ERROR_BYTES) {
        void reader.cancel().catch(() => {});
        return new Set();
      }
      chunks.push(value);
    }
    const content = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { content.set(chunk, offset); offset += chunk.byteLength; }
    const payload = JSON.parse(new TextDecoder().decode(content));
    return new Set([payload?.error?.code, payload?.error?.type].filter((code) => typeof code === 'string' && ERROR_CODES.has(code)));
  } catch { return new Set(); }
  finally { reader.releaseLock(); }
}

function providerError(status, codes) {
  const retained = ' Your audio is retained for retry; save audio before restarting Pip.';
  if (status === 401) {
    return codes.has('invalid_api_key')
      ? new Error('OpenAI rejected the backend credential (HTTP 401: invalid_api_key). Ask the project owner to replace it in backend setup.' + retained)
      : new Error('OpenAI authentication failed (HTTP 401). Check the active API key, project membership, and key permissions for audio transcription.' + retained);
  }
  if (status === 403) {
    if (codes.has('unsupported_country_region_territory')) return new Error('OpenAI denied access from this country or region (HTTP 403). Check OpenAI API supported countries and regions.' + retained);
    if (['model_not_found', 'model_not_available', 'model_access_denied'].some((code) => codes.has(code))) return new Error('This project cannot access the configured transcription model (HTTP 403). Ask the project owner to check the transcription model in backend setup and the project’s model access.' + retained);
    return new Error('OpenAI denied permission for transcription (HTTP 403). Check this API key’s audio/transcriptions permissions and the project’s model access. If those are enabled, check regional availability.' + retained);
  }
  if (status === 429) {
    if (codes.has('credit_balance_exhausted')) return new Error('OpenAI API credits are exhausted (HTTP 429). Add API credits before retrying; waiting alone will not restore access.' + retained);
    if (codes.has('project_spend_limit_exceeded')) return new Error('The OpenAI project spend limit was reached (HTTP 429). Review the project’s billing limits before retrying.' + retained);
    if (codes.has('organization_spend_limit_exceeded')) return new Error('The OpenAI organization spend limit was reached (HTTP 429). Review the organization’s billing limits before retrying.' + retained);
    if (codes.has('organization_usage_limit_exceeded')) return new Error('The OpenAI organization usage limit was reached (HTTP 429). Review the approved usage limit before retrying.' + retained);
    if (codes.has('insufficient_quota')) return new Error('OpenAI API quota is exhausted (HTTP 429). Check API credits and project or organization limits before retrying; repeated retries will not restore quota.' + retained);
    if (['rate_limit_exceeded', 'rate_limit_error', 'slow_down'].some((code) => codes.has(code))) return new Error('The OpenAI transcription rate limit was reached (HTTP 429). Wait before retrying the pending segments and reduce the request rate.' + retained);
    return new Error('The OpenAI transcription rate or quota limit was reached (HTTP 429). Check API billing and limits before retrying the pending segments.' + retained);
  }
  if (status === 404) return new Error('The configured transcription model was not found or is unavailable to this project (HTTP 404). Ask the project owner to check the transcription model in backend setup and project model access.' + retained);
  if (status === 413) return new Error('The transcription service rejected a large audio segment (HTTP 413). Save the recording and retry a shorter segment.');
  if ([400, 422].includes(status)) return new Error(`The transcription request was rejected (HTTP ${status}). Check the configured transcription model, audio format, and language hint.` + retained);
  return new Error(`The transcription service returned HTTP ${status}. Retry after the service recovers.` + retained);
}

/** Only accept the PCM WAV format produced by the capture worklet. */
export function validateAudio(audio, mimeType = 'audio/wav') {
  if (!(audio instanceof ArrayBuffer) || audio.byteLength < 46) throw new Error('The recording segment is empty or invalid.');
  if (audio.byteLength > MAX_TRANSCRIPTION_BYTES) throw new Error('The recording segment is too large. Keep each segment below 24 MB.');
  if (mimeType !== 'audio/wav') throw new Error('Only recorded WAV audio is accepted.');
  const view = new DataView(audio);
  const chars = (offset, length) => String.fromCharCode(...new Uint8Array(audio, offset, length));
  if (chars(0, 4) !== 'RIFF' || chars(8, 4) !== 'WAVE' || chars(12, 4) !== 'fmt ' || chars(36, 4) !== 'data' ||
      view.getUint32(4, true) !== audio.byteLength - 8 || view.getUint32(16, true) !== 16 ||
      view.getUint16(20, true) !== 1 || view.getUint16(22, true) !== 1 ||
      view.getUint32(24, true) !== 16000 || view.getUint32(28, true) !== 32000 ||
      view.getUint16(32, true) !== 2 || view.getUint16(34, true) !== 16 ||
      view.getUint32(40, true) !== audio.byteLength - 44 || (audio.byteLength - 44) % 2) {
    throw new Error('The recording segment must be valid 16 kHz mono PCM16 WAV.');
  }
  return audio;
}

/** Portable backend request. Credentials are supplied from backend-only storage. */
export async function transcribeAudio({ audio, mimeType = 'audio/wav', language, apiKey, model = 'gpt-transcribe', fetchImpl = fetch } = {}) {
  validateAudio(audio, mimeType);
  if (typeof apiKey !== 'string' || !apiKey.trim()) throw new Error('Transcription is not configured. Ask the project owner to finish backend setup. Your recording can still be saved.');
  if (typeof model !== 'string' || !/^[a-zA-Z0-9._-]{1,100}$/.test(model)) throw new Error('The transcription model is invalid. Ask the project owner to check it in backend setup.');
  if (language && (typeof language !== 'string' || !/^[a-z]{2,3}$/.test(language))) throw new Error('Choose a two-letter language code or automatic language detection.');
  const form = new FormData();
  form.append('file', new Blob([audio], { type: mimeType }), 'meeting.wav');
  form.append('model', model);
  // Current gpt-transcribe accepts multilingual hints; older compatible models use language.
  if (language) form.append(model.startsWith('gpt-transcribe') ? 'languages[]' : 'language', language);
  let response;
  try {
    response = await fetchImpl('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form,
      signal: AbortSignal.timeout(60000),
    });
  } catch (error) {
    if (['TimeoutError', 'AbortError'].includes(error?.name)) throw new Error('Transcription timed out. Retry this segment when the connection is ready; your recording has not been discarded.');
    throw new Error('Could not reach the transcription service. Check your connection, then retry the pending segments.');
  }
  if (!response.ok) {
    throw providerError(response.status, await errorCodes(response));
  }
  try {
    const payload = await response.json();
    if (!payload || typeof payload.text !== 'string' || payload.text.length > 100000) throw new Error('Invalid transcript');
    return { text: payload.text.trim() };
  } catch (error) {
    if (['TimeoutError', 'AbortError'].includes(error?.name)) throw new Error('Transcription timed out while receiving the result. Retry the pending segment.');
    throw new Error('The transcription service returned an invalid transcript. Retry this segment; the audio is still available.');
  }
}
