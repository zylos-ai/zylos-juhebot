import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createApiClient } from '../src/lib/api-client.js';
import { createOpenMediaBackend } from '../src/lib/media/cdn-open.js';
import { MAX_MEDIA_BYTES, pruneIncomingMedia, saveIncomingMedia } from '../src/lib/media/download-guard.js';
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

test('missing download byte transport fails without an API call', async () => {
  let calls = 0;
  const backend = createOpenMediaBackend({ call: async () => { calls += 1; } });
  await assert.rejects(backend.open({ account, kind: 'file', msgFields: credentials, maxBytes: size }), {
    code: 'UPSTREAM', retryable: false,
  });
  await assert.rejects(backend.open({ account, kind: 'file', msgFields: credentials, maxBytes: size - 1 }), {
    code: 'TOO_LARGE', retryable: false,
  });
  assert.equal(calls, 0);
});

test('the bounded stream stops immediately on overrun or inconsistent declared size', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'juhebot-media-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  let reads = 0;
  let declaredSize = size;
  let cancelled = false;
  const stream = { [Symbol.asyncIterator]() {
    return {
      async next() {
        reads += 1;
        if (reads > 1) throw new Error('guard should have stopped the stream');
        return { done: false, value: Buffer.alloc(size + 1) };
      },
      async return() { cancelled = true; return { done: true }; },
    };
  } };
  const backend = { open: async () => ({ stream, declaredSize }) };
  const input = { directory, account, kind: 'file', msgFields: credentials, messageId: '42', downloader: backend };
  await assert.rejects(saveIncomingMedia(input), { code: 'SIZE_MISMATCH' });
  assert.equal(reads, 1);
  assert.equal(cancelled, true);
  reads = 0;
  declaredSize = size + 1;
  await assert.rejects(saveIncomingMedia(input), { code: 'SIZE_MISMATCH' });
  assert.equal(reads, 0);
  assert.deepEqual(await readdir(directory), []);
});

test('media retention leaves recent files and files with unrelated names alone', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'juhebot-media-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const expired = 'juhebot-1000-abc.pdf';
  const recent = 'juhebot-2000-abc.pdf';
  const other = 'unrelated.pdf';
  for (const file of [expired, recent, other]) await writeFile(path.join(directory, file), '');
  const now = Date.now();
  const yesterday = new Date(now - 86_400_001);
  for (const file of [expired, other]) await utimes(path.join(directory, file), yesterday, yesterday);
  await pruneIncomingMedia(directory, now, 1);
  assert.deepEqual((await readdir(directory)).sort(), [recent, other].sort());
});

test('media upload classifies missing fields and upstream outcomes and includes the outbound file name', async () => {
  const requests = [];
  let reply = imageUpload;
  let outcome;
  const backend = createOpenMediaBackend({ call: async request => {
    requests.push(request);
    if (outcome) throw Object.assign(new Error('mock failure'), { outcome });
    return reply;
  } });
  const input = { account, kind: 'image', size, fileName: 'fixture.pdf', publicUrl: 'https://example.invalid/media' };
  for (const field of ['file_id', 'aes_key', 'file_md5', 'image_width', 'image_height']) {
    reply = { ...imageUpload, [field]: undefined };
    await assert.rejects(backend.upload(input), { code: 'INVALID_RESPONSE', retryable: false });
  }
  reply = imageUpload;
  const file = await backend.upload({ ...input, kind: 'file' });
  assert.equal(file.sendFields.file_name, 'fixture.pdf');
  assert.equal(requests.at(-1).data.file_type, 5);
  outcome = 'unknown';
  await assert.rejects(backend.upload(input), { code: 'UPSTREAM', retryable: true });
  outcome = 'rejected';
  await assert.rejects(backend.upload(input), { code: 'UPSTREAM', retryable: false });
});

test('the provider client accepts flat upload metadata and uses a longer timeout only for uploads', async t => {
  const stateDirectory = await mkdtemp(path.join(os.tmpdir(), 'juhebot-api-'));
  t.after(() => rm(stateDirectory, { force: true, recursive: true }));
  const config = { account, api_base: 'https://example.invalid', app_key: 'fake-key', app_secret: 'fake-secret' };
  const durations = [];
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => {
    durations.push(ms);
    return timeout(ms);
  });
  let body = imageUpload;
  const call = createApiClient({ getConfig: () => config, stateDirectory,
    transport: async () => ({ status: 200, json: async () => body }),
  });
  assert.deepEqual(await call({ caller: 'worker', endpoint: '/cloud/cdn_upload' }), imageUpload);
  body = { baseResponse: { ret: 0 } };
  await call({ caller: 'worker', endpoint: '/msg/send_text' });
  assert.deepEqual(durations, [125_000, 10_000]);
});
