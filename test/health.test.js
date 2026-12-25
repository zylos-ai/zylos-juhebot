import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApiClient } from '../src/lib/api-client.js';
import { runDispatcherLoop } from '../src/service.js';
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
  const start = () => createHealth({
    directory, getConfig: () => config, clock, getPublicUrl: () => 'https://example.invalid',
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
  f.advance(300_000);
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
