import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { c4Fixture } from './helpers/c4-fixture.js';

test('an occupied callback port fails startup before opening journal or dispatcher state', async t => {
  const { zylosDir } = c4Fixture(t);
  const busy = createServer();
  const ready = once(busy, 'listening');
  busy.listen(0, '127.0.0.1');
  await ready;
  t.after(() => new Promise(resolve => busy.close(resolve)));
  const component = new URL('../src/index.js', import.meta.url);
  const script = 'import { main } from ' + JSON.stringify(component.href)
    + '; await main({ port: ' + busy.address().port + ' });';
  await assert.rejects(promisify(execFile)(process.execPath, ['--input-type=module', '-e', script],
    { timeout: 3000 }), { code: 1, stderr: /EADDRINUSE/ });
  assert.equal(existsSync(path.join(zylosDir, 'components', 'juhebot', 'journal')), false);
  assert.equal(existsSync(path.join(zylosDir, 'components', 'juhebot', 'state')), false);
});
