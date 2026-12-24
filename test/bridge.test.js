import assert from 'node:assert/strict';
import test from 'node:test';
import { sendToC4 } from '../src/lib/bridge.js';

const packet = { endpoint: 'test|to:wxid_owner', content: 'message', sessionGroup: 'dm-test:wxid_owner' };

// c4-receive --json response contract follows Core's c4-receive.js
// and the WeChat bridge's persisted result classification.
test('structured C4 rejection uses persistence, including UNHEALTHY_NOTIFY', async () => {
  for (const [persisted, expected] of [[['D1'], 'stored'], [[], 'not_stored'], [null, 'unknown']]) {
    let calls = 0;
    const outcome = await sendToC4(packet, { execute: (_cmd, _args, options, callback) => {
      calls += 1;
      assert.equal(options.timeout, undefined);
      callback(new Error('c4-receive exited nonzero'), JSON.stringify({
        ok: false, error: { code: 'UNHEALTHY_NOTIFY_FAILED', persisted },
      }));
    } });
    assert.equal(outcome, expected);
    assert.equal(calls, 1);
  }
});

test('only an actual spawn failure is retried once', async () => {
  const spawnFailure = Object.assign(new Error('mock spawn failure'), { code: 'ENOENT', syscall: 'spawn node' });
  for (const [failure, expected, count] of [[spawnFailure, 'not_stored', 2], [new Error('exited'), 'unknown', 1]]) {
    let calls = 0;
    const outcome = await sendToC4(packet, { retryDelayMs: 1, execute: (_cmd, _args, _options, callback) => {
      calls += 1;
      callback(failure, '');
    } });
    assert.equal(outcome, expected);
    assert.equal(calls, count);
  }
});
