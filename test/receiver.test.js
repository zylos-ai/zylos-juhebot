import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { createReceiver } from '../src/lib/receiver.js';
import { batch, guid, probe, single } from './fixtures/callbacks.js';

const config = {
  app_key: 'fake-app-key',
  app_secret: 'fake-app-secret',
  callback_token: 'fake-path-token',
  account: { guid },
  requireSignature: true,
};
const now = 1_760_000_000_000;
const path = '/juhebot/webhook/' + config.callback_token;
const oldHeaders = { appkey: config.app_key, appsecret: config.app_secret };

function sign(body, age = 0) {
  const timestamp = String(now / 1000 - age);
  const digest = createHmac('sha256', config.app_secret).update(timestamp + '.' + body).digest('hex');
  return { 'x-jh-timestamp': timestamp, 'x-jh-sign': digest };
}

async function fixture(t, { strict = true, append } = {}) {
  const records = [];
  const logs = [];
  const logger = (...args) => logs.push(args);
  const server = createServer(createReceiver({
    getConfig: () => ({ ...config, requireSignature: strict }),
    clock: () => now,
    journal: { append: append ?? (async (...args) => records.push(args)) },
    log: { warn: logger, info: logger, error: logger },
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  async function post(payload, { headers, route = path, chunked = false } = {}) {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const effectiveHeaders = typeof headers === 'function' ? headers(body) : headers;
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1',
        port: server.address().port,
        method: 'POST',
        path: route,
        headers: {
          ...(chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': Buffer.byteLength(body) }),
          ...effectiveHeaders,
        },
        timeout: 2000,
      }, response => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('Webhook test timed out')));
      req.end(body);
    });
  }
  return { post, records, logs };
}

test('strict mode checks path, signature and GUID before journaling', async t => {
  const { post, records, logs } = await fixture(t);
  assert.equal(await post(single, { route: '/juhebot/webhook/incorrect' }), 404);
  assert.equal(await post(single), 401);
  assert.equal(await post(single, { headers: oldHeaders }), 401);
  assert.equal(await post(single, { headers: body => sign(body, 301) }), 401);
  assert.equal(await post(single, { headers: () => sign('different body') }), 401);
  assert.equal(await post({ ...single, guid: 'fake-other-guid' }, { headers: sign }), 403);
  assert.equal(records.length, 0);
  assert.equal(await post(batch, { headers: sign }), 200);
  assert.deepEqual(records, [[batch.data, { notifyType: 1011, guid }]]);
  assert.equal(JSON.stringify(logs).includes(config.callback_token), false);
  assert.equal(JSON.stringify(logs).includes(single.data.msg_id), false);
});

test('compatibility mode accepts legacy headers or registered GUID but validates any signature', async t => {
  const { post, records } = await fixture(t, { strict: false });
  assert.equal(await post(single, { headers: oldHeaders }), 200);
  assert.equal(await post(single), 200);
  assert.equal(await post({ ...single, guid: 'fake-other-guid' }, { headers: oldHeaders }), 403);
  assert.equal(await post({ ...single, guid: 'fake-other-guid' }), 401);
  assert.equal(await post(single, { headers: { ...oldHeaders, 'x-jh-sign': 'invalid' } }), 401);
  assert.equal(records.length, 2);
});

test('11001 probes only log reachability and reject an unknown GUID', async t => {
  const journal = async () => assert.fail('Probe must never enter the journal');
  const weak = await fixture(t, { strict: false, append: journal });
  assert.equal(await weak.post(probe), 200);
  assert.deepEqual(weak.logs, [['Callback reachable (source unverified)']]);
  assert.equal(await weak.post({ ...probe, guid: 'fake-other-guid' }), 403);
  const strict = await fixture(t, { append: journal });
  assert.equal(await strict.post(probe), 401);
  assert.equal(await strict.post(probe, { headers: sign }), 200);
});

test('oversize and malformed bodies are rejected and persistence failure returns HTTP 500', async t => {
  const { post } = await fixture(t, { append: async () => { throw new Error('Simulated I/O failure'); } });
  assert.equal(await post('x'.repeat(1024 * 1024 + 1)), 413);
  assert.equal(await post('x'.repeat(1024 * 1024 + 1), { chunked: true, headers: sign }), 413);
  assert.equal(await post('not-json', { headers: sign }), 400);
  assert.equal(await post(single, { headers: sign }), 500);
});
