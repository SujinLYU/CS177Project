import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { openConfigStore } from './config-store.mjs';
import { createBackendServer } from './server.mjs';

export function parseArguments(args) {
  const options = { host: '127.0.0.1', port: 4174, dataDir: fileURLToPath(new URL('../.pip-backend', import.meta.url)) };
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]; const value = args[i + 1];
    if (!['--host', '--port', '--data-dir'].includes(name) || !value) throw new Error('Use --host, --port, and --data-dir followed by their values.');
    if (name === '--host') options.host = value;
    if (name === '--port') options.port = Number(value);
    if (name === '--data-dir') options.dataDir = resolve(value);
  }
  if (!['127.0.0.1', '::1', 'localhost', '0.0.0.0', '::'].includes(options.host)) throw new Error('Choose a loopback host or 0.0.0.0 / :: for a server behind HTTPS.');
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error('Choose a port between 1 and 65535.');
  return options;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArguments(process.argv.slice(2));
    const store = await openConfigStore(options.dataDir);
    const server = createBackendServer({ store, bindHost: options.host });
    server.on('error', (error) => { console.error(error.code === 'EADDRINUSE' ? 'The backend port is already in use. Choose another --port.' : 'The backend could not start. Check the listen address and private data directory.'); process.exitCode = 1; });
    server.listen(options.port, options.host, () => {
      const local = ['127.0.0.1', 'localhost', '::1'].includes(options.host);
      console.log(local ? `Pip backend is ready. Open http://${options.host === '::1' ? '[::1]' : options.host}:${options.port}/setup to configure it.` : `Pip backend is listening on port ${options.port}. Local setup is disabled on public listeners; place this service behind HTTPS.`);
    });
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(); server.closeIdleConnections(); });
  } catch { console.error('Pip backend could not load its settings or command-line options. Existing settings were not changed.'); process.exitCode = 1; }
}
