import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'juhebot-admin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, ZYLOS_DIR: root, ZYLOS_DATA_DIR: '', ZYLOS_SKILL_DIR: '' };
  const config = path.join(root, 'components', 'juhebot', 'config.json');
  return {
    config, env,
    run: (...args) => exec(process.execPath, ['src/admin.js', ...args], { env, timeout: 2000 }),
    read: async () => JSON.parse(await readFile(config)),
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
  const appKey = 'fake-admin-app-key';
  const appSecret = 'fake-admin-app-secret';
  await writeFile(f.config, JSON.stringify({ ...config, app_key: appKey, app_secret: appSecret }));
  const { stdout } = await f.run('show');
  assert.ok(!stdout.includes(appKey));
  assert.ok(!stdout.includes(appSecret));
  assert.doesNotMatch(stdout, new RegExp(config.callback_token));
  assert.match(stdout, /"callback_token": "\[redacted\]"/);
  await assert.rejects(f.run('add-account', 'second', 'fake-guid-2', 'fake-wxid-2'), /Only one/);
  await assert.rejects(f.run('set-send-interval', '4', '10'));
});

test('sandbox hook rejects before attempting setup', async t => {
  const f = await fixture(t);
  await assert.rejects(exec(process.execPath, ['hooks/post-install.js'], {
    env: { ...f.env, ZYLOS_SKILL_DIR: '/zylos/component' }, timeout: 1000,
  }), { code: 1, stderr: /requires a host installation/ });
});

test('admin reports invalid JSON without including config values', async t => {
  const f = await fixture(t);
  await f.run('set-dm-policy', 'allowlist');
  await writeFile(f.config, '{"app_secret": syntheticConfigValue}');
  await assert.rejects(f.run('show'), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Juhebot config\.json is not valid JSON/);
    assert.doesNotMatch(error.stderr, /synthetic/i);
    return true;
  });
});

test('admin requires the account WeChat ID and rejects updates to unregistered groups', async t => {
  const f = await fixture(t);
  await assert.rejects(f.run('add-account', 'test', 'fake-guid'), /argument count/);
  await f.run('set-dm-policy', 'allowlist');
  const before = await f.read();
  await assert.rejects(f.run('set-group-send', '456@chatroom', 'on'));
  assert.deepEqual(await f.read(), before);
  await f.run('add-dm-allow', 'fake-alice');
  assert.deepEqual((await f.read()).dmAllowFrom, ['fake-alice']);
  await f.run('remove-dm-allow', 'fake-alice');
  assert.deepEqual((await f.read()).dmAllowFrom, []);
});

test('callback registration before owner binding succeeds and explains how to enable private delivery', async t => {
  const f = await fixture(t);
  await f.run('add-account', 'test', 'fake-guid', 'fake-wxid');
  const config = await f.read();
  await writeFile(f.config, JSON.stringify({ ...config, api_base: 'https://example.invalid',
    app_key: 'fake-key', app_secret: 'fake-secret', callback_token: 'x'.repeat(32),
    publicBaseUrl: 'https://example.invalid',
  }));
  const { stdout, stderr } = await exec(process.execPath,
    ['--import', './test/helpers/mock-callback-registration.js', 'src/admin.js', 'set-callback'],
    { env: f.env, timeout: 2000 });
  assert.match(stdout, /Juhebot callback registered/);
  assert.match(stderr, /Private messages will not wake the agent.*recent-senders.*set-owner/);
  await writeFile(f.config, JSON.stringify({ ...await f.read(), publicBaseUrl: undefined }));
  await assert.rejects(f.run('set-callback'), /Set publicBaseUrl/);
});
