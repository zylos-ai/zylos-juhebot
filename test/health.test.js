import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApiClient } from '../src/lib/api-client.js';
import { runDispatcherLoop, runWithHealthPolling } from '../src/service.js';
import { createHealth } from '../src/lib/health.js';

const guid = 'fake-guid';
const config = { enabled: true, account: { guid, wxid: 'fake-self' },
  callback_token: 'fake-callback-token-for-isolated-tests',
  api_base: 'https://example.invalid', app_key: 'fake-key', app_secret: 'fake-secret',
};

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'juhebot-health-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  let now = Date.parse('2026-01-01T00:00:00Z');
  let status = '2';
  const requests = [];
  const notices = [];
  const clock = () => now;
  const start = (settings = config) => createHealth({
    directory, getConfig: () => settings, clock, getPublicUrl: () => 'https://example.invalid',
    call: async request => { requests.push(request); return status; },
    notice: async message => { notices.push(message); },
  });
  return { start, requests, notices, directory, clock,
    advance: ms => { now += ms; },
    setStatus: next => { status = next; },
    readStatus: async () => JSON.parse(await readFile(path.join(directory, 'status.json'))).status };
}

test('only a verified sign-in resets the callback, with durable ten-minute throttling', async t => {
  const f = await fixture(t);
  let health = f.start();
  // Apifox doc-9566460 uses data.username for the signed-in account.
  const login = { notifyType: 1003, guid, item: { data: { username: 'fake-self' } } };
  await health.event({ ...login, item: { data: { username: 'fake-other' } } });
  assert.equal(f.requests.length, 0);
  assert.match(f.notices[0], /did not match/);
  await health.event(login);
  assert.equal(await f.readStatus(), 'online');
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].confirmedLogin, true);
  await f.start().event(login);
  assert.equal(f.requests.length, 1);
  f.advance(600_000);
  await f.start().event(login);
  assert.equal(f.requests.length, 2);
  await health.event({ ...login, notifyType: 1004 });
  assert.equal(await f.readStatus(), 'offline');
  assert.equal(f.requests.length, 2);
});

test('health alerts on the second failed poll, and reports message silence without changing online status', async t => {
  const f = await fixture(t);
  const health = f.start();
  f.setStatus(undefined);
  await health.tick();
  assert.equal(f.notices.length, 0);
  f.advance(60_000);
  await health.tick();
  assert.match(f.notices[0], /Two consecutive/);
  f.setStatus('2');
  f.advance(3_600_000);
  await health.tick();
  await health.tick();
  assert.equal(await f.readStatus(), 'online');
  assert.equal(f.notices.length, 2);
  assert.match(f.notices[1], /no message callbacks/);
  health.observeMessage({ receivedAt: new Date(f.clock()).toISOString() });
  f.advance(3_600_000);
  await health.tick();
  assert.equal(f.notices.length, 3);
});

test('callback APIs require verified login and exact success signals', async t => {
  const f = await fixture(t);
  const observed = [];
  let body = { err_code: 0, success: true };
  const call = createApiClient({
    getConfig: () => config, clock: f.clock, stateDirectory: f.directory,
    transport: async (url, request) => {
      observed.push({ url, request });
      return { status: 200, json: async () => body };
    },
  });
  const reset = { caller: 'health', endpoint: '/client/set_notify_url' };
  await assert.rejects(call(reset), { outcome: 'not_sent' });
  assert.equal(observed.length, 0);
  await call({ ...reset, confirmedLogin: true });
  for (const failure of [{ err_code: 0, success: false }, { err_code: 1, success: true }]) {
    body = failure;
    await assert.rejects(call({ ...reset, confirmedLogin: true }), { outcome: 'rejected' });
  }
  body = { err_code: 0 };
  await assert.rejects(call({ caller: 'admin', endpoint: '/open/TestCallback' }), { outcome: 'unknown' });
});

test('sustained dispatch failures alert once per ten minutes after five minutes of failure', async () => {
  let clock = 0;
  const notices = [];
  await runDispatcherLoop({
    dispatcher: { async run() { throw new Error('mock journal read failure'); } },
    stopping: () => clock >= 180_000 * 7,
    clock: () => clock, sleep: async () => { clock += 60_000; }, warn() {},
    notice: async message => { notices.push([clock, message]); },
  });
  assert.deepEqual(notices.map(([time]) => time), [300_000, 900_000]);
});

test('offline events alert once per outage and a prompt sign-in reports the prior outage', async t => {
  const f = await fixture(t);
  const health = f.start();
  await health.event({ notifyType: 1004, guid });
  await health.event({ notifyType: 1004, guid });
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /offline.*sign in/);
  f.advance(29 * 60_000);
  await health.event({ notifyType: 1003, guid, item: { data: { username: 'fake-self' } } });
  assert.equal(f.notices.length, 2);
  assert.match(f.notices[1], /offline event occurred in the preceding 30 minutes/);
});

test('an unsuccessful automatic callback reset asks the owner to reset it manually', async t => {
  const f = await fixture(t);
  const health = createHealth({
    directory: f.directory, getConfig: () => config, clock: f.clock,
    getPublicUrl: () => 'https://example.invalid',
    call: async () => { throw new Error('mock callback refusal'); },
    notice: async message => { f.notices.push(message); },
  });
  await health.event({ notifyType: 1003, guid, item: { data: { username: 'fake-self' } } });
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /could not reset the callback.*set it again/);
});

test('sync errors and group membership events alert with the documented group identifier', async t => {
  const f = await fixture(t);
  const health = createHealth({
    directory: f.directory, clock: f.clock,
    getConfig: () => ({ ...config, groups: { '123@chatroom': { name: 'Fixture Group' } } }),
    notice: async message => { f.notices.push(message); },
  });
  await health.event({ notifyType: 2006, guid });
  // Apifox doc-9650828 and doc-9650829 specify data.room_username.
  await health.event({ notifyType: 1044, guid, item: { data: { room_username: '123@chatroom' } } });
  await health.event({ notifyType: 1045, guid, item: { data: { room_username: '456@chatroom' } } });
  await health.event({ notifyType: 1045, guid, item: { data: { room_username: 'invalid-group' } } });
  assert.equal(f.notices.length, 4);
  assert.match(f.notices[0], /synchronization failure.*2006/);
  assert.match(f.notices[1], /123@chatroom.*Fixture Group.*1044/);
  assert.match(f.notices[2], /456@chatroom.*1045/);
  assert.doesNotMatch(f.notices[3], /invalid-group/);
});

test('status failures count only consecutive polls and alert once per failure streak', async t => {
  const f = await fixture(t);
  const health = f.start();
  for (const status of [undefined, '2', undefined]) {
    f.setStatus(status);
    await health.tick();
    f.advance(300_000);
  }
  assert.deepEqual(f.notices, []);
  await health.tick();
  f.advance(300_000);
  await health.tick();
  assert.equal(f.notices.length, 1);
  assert.match(f.notices[0], /Two consecutive/);
});

test('inconclusive polls retain confirmed status and back off after the first retry', async t => {
  const f = await fixture(t);
  const health = f.start();
  const statusFile = path.join(f.directory, 'status.json');
  await health.tick();
  const online = await readFile(statusFile, 'utf8');
  assert.equal(JSON.parse(online).status, 'online');
  f.setStatus(undefined);
  f.advance(300_000);
  await health.tick();
  assert.equal(await readFile(statusFile, 'utf8'), online);
  f.advance(19_999);
  await health.tick();
  assert.equal(f.requests.length, 2);
  f.advance(1);
  await health.tick();
  assert.equal(f.requests.length, 3);
  assert.equal(await readFile(statusFile, 'utf8'), online);
  assert.match(f.notices[0], /Two consecutive/);
  f.advance(299_999);
  await health.tick();
  assert.equal(f.requests.length, 3);
  f.advance(1);
  f.setStatus('1');
  await health.tick();
  assert.equal(f.requests.length, 4);
  assert.equal(await f.readStatus(), 'offline');
  const offline = await readFile(statusFile, 'utf8');
  f.advance(300_000);
  f.setStatus(undefined);
  await health.tick();
  assert.equal(await readFile(statusFile, 'utf8'), offline);
  f.advance(20_000);
  f.setStatus('1');
  await health.tick();
  assert.equal(await f.readStatus(), 'offline');
  assert.equal(f.notices.filter(message => /status reports the account offline/.test(message)).length, 1);
});

test('account polling refreshes status while the sender is blocked', async t => {
  const f = await fixture(t);
  const health = f.start();
  let finishSending;
  const sender = new Promise(resolve => { finishSending = resolve; });
  let poll;
  let cancelled = false;
  const running = runWithHealthPolling(health, () => sender, {
    schedule(tick, interval) {
      assert.equal(interval, 10_000);
      poll = tick;
      return 1;
    },
    cancel(timer) { cancelled = timer === 1; },
  });
  try {
    const first = poll();
    assert.equal(poll(), first);
    await first;
    assert.equal(await f.readStatus(), 'online');
    f.advance(300_000);
    await poll();
    const status = JSON.parse(await readFile(path.join(f.directory, 'status.json'), 'utf8'));
    assert.equal(status.checkedAt, f.clock());
    assert.equal(f.requests.length, 2);
  } finally {
    finishSending();
    await running;
  }
  assert.equal(cancelled, true);
});

test('health polling starts before the sender and recovers from failed ticks', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const faults = ['EIO', 'ENOSPC', undefined, 'EACCES'];
  let calls = 0;
  let poll;
  await runWithHealthPolling({
    async tick() {
      const code = faults[calls++];
      if (code) throw Object.assign(new Error('fixture error message'), { code });
    },
  }, async () => {
    assert.equal(calls, 1);
    await poll();
    assert.equal(calls, 1);
    await poll();
    assert.equal(calls, 2);
    await poll();
    assert.equal(calls, 3);
    await poll();
    assert.equal(calls, 4);
  }, {
    schedule(tick) { poll = tick; },
    cancel() {},
  });
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments), [
    ['Juhebot health check could not complete', 'EIO'],
    ['Juhebot health check could not complete', 'EACCES'],
  ]);
});

test('polling can discover an offline account and a zero silence threshold disables reminders', async t => {
  const f = await fixture(t);
  const health = f.start({ ...config, noEventNoticeMinutes: 0 });
  f.setStatus('1');
  await health.tick();
  assert.equal(await f.readStatus(), 'offline');
  assert.match(f.notices[0], /status reports the account offline/);
  f.setStatus('2');
  f.advance(3_600_000);
  await health.tick();
  assert.equal(await f.readStatus(), 'online');
  assert.equal(f.notices.length, 1);
});

test('callback reset requires HTTPS and a valid callback token before calling the API', async t => {
  const { callbackUrl } = await import('../src/lib/health.js');
  const f = await fixture(t);
  const cases = [
    [config, 'http://example.invalid', /HTTPS/],
    [{ ...config, callback_token: undefined }, 'https://example.invalid', /token/],
  ];
  for (const [settings, base, error] of cases) {
    assert.throws(() => callbackUrl(settings, base), error);
    const health = createHealth({
      directory: f.directory, getConfig: () => settings, getPublicUrl: () => base, clock: f.clock,
      call: async input => { f.requests.push(input); },
      notice: async () => {},
    });
    await health.event({ notifyType: 1003, guid, item: { data: { username: 'fake-self' } } });
    f.advance(600_000);
  }
  assert.deepEqual(f.requests, []);
});

test('dispatch recovery resets failure timing and a disposition write failure stops further dispatch', async () => {
  const dispositions = [new Error('read failure'), null, new Error('read failure'),
    Object.assign(new Error('write failure'), { code: 'DISPATCH_LOG_WRITE' }), null];
  let now = 0;
  let calls = 0;
  const notices = [];
  await runDispatcherLoop({
    dispatcher: { async run() {
      const failure = dispositions[calls++];
      if (failure) throw failure;
    } },
    stopping: () => calls >= dispositions.length, clock: () => now,
    sleep: async () => { now += 360_000; }, warn() {},
    notice: async message => { notices.push(message); },
  });
  assert.equal(calls, 4);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /stopped dispatching after a state write failure/);
});
