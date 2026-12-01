import { open } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { validateTranscript } from '../extension/lib/analyzer.mjs';

export const TRANSCRIPT_EXTENSIONS = ['txt', 'md', 'vtt', 'srt'];
export const MAX_TRANSCRIPT_FILE_BYTES = 256 * 1024;

class TranscriptImportError extends Error {}

/** Parse a selected text file without reading other files or sending data. */
export function parseTranscriptFile(bytes, fileName) {
  if (typeof fileName !== 'string' || !TRANSCRIPT_EXTENSIONS.includes(extname(fileName).slice(1).toLowerCase())) {
    throw new TranscriptImportError('Choose a transcript saved as .txt, .md, .vtt, or .srt.');
  }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_TRANSCRIPT_FILE_BYTES) {
    throw new TranscriptImportError('This transcript file is too large. Choose a text file under 256 KB and 20,000 characters.');
  }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new TranscriptImportError('This file is not UTF-8 text. Export your transcript as a UTF-8 .txt file and try again.'); }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
    throw new TranscriptImportError('This file does not look like a text transcript. Export it as a UTF-8 .txt file and try again.');
  }
  try { text = validateTranscript(text); }
  catch (error) { throw new TranscriptImportError(error.message); }
  return { text, fileName: basename(fileName) };
}

/** Read only the native dialog's selected file, with a strict byte bound. */
export async function readTranscriptFile(filePath) {
  let file;
  try {
    file = await open(filePath, 'r');
    const stat = await file.stat();
    if (!stat.isFile()) throw new TranscriptImportError('Choose a transcript file rather than a folder.');
    if (stat.size > MAX_TRANSCRIPT_FILE_BYTES) throw new TranscriptImportError('This transcript file is too large. Choose a text file under 256 KB and 20,000 characters.');
    const buffer = Buffer.alloc(MAX_TRANSCRIPT_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return parseTranscriptFile(buffer.subarray(0, length), basename(filePath));
  } catch (error) {
    if (error instanceof TranscriptImportError) throw error;
    throw new TranscriptImportError('The transcript file could not be read. Check that it is available on this device and try again.');
  } finally { await file?.close(); }
}
