import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'juhebot-admin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, ZYLOS_DIR: root, ZYLOS_DATA_DIR: '', ZYLOS_SKILL_DIR: '' };
  return {
    run: (...args) => exec(process.execPath, ['src/admin.js', ...args], { env, timeout: 2000 }),
    read: async () => JSON.parse(await readFile(path.join(root, 'components', 'juhebot', 'config.json'))),
  };
}

test('admin writes preserve concurrent settings and redact callback tokens', async t => {
  const f = await fixture(t);
  await Promise.all([f.run('add-account', 'test', 'fake-guid', 'fake-wxid'), f.run('set-dm-policy', 'allowlist')]);
  await f.run('add-group', '123@chatroom', 'Example');
  let config = await f.read();
  assert.equal(config.account.wxid, 'fake-wxid');
  assert.equal(config.dmPolicy, 'allowlist');
  assert.equal(config.groups['123@chatroom'].send, false);
  await f.run('set-group-send', '123@chatroom', 'on');
  await f.run('rotate-callback-token');
  config = await f.read();
  assert.equal(config.groups['123@chatroom'].send, true);
  assert.match(config.callback_token, /^[A-Za-z0-9_-]{32,}$/);
  const { stdout } = await f.run('show');
  assert.doesNotMatch(stdout, new RegExp(config.callback_token));
  assert.match(stdout, /"callback_token": "\[redacted\]"/);
  await assert.rejects(f.run('add-account', 'second', 'fake-guid-2'));
  await assert.rejects(f.run('set-send-interval', '4', '10'));
});

test('sandbox hook rejects before attempting setup', async () => {
  await assert.rejects(exec(process.execPath, ['hooks/post-install.js'], {
    env: { ...process.env, ZYLOS_DIR: '/zylos' }, timeout: 1000,
  }), { code: 1, stderr: /requires a host installation/ });
});
