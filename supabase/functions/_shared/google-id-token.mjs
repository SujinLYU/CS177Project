import { PIP_GOOGLE_CLIENT_ID } from './google-auth-config.mjs';

const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const MAX_JWKS_BYTES = 65536;
const RETRY_INTERVAL_MS = 60000;
export class GoogleAuthError extends Error {
  constructor(code = 'google_auth_required') { super(code === 'google_auth_unavailable' ? 'Google sign-in verification is temporarily unavailable.' : 'Sign in to Google again to continue.'); this.name = 'GoogleAuthError'; this.code = code; }
}
const invalid = () => new GoogleAuthError();
const unavailable = () => new GoogleAuthError('google_auth_unavailable');
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
function decode(value, maxBytes) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1 || value.length > Math.ceil(maxBytes * 4 / 3)) throw invalid();
  let binary;
  try { binary = atob(value.replace(/-/g, '+').replace(/_/g, '/')); } catch { throw invalid(); }
  if (binary.length > maxBytes || btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_') !== value) throw invalid();
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
function parsePart(value, maxBytes) {
  try { const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decode(value, maxBytes))); if (!object(parsed)) throw invalid(); return parsed; } catch { throw invalid(); }
}
function claimsValid(claims, seconds) {
  const aud = Array.isArray(claims.aud) && claims.aud.length === 1 ? claims.aud[0] : claims.aud;
  return ['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss)
    && aud === PIP_GOOGLE_CLIENT_ID && (claims.azp === undefined || claims.azp === PIP_GOOGLE_CLIENT_ID)
    && Number.isSafeInteger(claims.exp) && Number.isSafeInteger(claims.iat) && claims.exp > seconds
    && claims.iat <= seconds + 60 && claims.iat > 0 && claims.exp > claims.iat && claims.exp - claims.iat <= 7200
    && (claims.nbf === undefined || (Number.isSafeInteger(claims.nbf) && claims.nbf <= seconds + 30))
    && typeof claims.sub === 'string' && /^[A-Za-z0-9_-]{1,255}$/.test(claims.sub)
    && claims.email_verified === true && typeof claims.email === 'string' && claims.email.length <= 254
    && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}$/.test(claims.email);
}
async function readKeys(response) {
  if (!response.ok) throw unavailable();
  const contentLength = response.headers.get('content-length');
  if (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_JWKS_BYTES)) throw unavailable();
  const reader = response.body?.getReader(); if (!reader) throw unavailable();
  const chunks = []; let length = 0;
  try {
    while (true) { const { done, value } = await reader.read(); if (done) break; length += value.byteLength; if (length > MAX_JWKS_BYTES) { await reader.cancel(); throw unavailable(); } chunks.push(value); }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let payload;
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw unavailable(); }
  if (!object(payload) || !Array.isArray(payload.keys) || payload.keys.length < 1 || payload.keys.length > 12) throw unavailable();
  return payload.keys;
}

/** Pure Web APIs for both Supabase/Deno and Node tests. No token leaves this verifier. */
export function createGoogleIdTokenVerifier({ fetchImpl = fetch, now = Date.now } = {}) {
  let keys = new Map(); let expiresAt = 0; let lastAttempt = -Infinity; let inFlight;
  async function refresh() {
    if (inFlight) return inFlight;
    if (now() - lastAttempt < RETRY_INTERVAL_MS) throw unavailable();
    lastAttempt = now();
    inFlight = (async () => {
      try {
        const response = await fetchImpl(JWKS_URL, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { Accept: 'application/json' } });
        const jwks = await readKeys(response); const imported = new Map();
        for (const jwk of jwks) {
          if (!object(jwk) || jwk.kty !== 'RSA' || (jwk.alg !== undefined && jwk.alg !== 'RS256') || (jwk.use !== undefined && jwk.use !== 'sig') || typeof jwk.kid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(jwk.kid) || imported.has(jwk.kid) || jwk.d !== undefined) throw unavailable();
          const modulus = decode(jwk.n, 512); decode(jwk.e, 8);
          if (modulus.length < 256) throw unavailable();
          const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
          imported.set(jwk.kid, key);
        }
        const cacheControl = response.headers.get('cache-control') || '';
        const maxAge = Number(cacheControl.match(/(?:^|[,\s])max-age=(\d+)(?:[,\s]|$)/i)?.[1] ?? 300);
        const age = Number(response.headers.get('age') || 0);
        const lifetime = /(?:^|[,\s])no-store(?:[,\s]|$)/i.test(cacheControl) ? 0 : Math.max(0, Math.min(3600, maxAge - (Number.isFinite(age) ? age : 0)));
        keys = imported; expiresAt = now() + lifetime * 1000;
      } catch { throw unavailable(); }
    })();
    try { await inFlight; } finally { inFlight = undefined; }
  }
  return async function verify(idToken) {
    if (typeof idToken !== 'string' || idToken.length > 16384) throw invalid();
    const parts = idToken.split('.'); if (parts.length !== 3) throw invalid();
    const header = parsePart(parts[0], 1024); const claims = parsePart(parts[1], 8192); const signature = decode(parts[2], 512);
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(header.kid) || (header.typ !== undefined && header.typ !== 'JWT') || ['crit', 'jku', 'jwk', 'x5u', 'b64'].some((field) => Object.hasOwn(header, field)) || signature.length < 256 || !claimsValid(claims, Math.floor(now() / 1000))) throw invalid();
    if (now() >= expiresAt) await refresh();
    else if (!keys.has(header.kid) && now() - lastAttempt >= RETRY_INTERVAL_MS) await refresh();
    const key = keys.get(header.kid); if (!key) throw invalid();
    let verified = false;
    try { verified = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, new TextEncoder().encode(`${parts[0]}.${parts[1]}`)); } catch { throw invalid(); }
    // Recheck time after remote key retrieval/signature work.
    if (!verified || !claimsValid(claims, Math.floor(now() / 1000))) throw invalid();
    return { sub: claims.sub, email: claims.email.toLowerCase() };
  };
}
