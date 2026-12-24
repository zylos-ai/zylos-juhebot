import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApiClient } from '../src/lib/api-client.js';

const config = {
  api_base: 'https://juhebot.invalid',
  app_key: 'fake-app-key',
  app_secret: 'fake-app-secret',
  account: { guid: 'fake-guid' },
};
const operation = { caller: 'worker', endpoint: '/msg/send_text' };

async function setup(t, transport) {
  const stateDirectory = await mkdtemp(path.join(tmpdir(), 'juhebot-api-'));
  t.after(() => rm(stateDirectory, { force: true, recursive: true }));
  const client = () => createApiClient({
    getConfig: () => config, stateDirectory, transport, clock: () => 10_000,
  });
  return { stateDirectory, client };
}

test('caller allowlist rejects before transport and send uses documented response fields', async t => {
  let requests = 0;
  let response = { baseResponse: { ret: 0 }, list: [{ ret: 0 }] };
  const { client } = await setup(t, async (url, options) => {
    requests += 1;
    assert.equal(url.href, 'https://juhebot.invalid/open/GuidRequest');
    assert.deepEqual(JSON.parse(options.body), {
      app_key: config.app_key, app_secret: config.app_secret, path: '/msg/send_text',
      data: { guid: config.account.guid },
    });
    return {
      status: 200,
      // Plan §14.1 and Juhebot /msg API docs, send return fields.
      json: async () => response,
    };
  });
  const call = client();
  await assert.rejects(call({ caller: 'dispatcher', endpoint: '/msg/send_text' }),
    { outcome: 'not_sent', message: /not allowed/ });
  await assert.rejects(call({ caller: 'worker', endpoint: '/client/restore' }),
    { outcome: 'not_sent', message: /not allowed/ });
  assert.equal(requests, 0);
  const send = () => call(operation);
  assert.equal(await send(), response);
  for (const rejected of [{ baseResponse: { ret: 1 } }, { baseResponse: { ret: 0 }, list: [{ ret: 1 }] }]) {
    response = rejected;
    await assert.rejects(send(), { outcome: 'rejected', message: /reported failure/ });
  }
});

test('independent API clients share the last persisted token', async t => {
  let requests = 0;
  const { stateDirectory, client } = await setup(t, async () => {
    requests += 1;
    return { status: 200, json: async () => ({ baseResponse: { ret: 0 } }) };
  });
  await writeFile(path.join(stateDirectory, 'ratelimit.json'), JSON.stringify({
    [config.account.guid]: { time: 10_000, tokens: 1 },
  }));
  const results = await Promise.allSettled([client()(operation), client()(operation)]);
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  const { reason } = results.find(x => x.status === 'rejected');
  assert.equal(reason.outcome, 'not_sent');
  assert.match(reason.message, /rate limit reached/);
  assert.equal(requests, 1);
  await assert.rejects(client()(operation), { outcome: 'not_sent', message: /rate limit reached/ });
});

test('a send with a timeout, HTTP failure, or unusable reply has an unknown outcome', async t => {
  const replies = [
    () => { throw new DOMException('simulated request timeout', 'TimeoutError'); },
    () => ({ status: 503 }),
    () => ({ status: 200, json: async () => JSON.parse('{') }),
    () => ({ status: 200, json: async () => ({ baseResponse: { ret: 0 }, list: [] }) }),
  ];
  let requests = 0;
  const { client } = await setup(t, async () => replies[requests++]());
  const call = client();
  for (const message of [/request failed/, /HTTP 503/, /invalid JSON/, /unrecognized response/]) {
    await assert.rejects(call(operation), { outcome: 'unknown', message });
  }
  assert.equal(requests, replies.length);
});

test('missing API settings fail locally before the transport is invoked', async () => {
  const call = createApiClient({
    getConfig: () => ({}),
    transport: () => assert.fail('transport must not run'),
  });
  await assert.rejects(call(operation), { outcome: 'not_sent', message: /settings are incomplete/ });
});

test('a missing Linux rate limit lock rejects the call before transport', {
  skip: process.platform !== 'linux',
}, async t => {
  const { stateDirectory } = await setup(t);
  const clientUrl = new URL('../src/lib/api-client.js', import.meta.url);
  const script = `
    import assert from 'node:assert/strict';
    import { createApiClient } from ${JSON.stringify(clientUrl.href)};
    const call = createApiClient({
      getConfig: () => (${JSON.stringify(config)}),
      stateDirectory: ${JSON.stringify(stateDirectory)},
      transport: () => assert.fail('transport must not run'),
    });
    await assert.rejects(call(${JSON.stringify(operation)}), {
      outcome: 'not_sent', message: /rate limit lock is unavailable/,
    });
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, PATH: stateDirectory },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
});
