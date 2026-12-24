import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readOwnerConfig, resetOwner, setOwner } from '../src/lib/owner.js';

test('owner updates and concurrent reads share a lock and preserve other config', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'juhebot-owner-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configFile = path.join(directory, 'config.json');
  await writeFile(configFile, JSON.stringify({ dmPolicy: 'allowlist', dmAllowFrom: ['wxid_friend'] }), { mode: 0o600 });
  const notices = [];
  const options = { directory, clock: () => 1_700_000_000_000, notice: async text => notices.push(text) };
  const [first, owner, second] = await Promise.all([
    readOwnerConfig(directory), setOwner('wxid_owner', options), readOwnerConfig(directory),
  ]);
  assert.equal(owner.wxid, 'wxid_owner');
  for (const snapshot of [first, second]) {
    assert.deepEqual(snapshot.dmAllowFrom, ['wxid_friend']);
    if (snapshot.owner) assert.deepEqual(snapshot.owner, owner);
  }
  assert.deepEqual((await readOwnerConfig(directory)).owner, owner);
  assert.equal((await stat(configFile)).mode & 0o777, 0o600);

  const before = await readFile(configFile, 'utf8');
  await mkdir(configFile + '.owner.tmp');
  await assert.rejects(setOwner('wxid_other', options), /locked command failed/);
  assert.equal(await readFile(configFile, 'utf8'), before);
  assert.equal(notices.length, 1);
  await rm(configFile + '.owner.tmp', { recursive: true });

  await resetOwner(options);
  assert.equal((await readOwnerConfig(directory)).owner.bound, false);
  assert.equal(notices.length, 2);
});
