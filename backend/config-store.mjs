import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const MODEL = /^[a-zA-Z0-9._-]{1,100}$/;
const newToken = () => randomBytes(32).toString('base64url');

export function validateConfigUpdate(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Send a settings object.');
  if (Object.keys(value).some((key) => !['apiKey', 'analysisModel', 'transcriptionModel', 'rotateClientToken'].includes(key))) throw new Error('Unknown backend setting.');
  const update = {};
  if (value.apiKey !== undefined) {
    if (typeof value.apiKey !== 'string' || value.apiKey.length > 2048 || /\s/.test(value.apiKey.trim())) throw new Error('Enter a valid API key without spaces.');
    if (value.apiKey.trim()) update.apiKey = value.apiKey.trim();
  }
  for (const key of ['analysisModel', 'transcriptionModel']) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== 'string' || !MODEL.test(value[key])) throw new Error('Enter a valid model name.');
      update[key] = value[key];
    }
  }
  if (value.rotateClientToken !== undefined && typeof value.rotateClientToken !== 'boolean') throw new Error('Invalid connection-code option.');
  if (value.rotateClientToken) update.clientToken = newToken();
  return update;
}

/** Private server-side storage. No environment variables or desktop bundle secrets. */
export async function openConfigStore(directory) {
  const dataDir = resolve(directory);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dataDir)).isDirectory()) throw new Error('Choose a dedicated backend data directory.');
  await chmod(dataDir, 0o700);
  const file = join(dataDir, 'settings.json');
  let config;
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 16384) throw new Error('Invalid backend settings file.');
    const stored = JSON.parse(await readFile(file, 'utf8'));
    if (!stored || typeof stored !== 'object' || stored.version !== 1 || typeof stored.clientToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(stored.clientToken)) throw new Error('Invalid backend settings file.');
    const checked = validateConfigUpdate({ apiKey: stored.apiKey, analysisModel: stored.analysisModel, transcriptionModel: stored.transcriptionModel });
    if (!checked.analysisModel || !checked.transcriptionModel) throw new Error('Invalid backend settings file.');
    config = { version: 1, apiKey: '', ...checked, clientToken: stored.clientToken };
    await chmod(file, 0o600);
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Backend settings could not be loaded. Check the private data directory; existing settings were not overwritten.');
    config = { version: 1, apiKey: '', analysisModel: 'gpt-4o-mini', transcriptionModel: 'gpt-transcribe', clientToken: newToken() };
    await writeFile(file, JSON.stringify(config, null, 2), { flag: 'wx', mode: 0o600 });
  }
  let pending = Promise.resolve();
  return {
    get: () => ({ ...config }),
    update(value) {
      const patch = validateConfigUpdate(value);
      const work = pending.then(async () => {
        const next = { ...config, ...patch };
        const temporary = join(dataDir, `.settings-${randomBytes(12).toString('hex')}.tmp`);
        try {
          await writeFile(temporary, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600 });
          await rename(temporary, file);
          config = next;
          return { ...config };
        } finally { await unlink(temporary).catch(() => {}); }
      });
      pending = work.catch(() => {});
      return work;
    },
  };
}
