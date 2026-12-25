import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createOutbox } from '../src/lib/outbox.js';
import { parseAddress } from '../src/lib/session-group.js';
import { createSenderWorker, lockSender, probeAccount } from '../src/lib/sender-worker.js';
import { createApiClient } from '../src/lib/api-client.js';

const exec = promisify(execFile);
const endpoint = 'test|to:fake-recipient';
const room = 'test|room:123@chatroom';
const guid = 'fake-guid';
const sender = new URL('../scripts/send.js', import.meta.url).pathname;

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'juhebot-sender-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const directory = path.join(root, 'components', 'juhebot');
  const state = path.join(directory, 'state');
  await mkdir(state, { recursive: true });
  let now = Date.now();
  const clock = () => now;
  const config = {
    enabled: true, account: { alias: 'test', guid }, dmPolicy: 'allowlist',
    dmAllowFrom: ['fake-recipient'], groups: { '123@chatroom': { send: true } },
  };
  await writeFile(path.join(directory, 'config.json'), JSON.stringify(config));
  await writeFile(path.join(state, 'heartbeat.json'), JSON.stringify({ time: now }));
  await writeFile(path.join(state, 'status.json'), JSON.stringify({ guid, status: 'online', checkedAt: now }));
  const outbox = createOutbox(directory, clock);
  const calls = [];
  const notices = [];
  return {
    config, outbox, directory, calls, notices,
    advance(ms) { now += ms; },
    enqueue(texts = ['first', 'second'], address = endpoint, attachments = []) {
      return outbox.enqueue({ address: parseAddress(address), guid, texts, attachments, ttl: 1_800_000 });
    },
    worker(options = {}) {
      return createSenderWorker({
        directory, outbox, clock, random: () => 0, getConfig: () => config,
        call: async request => { calls.push(request.data.content); },
        notice: async message => { notices.push(message); }, ...options,
      });
    },
    async result(job) {
      return JSON.parse(await readFile(path.join(directory, 'outbox', job.id, 'job.json')));
    },
    async submit(content, options = {}) {
      const env = { ...process.env, ZYLOS_DIR: root, ZYLOS_SYSTEM_SEND: options.system ? '1' : '0' };
      const child = exec(process.execPath, [sender], { env, timeout: 2500 });
      const packet = { version: 1, c4_id: 123, channel: 'juhebot', endpoint_id: options.endpoint ?? endpoint,
        session_group: '', content, ...(options.attachments && { attachments: options.attachments }) };
      child.child.stdin.on('error', () => {});
      child.child.stdin.end(JSON.stringify(packet));
      return child;
    },
    async attachment() {
      const file = path.join(root, 'file.txt');
      await writeFile(file, 'fake attachment');
      return { kind: 'file', name: 'file.txt', path: file };
    },
  };
}

test('C4 delivery suppresses system notices in group and DM and drops SKIP attachments', async t => {
  const f = await fixture(t);
  const missing = { kind: 'file', name: 'missing', path: '/nonexistent-test-path/missing' };
  await f.submit('[SKIP]', { attachments: [missing] });
  for (const address of [endpoint, room]) {
    const { stderr } = await f.submit('system notice', { endpoint: address, system: true });
    assert.match(stderr, /ignored Core system notice/);
  }
  assert.equal(await f.outbox.next(), undefined);
});

test('C4 attachment-only delivery stages a durable copy and cleans up a rejected job', async t => {
  const f = await fixture(t);
  const attachment = await f.attachment();
  await assert.rejects(f.submit('', { attachments: [attachment, { ...attachment, path: '/nonexistent-test-path/missing' }] }));
  assert.equal(await f.outbox.next(), undefined);
  await f.submit('', { attachments: [attachment] });
  const job = await f.outbox.next();
  await writeFile(attachment.path, 'replacement');
  assert.equal(await readFile(f.outbox.attachmentPath(job, job.attachments[0]), 'utf8'), 'fake attachment');
  assert.equal(job.segments.length, 1);
});

test('concurrent C4 replies are queued in publication order and their segments do not interleave', async t => {
  const f = await fixture(t);
  await Promise.all([f.submit('# One\n' + 'a'.repeat(500)), f.submit('Two\n' + 'b'.repeat(500))]);
  const first = await f.outbox.next();
  const worker = f.worker();
  for (let i = 0; i < 4; i += 1) {
    await worker.tick();
    f.advance(15_000);
  }
  assert.equal(f.calls.length, 4);
  assert.deepEqual(f.calls.slice(0, 2), first.segments.map(segment => segment.text));
});

test('a second worker cannot obtain the sender lock until the first releases it', async t => {
  const f = await fixture(t);
  const first = await lockSender(f.directory);
  try {
    assert.ok(first);
    assert.equal(await lockSender(f.directory), null);
  } finally {
    await first.close();
  }
  const next = await lockSender(f.directory);
  assert.ok(next);
  await next.close();
});

test('the worker uploads every attachment before attempting a send', async t => {
  const f = await fixture(t);
  const attachment = await f.attachment();
  const job = await f.enqueue(['text'], endpoint, [attachment, attachment]);
  let uploadCount = 0;
  await f.worker({ upload: async () => {
    uploadCount += 1;
    if (uploadCount === 2) throw new Error('mock upload failure');
    return 'fake-file-id';
  } }).tick();
  assert.equal(uploadCount, 2);
  assert.equal(f.calls.length, 0);
  assert.ok((await f.result(job)).segments.every(segment => segment.status === 'cancelled'));
});

test('an interrupted terminal write stops sending and recovery marks the in-flight segment unknown', async t => {
  const f = await fixture(t);
  const job = await f.enqueue();
  const outbox = { ...f.outbox, save: async current => {
    if (current.segments[0].status === 'sent') throw new Error('mock storage failure');
    await f.outbox.save(current);
  } };
  await assert.rejects(f.worker({ outbox }).tick(), /mock storage failure/);
  const next = await f.enqueue(['next']);
  const recovered = f.worker();
  await recovered.tick();
  await recovered.tick();
  assert.deepEqual(f.calls, ['first']);
  assert.deepEqual((await f.result(job)).segments.map(segment => segment.status), ['unknown', 'cancelled']);
  f.advance(15_000);
  await recovered.tick();
  assert.equal((await f.result(next)).segments[0].status, 'sent');
  assert.deepEqual(f.calls, ['first', 'next']);
});

test('platform rejection or ambiguous timeout stops subsequent segments and reports confirmed progress', async t => {
  for (const [outcome, state] of [['rejected', 'failed'], ['unknown', 'unknown'], ['not_sent', 'cancelled']]) {
    await t.test(outcome, async t => {
      const f = await fixture(t);
      const job = await f.enqueue(['first', 'second', 'third']);
      let calls = 0;
      const worker = f.worker({ call: async () => {
        calls += 1;
        if (calls === 2) throw Object.assign(new Error('mock API failure'), { outcome });
      } });
      await worker.tick();
      f.advance(15_000);
      await worker.tick();
      f.advance(15_000);
      await worker.tick();
      assert.equal(calls, 2);
      assert.deepEqual((await f.result(job)).segments.map(segment => segment.status), ['sent', state, 'cancelled']);
      assert.match(f.notices[0], /confirmed 1\/3/);
    });
  }
});

test('permissions are checked at queue admission and again before each segment', async t => {
  const f = await fixture(t);
  await assert.rejects(f.submit('blocked', { endpoint: 'test|to:fake-stranger' }), /permission denied/);
  const privateJob = await f.enqueue();
  const groupJob = await f.enqueue(['room'], room);
  const worker = f.worker();
  await worker.tick();
  f.config.dmPolicy = 'owner';
  f.config.groups['123@chatroom'].send = false;
  f.advance(15_000);
  await worker.tick();
  await worker.tick();
  assert.deepEqual(f.calls, ['first']);
  assert.equal((await f.result(privateJob)).segments[1].status, 'cancelled');
  assert.equal((await f.result(groupJob)).segments[0].status, 'cancelled');
});

test('queue admission enforces both the estimated wait and the job count', async t => {
  const f = await fixture(t);
  await assert.rejects(f.outbox.enqueue({
    address: parseAddress(endpoint), guid, texts: ['first', 'second'], attachments: [], ttl: 30_000,
  }), /Estimated queue wait/);
  for (let index = 0; index < 20; index += 1) await f.enqueue(['pending']);
  await assert.rejects(f.enqueue(['overflow']), /queue is full/);
});

test('only unsent replies expire and subsequent expirations are summarized after the notice window', async t => {
  const f = await fixture(t);
  f.config.jobTtlMinutes = 1;
  const started = await f.enqueue();
  const queued = [await f.enqueue(['one']), await f.enqueue(['two']), await f.enqueue(['three'])];
  const worker = f.worker();
  await worker.tick();
  f.advance(60_000);
  for (let i = 0; i < 4; i += 1) await worker.tick();
  assert.equal((await f.result(started)).segments[1].status, 'sent');
  assert.ok((await Promise.all(queued.map(f.result))).every(job => job.reason === 'expired'));
  assert.equal(f.notices.length, 1);
  f.advance(600_000);
  await worker.tick();
  assert.match(f.notices[1], /expired 2 queued replies/);
});

test('recovery uploads every attachment again after an interruption before upload results are committed', async t => {
  const f = await fixture(t);
  const attachment = await f.attachment();
  const job = await f.enqueue(['text'], endpoint, [attachment, attachment]);
  const uploads = [];
  const upload = async ({ file }) => {
    uploads.push(file);
    return 'fake-file-id';
  };
  const outbox = { ...f.outbox, save: async current => {
    if (current.phase === 'ready') throw new Error('mock interruption');
    await f.outbox.save(current);
  } };
  await assert.rejects(f.worker({ outbox, upload }).tick(), /mock interruption/);
  assert.equal((await f.result(job)).phase, 'uploading');
  assert.deepEqual(f.calls, []);
  await f.worker({ upload }).tick();
  assert.deepEqual(uploads.slice(0, 2), uploads.slice(2));
  assert.equal(uploads.length, 4);
  assert.deepEqual(f.calls, ['text']);
});

test('an account going offline between segments cancels the remaining reply', async t => {
  const f = await fixture(t);
  const job = await f.enqueue();
  const worker = f.worker();
  await worker.tick();
  f.advance(15_000);
  await writeFile(path.join(f.directory, 'state', 'status.json'),
    JSON.stringify({ guid, status: 'offline', checkedAt: Date.now() }));
  await worker.tick();
  assert.deepEqual(f.calls, ['first']);
  assert.equal((await f.result(job)).segments[1].status, 'cancelled');
});

test('SIGKILL during a send releases the lock and preserves pacing without replaying that send',
  { timeout: 4000 }, async t => {
    const f = await fixture(t);
    const interrupted = await f.enqueue();
    const next = await f.enqueue(['next']);
    const helper = new URL('./helpers/interrupt-send.js', import.meta.url);
    const child = fork(helper, [f.directory, String(interrupted.createdAt), JSON.stringify(f.config)], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const exited = once(child, 'exit');
    t.after(async () => {
      child.kill('SIGKILL');
      await exited;
    });
    const reached = await Promise.race([
      once(child, 'message', { signal: t.signal }).then(([message]) => message),
      exited.then(() => 'worker exited before sending'),
    ]);
    assert.equal(reached, 'send reached');
    child.kill('SIGKILL');
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    const lock = await lockSender(f.directory);
    assert.ok(lock);
    try {
      const worker = f.worker();
      await worker.tick();
      await worker.tick();
      assert.deepEqual(f.calls, []);
      assert.deepEqual((await f.result(interrupted)).segments.map(segment => segment.status), ['unknown', 'cancelled']);
      f.advance(15_000);
      await worker.tick();
      assert.deepEqual(f.calls, ['next']);
      assert.equal((await f.result(next)).segments[0].status, 'sent');
    } finally {
      await lock.close();
    }
  });

test('status probing accepts the documented string and does not authorize an unrecognized payload', async t => {
  const f = await fixture(t);
  const config = { ...f.config, api_base: 'https://juhebot.invalid',
    app_key: 'fake-app-key', app_secret: 'fake-app-secret' };
  // Apifox api-316658200 documents a string response with 0/1/2 status codes.
  let body = '2';
  const call = createApiClient({
    getConfig: () => config, stateDirectory: path.join(f.directory, 'state'),
    transport: async () => ({ status: 200, json: async () => body }),
  });
  assert.equal(await probeAccount(call, guid), 'online');
  body = '1';
  assert.equal(await probeAccount(call, guid), 'offline');
  body = { status: 2 };
  assert.equal(await probeAccount(call, guid), 'unknown');
});
