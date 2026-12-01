import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeTranscript, validateTranscript } from './extension/lib/analyzer.mjs';
import { analyzeWithAI, HttpError } from './extension/lib/ai-analysis.mjs';
export { analyzeWithAI, validateAIResult } from './extension/lib/ai-analysis.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), 'extension');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json; charset=utf-8' };
function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(data));
}

function allowedRequest(req, extensionId) {
  const port = req.socket.localPort;
  if (![ `localhost:${port}`, `127.0.0.1:${port}` ].includes(req.headers.host)) return false;
  const origin = req.headers.origin;
  if (!origin) return !req.headers['sec-fetch-site'] || ['none', 'same-origin'].includes(req.headers['sec-fetch-site']);
  const allowed = [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
  if (/^[a-p]{32}$/.test(extensionId || '')) allowed.push(`chrome-extension://${extensionId}`);
  return allowed.includes(origin);
}

async function bodyJson(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    throw new HttpError(415, 'Use Content-Type: application/json.');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 100000) throw new HttpError(413, 'Request is too large. Keep notes under 20,000 characters.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'Request body must be valid JSON.'); }
}

/** Exported to test the HTTP boundary without starting a second long-running process. */
export function createAppServer({ apiKey = '', model = 'gpt-4o-mini', extensionId, fetchImpl = fetch } = {}) {
  let aiRunning = false;
  const server = createServer(async (req, res) => {
    try {
      if (!allowedRequest(req, extensionId)) throw new HttpError(403, 'Origin not allowed. Only the configured browser extension can access this local preview server.');
      if (req.headers.origin) {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        res.setHeader('Vary', 'Origin');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
        res.end(); return;
      }
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/api/health' && req.method === 'GET') {
        json(res, 200, { ok: true, aiConfigured: Boolean(apiKey) }); return;
      }
      if (url.pathname === '/api/analyze' && req.method === 'POST') {
        const data = await bodyJson(req);
        if (!data || typeof data !== 'object' || !['demo', 'ai'].includes(data.mode)) throw new HttpError(400, 'Choose a mode: demo or ai.');
        let transcript;
        try { transcript = validateTranscript(data.transcript); }
        catch (error) { throw new HttpError(400, error.message); }
        if (data.mode === 'demo') { json(res, 200, analyzeTranscript(transcript)); return; }
        if (aiRunning) throw new HttpError(429, 'An AI analysis is already running. Please wait for it to finish.');
        aiRunning = true;
        try { json(res, 200, await analyzeWithAI(transcript, { apiKey, model, fetchImpl })); }
        finally { aiRunning = false; }
        return;
      }
      if (url.pathname.startsWith('/api/')) throw new HttpError(404, 'Endpoint not found.');
      if (!['GET', 'HEAD'].includes(req.method)) throw new HttpError(405, 'Method not allowed.');
      let decoded;
      try { decoded = decodeURIComponent(url.pathname); }
      catch { throw new HttpError(400, 'Invalid path.'); }
      if (decoded.includes('\0') || decoded.split('/').some((part) => part.startsWith('.'))) throw new HttpError(404, 'File not found.');
      const candidate = resolve(ROOT, decoded === '/' ? 'index.html' : `.${decoded}`);
      if (!candidate.startsWith(`${ROOT}${sep}`) || !MIME[extname(candidate)]) throw new HttpError(404, 'File not found.');
      let path;
      let content;
      try {
        path = await realpath(candidate);
        if (!path.startsWith(`${ROOT}${sep}`)) throw new Error('Outside public folder');
        content = await readFile(path);
      } catch { throw new HttpError(404, 'File not found.'); }
      res.writeHead(200, { 'Content-Type': MIME[extname(path)], 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
      res.end(req.method === 'HEAD' ? undefined : content);
    } catch (error) {
      if (!res.headersSent) json(res, error.status || 500, { error: error.status ? error.message : 'Unexpected server error. Try again.' });
      else res.end();
    }
  });
  server.requestTimeout = 60000;
  server.headersTimeout = 10000;
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const portArgument = args.length === 0 ? '4173' : args.length === 2 && args[0] === '--port' ? args[1] : null;
  const port = Number(portArgument);
  if (!portArgument || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Use --port with an integer between 1 and 65535.');
  const server = createAppServer();
  server.listen(port, '127.0.0.1', () => console.log(`Pip web preview: http://localhost:${port} · Local rules demo. Use the desktop app and Pip backend for AI.`));
  server.on('error', (error) => { console.error(error.code === 'EADDRINUSE' ? `Port ${port} is already in use. Choose another with --port.` : error.message); process.exitCode = 1; });
}
