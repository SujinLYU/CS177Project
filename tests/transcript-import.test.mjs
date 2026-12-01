import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_TRANSCRIPT_FILE_BYTES, parseTranscriptFile, readTranscriptFile } from '../desktop/transcript-import.mjs';

const notes = 'Maya: Please send the design team a follow-up email.\n李明：请安排下周的会议。';

test('imports UTF-8 text and subtitle transcripts without losing names, punctuation or source timestamps', () => {
  for (const fileName of ['meeting.txt', 'meeting.MD', 'meeting.vtt', 'meeting.srt']) {
    const text = fileName.endsWith('vtt') || fileName.endsWith('srt') ? `00:00:01.000 --> 00:00:05.000\n${notes}` : notes;
    const result = parseTranscriptFile(Buffer.from(`\ufeff${text}\n`, 'utf8'), fileName);
    assert.equal(result.text, text);
    assert.equal(result.fileName, fileName);
  }
});

test('rejects unsupported, binary, invalid UTF-8, empty and oversized files before analysis', () => {
  assert.throws(() => parseTranscriptFile(Buffer.from(notes), 'meeting.pdf'), /\.txt.*\.md.*\.vtt.*\.srt/);
  assert.throws(() => parseTranscriptFile(Buffer.from(`${notes}\0`), 'meeting.txt'), /text transcript/);
  assert.throws(() => parseTranscriptFile(Buffer.from([0xff, 0xfe, 0x61]), 'meeting.txt'), /UTF-8/);
  assert.throws(() => parseTranscriptFile(Buffer.from('   '), 'meeting.txt'), /20 characters/);
  assert.throws(() => parseTranscriptFile(Buffer.from('a'.repeat(20001)), 'meeting.txt'), /20,000/);
  assert.throws(() => parseTranscriptFile(Buffer.alloc(MAX_TRANSCRIPT_FILE_BYTES + 1), 'meeting.txt'), /too large/);
  assert.equal(parseTranscriptFile(Buffer.from('a'.repeat(20000)), 'meeting.txt').text.length, 20000);
});

test('reads the selected local file only and never reveals its private path in errors', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pip-transcript-import-'));
  try {
    const filePath = join(directory, 'meeting.txt');
    await writeFile(filePath, notes);
    assert.deepEqual(await readTranscriptFile(filePath), { text: notes, fileName: 'meeting.txt' });
    await writeFile(join(directory, 'large.txt'), Buffer.alloc(MAX_TRANSCRIPT_FILE_BYTES + 1));
    await assert.rejects(readTranscriptFile(join(directory, 'large.txt')), /too large/);
    await assert.rejects(readTranscriptFile(directory), /file rather than a folder/);
    await assert.rejects(readTranscriptFile(join(directory, 'missing-private-name.txt')), (error) => {
      assert.match(error.message, /could not be read/);
      assert.ok(!error.message.includes(directory));
      assert.ok(!error.message.includes('missing-private-name'));
      return true;
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
