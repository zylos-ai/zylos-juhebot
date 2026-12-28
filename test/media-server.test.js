import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openMediaServer } from '../src/lib/media-server.js';
import { createOutbox } from '../src/lib/outbox.js';

const BASE = 'https://example.invalid';
const CONTENT = 'fake media bytes';

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'juhebot-media-server-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let now = Date.now();
  const openServer = () => openMediaServer({ directory, clock: () => now, getPublicUrl: () => base });
  let base = BASE;
  let handler = await openServer();
  const server = createServer((req, res) => handler.handle(req, res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  const filename = path.join(directory, 'source.txt');
  await writeFile(filename, CONTENT);
  const job = await createOutbox(directory).enqueue({
    address: {}, guid: 'fake-guid', texts: [],
    attachments: [{ path: filename, kind: 'file', name: 'example.txt' }], ttl: 60_000,
  });

  return {
    staged: createOutbox(directory).attachmentPath(job, job.attachments[0]),
    source: filename,
    tokenFile: path.join(directory, 'state', 'media-tokens.json'),
    setBase(value) { base = value; },
    stage: upload => handler.withDownload({ job, attachment: job.attachments[0] }, upload),
    request: (url, options = {}) => new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port: server.address().port, path: new URL(url).pathname,
        method: options.method ?? 'GET', headers: options.headers, timeout: 1000,
      }, res => {
        if (options.disconnect) {
          res.once('data', () => { res.destroy(); resolve({ status: res.statusCode }); });
          return;
        }
        const chunks = [];
        res.on('error', reject);
        res.on('data', chunk => chunks.push(chunk));
        res.once('end', () =>
          resolve({ status: res.statusCode, length: Number(res.headers['content-length']), body: Buffer.concat(chunks).toString() }));
      });
      req.on('error', error => {
        if (!options.disconnect || error.code !== 'ECONNRESET') reject(error);
      });
      req.on('timeout', () => req.destroy(new Error('mock request timed out')));
      req.end();
    }),
    advance(ms) { now += ms; },
    async restart() { handler = await openServer(); },
  };
}

test('live download tokens support HEAD, Range fallback, concurrency and a disconnected reader', async t => {
  const f = await fixture(t);
  let downloadedUrl;
  await f.stage(async url => {
    downloadedUrl = url;
    const head = await f.request(url, { method: 'HEAD' });
    assert.deepEqual(head, { status: 200, length: CONTENT.length, body: '' });
    const replies = await Promise.all([
      f.request(url), f.request(url, { headers: { Range: 'bytes=0-1' } }), f.request(url, { disconnect: true }),
    ]);
    assert.deepEqual(replies.slice(0, 2), Array(2).fill({ status: 200, length: CONTENT.length, body: CONTENT }));
    assert.equal(replies[2].status, 200);
    assert.equal((await f.request(url)).body, CONTENT);
  });
  assert.equal((await f.request(downloadedUrl)).status, 404);
});

test('expired, failed, and pre-restart upload tokens all return 404', async t => {
  const f = await fixture(t);
  let failedUrl;
  await assert.rejects(f.stage(async url => {
    failedUrl = url;
    assert.equal((await f.request(url)).status, 200);
    throw new Error('mock upload failure');
  }), /mock upload failure/);
  assert.equal((await f.request(failedUrl)).status, 404);

  let obsolete;
  await assert.rejects(f.stage(async url => {
    obsolete = url;
    assert.equal((await f.request(url)).status, 200);
    await f.restart();
    assert.equal((await f.request(url)).status, 404);
    throw new Error('mock upstream failure');
  }), /mock upstream failure/);
  await f.stage(async url => {
    assert.notEqual(url, obsolete);
    assert.equal((await f.request(url)).status, 200);
    f.advance(600_000);
    assert.equal((await f.request(url)).status, 404);
  });
});

test('restart clears corrupt token state and revokes existing download URLs', async t => {
  const f = await fixture(t);
  await f.stage(async url => {
    assert.equal((await f.request(url)).status, 200);
    await writeFile(f.tokenFile, '{invalid JSON');
    await f.restart();
    assert.deepEqual(JSON.parse(await readFile(f.tokenFile, 'utf8')), {});
    assert.equal((await f.request(url)).status, 404);
  });
  await f.stage(async url => {
    assert.equal((await f.request(url)).body, CONTENT);
  });
});

test('the media route refuses the wrong method, changed copy, replacement link, and insecure public base', async t => {
  const f = await fixture(t);
  await f.stage(async url => {
    assert.equal((await f.request(url, { method: 'POST' })).status, 404);
    await writeFile(f.staged, 'different size');
    assert.equal((await f.request(url)).status, 404);
    await rm(f.staged);
    await symlink(f.source, f.staged);
    assert.equal((await f.request(url)).status, 404);
  });
  f.setBase(undefined);
  await assert.rejects(f.stage(async () => assert.fail('upload without a public address')), /Set publicBaseUrl/);
  f.setBase('http://example.invalid');
  await assert.rejects(f.stage(async () => assert.fail('insecure upload')), /needs an HTTPS/);
});

test('temporary URLs are absent from logs on both upload outcomes', async t => {
  const f = await fixture(t);
  const output = [];
  for (const method of ['log', 'info', 'warn', 'error']) {
    t.mock.method(console, method, (...args) => output.push(...args.map(String)));
  }
  const urls = [];
  await f.stage(async url => { urls.push(url); });
  await assert.rejects(f.stage(async url => {
    urls.push(url);
    throw new Error('mock upload refused');
  }));
  for (const url of urls) assert.ok(!output.join(' ').includes(new URL(url).pathname.split('/')[3]));
});
