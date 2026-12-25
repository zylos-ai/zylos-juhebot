import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createOpenMediaBackend } from '../src/lib/media/cdn-open.js';
import { MAX_MEDIA_BYTES, saveIncomingMedia } from '../src/lib/media/download-guard.js';
import { credentials, imageUpload } from './fixtures/media.js';

const account = { guid: 'fake-guid' };
const size = credentials.file_size;

test('open media upload maps the documented response fields and requires an accurate file size', async () => {
  const requests = [];
  const backend = createOpenMediaBackend({ call: async request => { requests.push(request); return imageUpload; } });
  const input = { account, kind: 'image', size, fileName: 'picture.png', publicUrl: 'https://example.invalid/image' };
  const result = await backend.upload(input);
  assert.deepEqual(result, {
    ref: credentials.file_id,
    sendFields: { file_id: credentials.file_id, aes_key: credentials.aes_key, file_md5: 'fake-md5',
      file_size: size, thumb_width: 64, thumb_height: 80, thumb_file_size: size },
  });
  assert.equal(requests[0].data.file_type, 2);
  assert.equal(requests[0].expectedGuid, account.guid);
  await assert.rejects(backend.upload({ ...input, size: 6 }), { code: 'SIZE_MISMATCH', retryable: false });
});

test('the download adapter streams only authorized bytes and removes partial output on failure', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'juhebot-media-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  let parts = [];
  let closed = false;
  const backend = createOpenMediaBackend({ openDownload: async request => {
    // Hanson/wechat-agent manual/recipes.md §3.2 documents the request fields.
    // The byte stream is a local interface fixture, independent of the unverified wire response.
    assert.equal(request.data.file_type, 5);
    assert.equal(request.data.file_size, size);
    const stream = Readable.from(parts, { objectMode: false });
    stream.on('close', () => { closed = true; });
    return { stream, declaredSize: size };
  } });
  const input = { directory, account, kind: 'file', msgFields: credentials, messageId: '42', downloader: backend };
  await assert.rejects(saveIncomingMedia(input), { code: 'EMPTY', retryable: false });
  parts = [Buffer.from('abc'), Buffer.from('def')];
  closed = false;
  await assert.rejects(saveIncomingMedia(input), { code: 'SIZE_MISMATCH', retryable: false });
  assert.equal(closed, true);
  assert.deepEqual(await readdir(directory), []);
  await assert.rejects(saveIncomingMedia({
    ...input, msgFields: { ...credentials, file_size: MAX_MEDIA_BYTES + 1 },
  }), { code: 'TOO_LARGE', retryable: false });
  parts = [Buffer.from('%PDF-')];
  const file = await saveIncomingMedia(input);
  assert.match(path.basename(file), /^juhebot-.+\.pdf$/);
  assert.equal(await readFile(file, 'utf8'), '%PDF-');
});

test('the production download path submits the documented request and fails closed when the byte source is unknown', async () => {
  let download;
  const backend = createOpenMediaBackend({ call: async request => {
    download = request;
    return { errcode: 0, size };
  } });
  await assert.rejects(backend.open({ account, kind: 'file', msgFields: credentials, maxBytes: size }), {
    code: 'UPSTREAM', retryable: false,
  });
  assert.deepEqual(download, { caller: 'dispatcher', endpoint: '/cloud/cdn_download', expectedGuid: account.guid,
    data: { ...credentials, file_type: 5 } });
});
