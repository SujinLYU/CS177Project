import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_STATE_BYTES = 2 * 1024 * 1024;
function storageError() {
  return Object.assign(new Error('Google credentials could not be opened or saved securely. Unlock your system keychain and try again.'), { code: 'storage_unavailable' });
}

/** The complete private OAuth state, including its delivery journal, stays encrypted. */
export function createGoogleStore({ filePath, safeStorage, platform = process.platform }) {
  let pendingWrite = Promise.resolve();
  function requireEncryption() {
    if (!safeStorage?.isEncryptionAvailable() || (platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) throw storageError();
  }
  async function load() {
    await pendingWrite;
    try {
      let raw;
      try { raw = await readFile(filePath, 'utf8'); }
      catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
      if (Buffer.byteLength(raw) > MAX_STATE_BYTES * 2) throw storageError();
      const envelope = JSON.parse(raw);
      if (!envelope || envelope.version !== 1 || typeof envelope.ciphertext !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/u.test(envelope.ciphertext)) throw storageError();
      requireEncryption();
      const plain = safeStorage.decryptString(Buffer.from(envelope.ciphertext, 'base64'));
      if (Buffer.byteLength(plain) > MAX_STATE_BYTES) throw storageError();
      const state = JSON.parse(plain);
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw storageError();
      return state;
    } catch { throw storageError(); }
  }
  async function save(state) {
    let plain;
    try {
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw storageError();
      plain = JSON.stringify(state);
      if (Buffer.byteLength(plain) > MAX_STATE_BYTES) throw storageError();
    } catch { throw storageError(); }
    const operation = pendingWrite.then(async () => {
      let temporary;
      try {
        requireEncryption();
        const ciphertext = safeStorage.encryptString(plain).toString('base64');
        await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
        temporary = `${filePath}.${randomUUID()}.tmp`;
        await writeFile(temporary, JSON.stringify({ version: 1, ciphertext }), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await rename(temporary, filePath);
      } catch { throw storageError(); }
      finally { if (temporary) await rm(temporary, { force: true }).catch(() => {}); }
    });
    // A failed save must reject its caller without poisoning future attempts.
    pendingWrite = operation.catch(() => {});
    await operation;
  }
  return { load, save };
}
