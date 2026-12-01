import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const validClientId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{5,250}\.apps\.googleusercontent\.com$/u.test(value);
export const validClientSecret = (value) => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\s\p{Cc}]/u.test(value);

async function readConfig(filePath) {
  let source;
  try { source = await readFile(filePath, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') throw error; throw new Error('The Google configuration file could not be read.'); }
  if (source.length > 16384) throw new Error('The Google configuration file is too large.');
  try { return JSON.parse(source); }
  catch { throw new Error('The Google configuration file is not valid JSON.'); }
}

/** Read only the two registration values from Google's Desktop app download. */
export async function readGoogleDesktopDownload(filePath) {
  const value = await readConfig(filePath);
  if (!value?.installed || value.web || !validClientId(value.installed.client_id) || !validClientSecret(value.installed.client_secret)) {
    throw new Error('Choose the JSON downloaded for a Google Desktop app OAuth client, containing its client ID and client secret.');
  }
  return { clientId: value.installed.client_id, clientSecret: value.installed.client_secret };
}

/** Packaging puts installed-client registration into the app, never user tokens. */
export async function configForGooglePackage(root) {
  const publicConfig = await readConfig(join(root, 'desktop/google-config.json'));
  if (publicConfig?.clientId === '') return { clientId: '' };
  if (!validClientId(publicConfig?.clientId) || Object.keys(publicConfig).some((key) => key !== 'clientId')) {
    throw new Error('desktop/google-config.json must contain only the public Google client ID.');
  }
  let ownerConfig;
  try { ownerConfig = await readConfig(join(root, 'desktop/.google-client.json')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error('Import the Google Desktop app JSON with npm run google:configure -- --client-file /path/to/download.json before packaging.');
  }
  if (ownerConfig?.clientId !== publicConfig.clientId || !validClientSecret(ownerConfig?.clientSecret)) {
    throw new Error('The local Google Desktop app configuration is incomplete or belongs to a different client. Import the correct Desktop app JSON again.');
  }
  return { clientId: publicConfig.clientId, clientSecret: ownerConfig.clientSecret };
}
