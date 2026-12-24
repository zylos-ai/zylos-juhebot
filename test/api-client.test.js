import assert from 'node:assert/strict';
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
  await assert.rejects(call({ caller: 'dispatcher', endpoint: '/msg/send_text' }), /not allowed/);
  await assert.rejects(call({ caller: 'worker', endpoint: '/client/restore' }), /not allowed/);
  assert.equal(requests, 0);
  const send = () => call({ caller: 'worker', endpoint: '/msg/send_text' });
  assert.equal(await send(), response);
  for (const rejected of [{ baseResponse: { ret: 1 } }, { baseResponse: { ret: 0 }, list: [{ ret: 1 }] }]) {
    response = rejected;
    await assert.rejects(send(), /reported failure/);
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
  const operation = { caller: 'worker', endpoint: '/msg/send_text' };
  const results = await Promise.allSettled([client()(operation), client()(operation)]);
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  assert.match(results.find(x => x.status === 'rejected').reason.message, /rate limit reached/);
  assert.equal(requests, 1);
  await assert.rejects(client()(operation), /rate limit reached/);
});
