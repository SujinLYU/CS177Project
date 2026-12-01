import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readGoogleDesktopDownload, configForGooglePackage } from '../scripts/google-owner-config.mjs';

const clientId = '123456-synthetic.apps.googleusercontent.com';
const clientSecret = 'synthetic-desktop-registration';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pip-google-owner-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'desktop'));
  return root;
}
test('imports only Desktop app registration fields and rejects web clients without exposing content', async (t) => {
  const root = await fixture(t); const file = join(root, 'download.json');
  await writeFile(file, JSON.stringify({ installed: { client_id: clientId, client_secret: clientSecret, token_uri: 'https://attacker.invalid', extra: 'not imported' } }));
  assert.deepEqual(await readGoogleDesktopDownload(file), { clientId, clientSecret });
  await writeFile(file, JSON.stringify({ web: { client_id: clientId, client_secret: clientSecret } }));
  await assert.rejects(readGoogleDesktopDownload(file), (error) => /Desktop app/.test(error.message) && !error.message.includes(clientSecret));
  await writeFile(file, '{"secret":"hidden-value", invalid');
  await assert.rejects(readGoogleDesktopDownload(file), (error) => /not valid JSON/.test(error.message) && !error.message.includes('hidden-value'));
});
test('package config requires matching owner registration and never copies extra fields', async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, 'desktop/google-config.json'), JSON.stringify({ clientId }));
  await assert.rejects(configForGooglePackage(root), /Import the Google Desktop app JSON/);
  await writeFile(join(root, 'desktop/.google-client.json'), JSON.stringify({ clientId, clientSecret, refreshToken: 'must-not-copy' }));
  assert.deepEqual(await configForGooglePackage(root), { clientId, clientSecret });
  await writeFile(join(root, 'desktop/.google-client.json'), JSON.stringify({ clientId: 'other.apps.googleusercontent.com', clientSecret }));
  await assert.rejects(configForGooglePackage(root), /different client/);
  await writeFile(join(root, 'desktop/google-config.json'), JSON.stringify({ clientId: '' }));
  assert.deepEqual(await configForGooglePackage(root), { clientId: '' });
});
