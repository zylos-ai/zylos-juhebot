import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createOutbox } from '../src/lib/outbox.js';
import { splitText } from '../src/lib/send-policy.js';
import { parseAddress } from '../src/lib/session-group.js';
import { createSenderWorker, lockSender, probeAccount, runSenderLoop } from '../src/lib/sender-worker.js';
import { createApiClient } from '../src/lib/api-client.js';

const exec = promisify(execFile);
const endpoint = 'test|to:fake-recipient';
const room = 'test|room:123@chatroom';
const guid = 'fake-guid';
const sender = new URL('../scripts/send.js', import.meta.url).pathname;

async function fixture(t, {
  publicBaseUrl = 'https://media.example.invalid', tempBase = os.tmpdir(),
} = {}) {
  const root = await temporaryDirectory(t, tempBase);
  const directory = path.join(root, 'components', 'juhebot');
  const state = path.join(directory, 'state');
  await mkdir(state, { recursive: true });
  let now = Date.now();
  const clock = () => now;
  const config = {
    enabled: true, account: { alias: 'test', guid }, dmPolicy: 'allowlist',
    dmAllowFrom: ['fake-recipient'], groups: { '123@chatroom': { send: true } }, publicBaseUrl,
  };
  await writeFile(path.join(directory, 'config.json'), JSON.stringify(config));
  await writeFile(path.join(state, 'heartbeat.json'), JSON.stringify({ time: now }));
  await writeFile(path.join(state, 'status.json'), JSON.stringify({ guid, status: 'online', checkedAt: now }));
  const outbox = createOutbox(directory, clock);
  const calls = [];
  const notices = [];
  return {
    config, outbox, root, directory, calls, notices, clock,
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
      const active = path.join(directory, 'outbox', job.id, 'job.json');
      const completed = path.join(directory, 'outbox', 'done', job.id, 'job.json');
      return JSON.parse(await readFile(active).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return readFile(completed);
      }));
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
    submitLegacy(content) {
      const env = { ...process.env, ZYLOS_DIR: root, ZYLOS_SYSTEM_SEND: '0' };
      return exec(process.execPath, [sender, endpoint, content], { env, timeout: 2500 });
    },
    async attachment() {
      const workspace = path.join(root, 'workspace');
      await mkdir(workspace, { recursive: true });
      const file = path.join(workspace, 'file.txt');
      await writeFile(file, 'fake attachment');
      return { kind: 'file', name: 'file.txt', path: file };
    },
  };
}

const outsideTmp = process.platform === 'linux' ? '/dev/shm' : '/var/tmp';

async function temporaryDirectory(t, tempBase) {
  const directory = await mkdtemp(path.join(tempBase, 'juhebot-sender-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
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

test('C4 delivery rejects a recipient addressed through a different account alias', async t => {
  const f = await fixture(t);
  await assert.rejects(f.submit('reply', { endpoint: 'other|to:fake-recipient' }), {
    code: 1, stderr: /SEND_FAILED .*permission denied/i,
  });
  assert.equal(await f.outbox.next(), undefined);
});

test('legacy argv media markers are rejected before queuing the local path', async t => {
  const f = await fixture(t);
  await assert.rejects(f.submitLegacy('[MEDIA:image]/tmp/x.png'), {
    code: 1, stderr: /SEND_FAILED Use c4-send --attach to send files/,
  });
  assert.equal(await f.outbox.next(), undefined);
});

test('C4 stdin delivery rejects a media marker without attachments before queuing the local path', async t => {
  const f = await fixture(t);
  await assert.rejects(f.submit('[MEDIA:image]/tmp/x.png'), {
    code: 1, stderr: /SEND_FAILED Use c4-send --attach to send files/,
  });
  assert.equal(await f.outbox.next(), undefined);
});

test('C4 stdin delivery rejects a MIME-type media marker without attachments', async t => {
  const f = await fixture(t);
  await assert.rejects(f.submit(' [MEDIA:image/png]/tmp/x.png\ncaption'), {
    code: 1, stderr: /SEND_FAILED Use c4-send --attach to send files/,
  });
  assert.equal(await f.outbox.next(), undefined);
});

test('C4 attachment-only delivery stages a durable copy and cleans up a rejected job', async t => {
  const f = await fixture(t);
  const attachment = await f.attachment();
  const emptyPath = path.join(path.dirname(attachment.path), 'empty.txt');
  await writeFile(emptyPath, '');
  await assert.rejects(f.submit('', { attachments: [attachment, { ...attachment, path: emptyPath }] }));
  assert.equal(await f.outbox.next(), undefined);
  assert.deepEqual(await readdir(path.join(f.directory, 'outbox')), []);
  await f.submit('', { attachments: [attachment] });
  const job = await f.outbox.next();
  await writeFile(attachment.path, 'replacement');
  assert.equal(await readFile(f.outbox.attachmentPath(job, job.attachments[0]), 'utf8'), 'fake attachment');
  assert.equal(job.segments.length, 1);
});

test('a packet with an attachment resolving outside publishable directories is rejected in full', async t => {
  const f = await fixture(t);
  const outside = await temporaryDirectory(t, outsideTmp);
  const restricted = path.join(outside, 'restricted.txt');
  await writeFile(restricted, 'synthetic restricted file');
  const attachment = await f.attachment();
  const link = path.join(path.dirname(attachment.path), 'outside-link');
  await symlink(restricted, link);
  await assert.rejects(f.submit('whole job', {
    attachments: [attachment, { ...attachment, path: link }],
  }), /not allowed by this component/);
  let uploads = 0;
  await f.worker({ upload: async () => { uploads += 1; } }).tick();
  assert.equal(await f.outbox.next(), undefined);
  assert.equal(uploads, 0);
  assert.deepEqual(f.calls, []);
});

test('C4 only accepts attachments from the workspace, component media, and system temp directories', async t => {
  // Keep the fixture outside /tmp so it cannot mask missing or broadened rules.
  const f = await fixture(t, { tempBase: outsideTmp });
  const envFile = path.join(f.root, '.env');
  await writeFile(envFile, 'FIXTURE_ONLY=yes');
  for (const file of [path.join(f.directory, 'config.json'), envFile]) {
    await assert.rejects(f.submit('', {
      attachments: [{ kind: 'file', name: path.basename(file), path: file }],
    }), { code: 1, stderr: /SEND_FAILED .*not allowed by this component/ });
  }
  assert.equal(await f.outbox.next(), undefined);

  const media = path.join(f.root, 'components', 'other', 'media');
  await mkdir(media, { recursive: true });
  const mediaFile = path.join(media, 'media.txt');
  const tempFile = path.join(await temporaryDirectory(t, '/tmp'), 'temporary.txt');
  await writeFile(mediaFile, 'synthetic component media');
  await writeFile(tempFile, 'synthetic temporary attachment');
  await f.submit('', {
    attachments: [
      await f.attachment(),
      { kind: 'file', name: 'media.txt', path: mediaFile },
      { kind: 'file', name: 'temporary.txt', path: tempFile },
    ],
  });
  const job = await f.outbox.next();
  assert.deepEqual(job.attachments.map(attachment => attachment.name), ['file.txt', 'media.txt', 'temporary.txt']);
});

test('C4 delivery excludes symlinked component media directories from the attachment allowlist', async t => {
  const f = await fixture(t);
  const restricted = await temporaryDirectory(t, outsideTmp);
  const file = path.join(restricted, 'file.txt');
  await writeFile(file, 'synthetic attachment');
  const media = path.join(f.directory, 'media');
  await symlink(restricted, media, 'dir');
  await assert.rejects(f.submit('', { attachments: [{ kind: 'file', name: 'file.txt', path: path.join(media, 'file.txt') }] }), {
    code: 1, stderr: /SEND_FAILED .*not allowed by this component/,
  });
  assert.equal(await f.outbox.next(), undefined);
});

test('C4 delivery rejects attachments before queuing when the public address is missing', async t => {
  const f = await fixture(t, { publicBaseUrl: null });
  const attachment = await f.attachment();
  await assert.rejects(f.submit('', { attachments: [attachment] }), {
    code: 1, stderr: /SEND_FAILED Set publicBaseUrl to an HTTPS address to send Juhebot attachments/,
  });
  assert.equal(await f.outbox.next(), undefined);
});

test('concurrent C4 replies do not interleave their segments', async t => {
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

test('the worker delivers jobs in their enqueue order even when creation times match', async t => {
  const f = await fixture(t);
  const messages = ['first', 'second', 'third', 'fourth', 'fifth'];
  const ids = [];
  for (const message of messages) ids.push((await f.enqueue([message])).id);
  const worker = f.worker();
  for (const message of messages) {
    await worker.tick();
    assert.equal(f.calls.at(-1), message);
    f.advance(15_000);
  }
  assert.deepEqual(f.calls, messages);
  assert.equal(new Set(ids.map(id => id.split('-')[0])).size, messages.length);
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
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /attachment upload failed.*file\.txt/);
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
  f.advance(14_999);
  await recovered.tick();
  assert.deepEqual(f.calls, ['first']);
  f.advance(1);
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

test('only unsent replies expire and expirations are summarized', async t => {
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
  await worker.tick();
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /cancelled 3 queued replies \(expired\)/);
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

test('sender retries the lock and a transient queue read error and throttles sustained failures', async t => {
  const f = await fixture(t);
  let attempts = 0;
  let cycles = 0;
  const alertTimes = [];
  let released = false;
  let now = 0;
  let sleeps = 0;
  const sleepLimit = 100;
  await f.enqueue(['recovered']);
  const worker = f.worker();
  await runSenderLoop({
    acquire: async () => ++attempts === 1 ? null : { close: async () => { released = true; } },
    stopping: () => cycles === 10 || sleeps >= sleepLimit,
    async tick() {
      cycles += 1;
      if (cycles === 2) return worker.tick();
      throw new Error('mock transient or persistent storage failure');
    },
    clock: () => now,
    sleep: async () => {
      sleeps += 1;
      now += 60_000;
    },
    warn() {},
    notice: async () => { alertTimes.push(now); },
  });
  assert.ok(sleeps < sleepLimit, 'Sender loop exceeded its test sleep limit');
  assert.equal(attempts, 2);
  assert.deepEqual(f.calls, ['recovered']);
  assert.deepEqual(alertTimes, [480_000]);
  assert.ok(released);
});

test('idle ticks acquire no queue locks and skip archived job files', async t => {
  const f = await fixture(t);
  let locks = 0;
  const outbox = createOutbox(f.directory, f.clock, async () => { locks += 1; });
  const archived = path.join(f.directory, 'outbox', 'done', '0000000000000001-' + 'a'.repeat(36));
  const worker = f.worker({ outbox });
  await worker.tick();
  await mkdir(archived, { recursive: true });
  await writeFile(path.join(archived, 'job.json'), 'would fail if read');
  for (let attempt = 0; attempt < 3; attempt += 1) await worker.tick();
  assert.equal(locks, 0);
});

test('a failed outbox cleanup does not stop queued replies or retry on the next tick', async t => {
  const f = await fixture(t);
  const job = await f.enqueue(['queued']);
  let cleanupAttempts = 0;
  const outbox = { ...f.outbox, prune: async () => {
    cleanupAttempts += 1;
    throw Object.assign(new Error('mock cleanup failure'), { code: 'EACCES' });
  } };
  const worker = f.worker({ outbox });
  await worker.tick();
  await worker.tick();
  assert.deepEqual(f.calls, ['queued']);
  assert.equal((await f.result(job)).reason, 'sent');
  assert.equal(cleanupAttempts, 1);
});

test('an offline queue aggregates whole-job cancellations by reason', async t => {
  const f = await fixture(t);
  const worker = f.worker();
  const jobs = await Promise.all([f.enqueue(['one']), f.enqueue(['two']), f.enqueue(['three'])]);
  await writeFile(path.join(f.directory, 'state', 'status.json'),
    JSON.stringify({ guid, status: 'offline', checkedAt: f.clock() }));
  for (let index = 0; index < 4; index += 1) await worker.tick();
  assert.deepEqual(f.calls, []);
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /cancelled 3 queued replies \(account offline or unconfirmed\)/);
  assert.equal(f.notices[0].match(/fake-recipient at /g).length, 3);
  for (const job of jobs) assert.equal((await f.result(job)).segments[0].status, 'cancelled');
  f.config.dmAllowFrom.push('fake-recipient-again');
  await f.enqueue(['again'], 'test|to:fake-recipient-again');
  await worker.tick();
  await worker.tick();
  assert.equal(f.notices.length, 1);
  f.advance(600_000);
  await worker.tick();
  assert.equal(f.notices.length, 2);
  assert.match(f.notices[1], /cancelled 1 queued replies \(account offline or unconfirmed\): fake-recipient-again at /);
});

test('stale worker status is refreshed before allowing a send', async t => {
  const f = await fixture(t);
  f.advance(360_001);
  await f.enqueue(['fresh']);
  const requests = [];
  await f.worker({ call: async request => { requests.push(request); return '2'; } }).tick();
  assert.deepEqual(requests.map(request => request.endpoint), ['/client/get_client_status', '/msg/send_text']);
  assert.equal(requests[1].expectedGuid, guid);
});

test('permission revoked during attachment upload prevents the first send', async t => {
  const f = await fixture(t);
  const job = await f.enqueue(['text'], endpoint, [await f.attachment()]);
  await f.worker({ upload: async () => {
    f.config.dmPolicy = 'owner';
    return 'fake-id';
  } }).tick();
  assert.deepEqual(f.calls, []);
  assert.ok((await f.result(job)).segments.every(segment => segment.status === 'cancelled'));
});

test('outgoing history includes only confirmed group text', async t => {
  const f = await fixture(t);
  await f.enqueue(['private']);
  await f.enqueue(['public'], room, [await f.attachment()]);
  const rejected = await f.enqueue(['rejected'], room);
  const history = [];
  const worker = f.worker({
    call: async ({ data }) => {
      if (data.content === 'rejected') throw Object.assign(new Error('mock refusal'), { outcome: 'rejected' });
    },
    upload: async () => 'fake-id', sendAttachment: async () => {},
    recordOutgoing: (target, text) => history.push({ target, text }),
  });
  for (let index = 0; index < 4; index += 1) {
    await worker.tick();
    f.advance(15_000);
  }
  assert.equal((await f.result(rejected)).segments[0].status, 'failed');
  assert.deepEqual(history, [{ target: '123@chatroom', text: 'public' }]);
});

test('outbox prunes abandoned staging and expired results while preserving live work', async t => {
  const f = await fixture(t);
  const completed = await f.enqueue(['text'], endpoint, [await f.attachment()]);
  const worker = f.worker({ upload: async () => 'fake-id', sendAttachment: async () => {} });
  await worker.tick();
  f.advance(15_000);
  await worker.tick();
  const staging = path.join(f.directory, 'outbox', '.staging-abandoned');
  const recent = path.join(f.directory, 'outbox', '.staging-active');
  await mkdir(staging);
  await mkdir(recent);
  await utimes(staging, new Date(f.clock() - 3_600_001), new Date(f.clock() - 3_600_001));
  f.config.outboxResultRetentionDays = 2;
  f.advance(86_400_000);
  await utimes(recent, new Date(f.clock()), new Date(f.clock()));
  await worker.tick();
  await assert.rejects(stat(staging), { code: 'ENOENT' });
  assert.equal((await stat(recent)).isDirectory(), true);
  await assert.rejects(readFile(path.join(f.directory, 'outbox', 'done', completed.id, 'attachment-0')), { code: 'ENOENT' });
  assert.equal((await f.result(completed)).reason, 'sent');
  const pending = await f.enqueue(['unprocessed']);
  f.advance(2 * 86_400_000);
  await f.outbox.prune(2);
  await assert.rejects(f.result(completed), { code: 'ENOENT' });
  assert.equal((await f.result(pending)).phase, 'queued');
});

test('account switches are rejected at both job authorization and API transport', async t => {
  const f = await fixture(t);
  const job = await f.enqueue();
  f.config.account.guid = 'different-fake-guid';
  await f.worker().tick();
  assert.deepEqual(f.calls, []);
  assert.equal((await f.result(job)).reason, 'permission revoked');
  let calls = 0;
  const config = { ...f.config, api_base: 'https://example.invalid', app_key: 'fake', app_secret: 'fake' };
  const call = createApiClient({
    getConfig: () => config, stateDirectory: path.join(f.directory, 'state'),
    transport: async () => { calls += 1; },
  });
  await assert.rejects(call({ caller: 'worker', endpoint: '/msg/send_text', expectedGuid: guid }), { outcome: 'not_sent' });
  assert.equal(calls, 0);
});

test('C4 admission rejects a group encoded as a DM, a stale heartbeat, and stale account status', async t => {
  const f = await fixture(t);
  f.config.dmPolicy = 'open';
  await writeFile(path.join(f.directory, 'config.json'), JSON.stringify(f.config));
  await assert.rejects(f.submit('blocked', { endpoint: 'test|to:123@chatroom' }), /permission denied/);
  const state = path.join(f.directory, 'state');
  const heartbeat = path.join(state, 'heartbeat.json');
  await writeFile(heartbeat, JSON.stringify({ time: f.clock() - 60_001 }));
  await assert.rejects(f.submit('stale heartbeat'), /offline/);
  await writeFile(heartbeat, JSON.stringify({ time: Date.now() }));
  await writeFile(path.join(state, 'status.json'), JSON.stringify({ guid, status: 'online', checkedAt: f.clock() - 360_001 }));
  await assert.rejects(f.submit('stale status'), /offline/);
  assert.equal(await f.outbox.next(), undefined);
});

test('C4 admission converts Markdown and preserves code content and unsplit emoji', async t => {
  const f = await fixture(t);
  await f.submit('# Heading\n**Bold** and [link](https://example.invalid) and `inline`\n```js\n**literal**\n```');
  assert.equal((await f.outbox.next()).segments[0].text,
    'Heading\nBold and link https://example.invalid and inline\n**literal**');
  await f.worker().tick();
  for (const [input, expected] of [
    ['See `a.js`\n## Next', 'See a.js\nNext'],
    ['Run `ls` # list files', 'Run ls # list files'],
    ['[`foo`](url)', 'foo url'],
  ]) {
    await f.submit(input);
    assert.equal((await f.outbox.next()).segments[0].text, expected);
    f.advance(15_000);
    await f.worker().tick();
  }
  await f.submit('a'.repeat(499) + '🚀');
  const job = await f.outbox.next();
  assert.deepEqual(job.segments.map(segment => segment.text), ['a'.repeat(499), '🚀']);
});

test('admission counts existing segments and rejects empty or oversized attachments', async t => {
  const f = await fixture(t);
  const first = await f.enqueue(['queued']);
  await assert.rejects(f.outbox.enqueue({
    address: parseAddress(endpoint), guid, texts: ['accepted alone'], attachments: [], ttl: 30_000,
  }), /Estimated queue wait/);
  const attachment = await f.attachment();
  for (const [kind, length] of [['image', 0], ['image', 10 * 1024 * 1024 + 1], ['file', 30 * 1024 * 1024 + 1]]) {
    await truncate(attachment.path, length);
    await assert.rejects(f.submit('', { attachments: [{ ...attachment, kind }] }), /Could not copy attachment/);
  }
  assert.equal((await f.outbox.next()).id, first.id);
});

test('a recovery success clears the sustained-failure clock', async () => {
  let now = 0;
  let sleeps = 0;
  const sleepLimit = 100;
  const ticks = [false, true, false];
  const notices = [];
  await runSenderLoop({
    acquire: async () => ({ close: async () => {} }),
    stopping: () => ticks.length === 0 || sleeps >= sleepLimit,
    clock: () => now,
    sleep: async () => {
      sleeps += 1;
      now += 360_000;
    },
    warn() {},
    notice: async message => { notices.push(message); },
    async tick() {
      if (!ticks.shift()) throw new Error('mock transient failure');
    },
  });
  assert.ok(sleeps < sleepLimit, 'Sender loop exceeded its test sleep limit');
  assert.deepEqual(notices, []);
});

test('the next queue read completes an interrupted archive and removes attachment copies', async t => {
  const f = await fixture(t);
  const job = await f.enqueue([], endpoint, [await f.attachment()]);
  const broken = { ...f.outbox, archive: async () => { throw new Error('mock archive failure'); } };
  const worker = f.worker({ outbox: broken, upload: async () => 'fake-id', sendAttachment: async () => {} });
  await worker.tick();
  assert.equal((await f.result(job)).reason, 'sent');
  const staged = f.outbox.attachmentPath(job, job.attachments[0]);
  assert.equal((await stat(staged)).isFile(), true);
  await worker.tick();
  await assert.rejects(stat(staged), { code: 'ENOENT' });
  const archived = path.join(f.directory, 'outbox', 'done', job.id, 'job.json');
  assert.equal(JSON.parse(await readFile(archived)).finishedAt, f.clock());
});

test('outbound attachments send after text in image then file order', async t => {
  const f = await fixture(t);
  const attachment = await f.attachment();
  await f.enqueue(['message'], endpoint, [attachment, { ...attachment, kind: 'image' }]);
  const order = [];
  const worker = f.worker({
    call: async () => { order.push('text'); },
    upload: async () => 'fake-reference',
    sendAttachment: async ({ attachment }) => { order.push(attachment.kind); },
  });
  for (let index = 0; index < 3; index += 1) {
    await worker.tick();
    f.advance(15_000);
  }
  assert.deepEqual(order, ['text', 'image', 'file']);
});
test('the sender uses per-segment mention lists and falls back to plain text on a failed roster lookup', async t => {
  const f = await fixture(t);
  const [marked] = splitText('`@One` @Two');
  const job = await f.enqueue(['@One', marked, '@One'], room);
  const [, stored] = (await f.result(job)).segments;
  assert.deepEqual(stored.literalMentions, [0]);
  assert.equal(stored.following, '');
  const requests = [];
  let lookups = 0;
  const roster = {
    async get() {
      if (++lookups === 3) throw new Error('mock timeout');
      return [{ wxid: 'fake-one', nickname: 'One' }, { wxid: 'fake-two', nickname: 'Two' }];
    },
  };
  const worker = f.worker({ roster, call: async request => { requests.push(request); } });
  for (let index = 0; index < 3; index += 1) {
    await worker.tick();
    f.advance(15_000);
  }
  assert.deepEqual(requests.map(request => [request.endpoint, request.data.at_list]), [
    ['/msg/send_room_at', ['fake-one']], ['/msg/send_room_at', ['fake-two']], ['/msg/send_text', undefined],
  ]);
});

test('operator cancellation stops unsent segments and lists archived cancellation and unknown results', async t => {
  const f = await fixture(t);
  const cancelled = await f.enqueue();
  const uncertain = await f.enqueue(['uncertain']);
  const worker = f.worker({ call: async request => {
    f.calls.push(request.data.content);
    if (request.data.content === 'uncertain') throw new Error('mock interrupted response');
  } });
  await worker.tick();
  await f.outbox.cancel(cancelled.id);
  f.advance(15_000);
  await worker.tick();
  await worker.tick();
  assert.deepEqual(f.calls, ['first', 'uncertain']);
  const results = await f.outbox.list();
  assert.deepEqual(results.map(job => [job.id, job.reason, job.segments]), [
    [cancelled.id, 'cancelled by operator', ['sent', 'cancelled']],
    [uncertain.id, 'delivery result unknown', ['unknown']],
  ]);
});

test('configured send intervals control the worker and the admission estimate', async t => {
  const f = await fixture(t);
  f.config.sendInterval = { minSeconds: 45, maxSeconds: 70 };
  f.config.jobTtlMinutes = 1;
  await writeFile(path.join(f.directory, 'config.json'), JSON.stringify(f.config));
  await assert.rejects(f.submit('will expire before sending'), /Estimated queue wait/);
  assert.equal(await f.outbox.next(), undefined);

  f.config.jobTtlMinutes = 30;
  await f.enqueue();
  const worker = f.worker();
  await worker.tick();
  f.advance(44_999);
  await worker.tick();
  assert.deepEqual(f.calls, ['first']);
  f.advance(1);
  await worker.tick();
  assert.deepEqual(f.calls, ['first', 'second']);
});

test('a disabled group policy blocks sending to a registered group with send enabled', async t => {
  const f = await fixture(t);
  f.config.groupPolicy = 'disabled';
  await writeFile(path.join(f.directory, 'config.json'), JSON.stringify(f.config));
  await assert.rejects(f.submit('blocked', { endpoint: room }), /permission denied/);
  assert.equal(await f.outbox.next(), undefined);
});
