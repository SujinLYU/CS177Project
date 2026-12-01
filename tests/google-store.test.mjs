import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGoogleStore } from '../desktop/google-store.mjs';

async function fixture(t, overrides = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'pip-google-store-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const values = new Map();
  const safeStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value) => { const opaque = `opaque-${values.size}`; values.set(opaque, value); return Buffer.from(opaque); },
    decryptString: (value) => { if (!values.has(value.toString())) throw new Error('private error'); return values.get(value.toString()); },
    ...overrides,
  };
  const filePath = join(folder, 'google-connection.json');
  return { folder, filePath, safeStorage, store: createGoogleStore({ filePath, safeStorage, platform: 'linux' }) };
}

test('Google store encrypts tokens and delivery journal atomically with private file permissions', async (t) => {
  const { store, filePath, folder } = await fixture(t);
  assert.equal(await store.load(), null);
  const state = { tokens: { refreshToken: 'synthetic-refresh-secret', accessToken: 'synthetic-access-secret' }, account: { email: 'person@example.com' }, journal: [{ requestId: 'email-1', status: 'pending' }] };
  await store.save(state);
  assert.deepEqual(await store.load(), state);
  const raw = await readFile(filePath, 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(raw)), ['version', 'ciphertext']);
  assert.doesNotMatch(raw, /synthetic-|person@example|email-1/);
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(folder), ['google-connection.json']);
  const disconnected = { account: null, tokens: null, journal: state.journal };
  await store.save(disconnected);
  assert.deepEqual(await store.load(), disconnected);
});

test('Google store refuses unavailable or plaintext storage and can recover after unlock', async (t) => {
  for (const overrides of [{ isEncryptionAvailable: () => false }, { getSelectedStorageBackend: () => 'basic_text' }]) {
    const { store, safeStorage, folder } = await fixture(t, overrides);
    await assert.rejects(store.save({ tokens: 'secret' }), (error) => error.code === 'storage_unavailable' && !error.message.includes('secret'));
    assert.deepEqual(await readdir(folder), []);
    safeStorage.isEncryptionAvailable = () => true;
    safeStorage.getSelectedStorageBackend = () => 'gnome_libsecret';
    await store.save({ journal: [] });
    assert.deepEqual(await store.load(), { journal: [] });
  }
});

test('Google store rejects corrupt data and does not replace the previous state after a failed save', async (t) => {
  const { store, filePath, safeStorage, folder } = await fixture(t);
  await store.save({ journal: [{ requestId: 'retained' }] });
  const prior = await readFile(filePath, 'utf8');
  safeStorage.encryptString = () => { throw new Error('private-key-material'); };
  await assert.rejects(store.save({ journal: [] }), (error) => error.code === 'storage_unavailable' && !error.message.includes('private-key-material'));
  assert.equal(await readFile(filePath, 'utf8'), prior);
  assert.deepEqual(await readdir(folder), ['google-connection.json']);
  for (const raw of ['not json', '{"version":2,"ciphertext":"eA=="}', '{"version":1,"ciphertext":"eA=="}', '{"version":1,"ciphertext":"bad!"}']) {
    await writeFile(filePath, raw);
    await assert.rejects(store.load(), (error) => error.code === 'storage_unavailable');
  }
});

test('Google store serializes snapshots and bounds private state size', async (t) => {
  const { store } = await fixture(t);
  const first = { journal: [{ status: 'pending' }] };
  const saving = store.save(first);
  first.journal[0].status = 'mutated-after-save';
  await saving;
  assert.equal((await store.load()).journal[0].status, 'pending');
  await Promise.all([store.save({ revision: 1 }), store.save({ revision: 2 })]);
  assert.deepEqual(await store.load(), { revision: 2 });
  await assert.rejects(store.save({ excess: 'x'.repeat(2 * 1024 * 1024) }), (error) => error.code === 'storage_unavailable');
  assert.deepEqual(await store.load(), { revision: 2 });
});
