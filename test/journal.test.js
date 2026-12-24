import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openJournal } from '../src/lib/journal.js';

const time = Date.parse('2026-01-02T03:04:05Z');
const filename = '2026-01-02.jsonl';

async function createDirectory(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'juhebot-journal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('a batch writes independent numbered records and sequences survive restart', async t => {
  const dir = await createDirectory(t);
  const journal = await openJournal(dir, { clock: () => time });
  await Promise.all([journal.append(['first', 'second']), journal.append(['third'])]);
  const restarted = await openJournal(dir, { clock: () => time });
  await restarted.append(['fourth']);

  const data = await readFile(path.join(dir, filename), 'utf8');
  const records = data.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records, ['first', 'second', 'third', 'fourth'].map((item, index) => ({
    seq: index + 1,
    receivedAt: new Date(time).toISOString(),
    item,
  })));
});

test('the next append truncates a half-written record in the same journal instance', async t => {
  const dir = await createDirectory(t);
  const file = path.join(dir, filename);
  const warnings = [];
  const fault = new Error('injected partial write');
  let failNextWrite = false;
  const journal = await openJournal(dir, {
    clock: () => time,
    warn: (...args) => warnings.push(args),
    writeBatch: async (handle, payload) => {
      if (failNextWrite) {
        failNextWrite = false;
        await handle.writeFile(payload.slice(0, Math.floor(payload.length / 2)), 'utf8');
        throw fault;
      }
      await handle.writeFile(payload, 'utf8');
    },
  });
  await journal.append(['before']);
  const original = await readFile(file, 'utf8');
  failNextWrite = true;
  await assert.rejects(journal.append(['partial']), error => error === fault);
  const damaged = await readFile(file, 'utf8');
  assert.ok(damaged.startsWith(original + '{"seq":2,'));
  assert.ok(!damaged.endsWith('\n'));

  await journal.append(['after']);
  const recovered = await readFile(file, 'utf8');
  const expected = JSON.stringify({ seq: 2, receivedAt: new Date(time).toISOString(), item: 'after' });
  assert.equal(recovered, original + expected + '\n');
  assert.deepEqual(warnings, [
    ['Truncated incomplete journal tail', { filename, offset: Buffer.byteLength(original) }],
  ]);
});

test('the journal reader only sees committed bytes while an append is in flight', { timeout: 3000 }, async t => {
  const dir = await createDirectory(t);
  let signalPartialWrite;
  const partialWritten = new Promise(resolve => { signalPartialWrite = resolve; });
  let resumeWrite;
  const allowCompletion = new Promise(resolve => { resumeWrite = resolve; });
  let pauseWrite = false;
  const journal = await openJournal(dir, {
    clock: () => time,
    writeBatch: async (handle, payload) => {
      if (!pauseWrite) return handle.writeFile(payload, 'utf8');
      const halfway = Math.floor(payload.length / 2);
      await handle.writeFile(payload.slice(0, halfway), 'utf8');
      signalPartialWrite();
      await allowCompletion;
      await handle.writeFile(payload.slice(halfway), 'utf8');
    },
  });
  await journal.append(['first']);
  pauseWrite = true;
  const pending = journal.append(['second']);
  try {
    await Promise.race([pending, partialWritten]);
    const visible = [];
    for await (const { record } of journal.readCommitted()) visible.push(record?.item);
    assert.deepEqual(visible, ['first']);
  } finally {
    resumeWrite();
    await pending;
  }
  const visible = [];
  for await (const { record } of journal.readCommitted()) visible.push(record.item);
  assert.deepEqual(visible, ['first', 'second']);
});

for (const tail of ['{"seq":4}', '{"seq":\n']) {
  test(`recovery truncates a final invalid line (${JSON.stringify(tail)}) and warns about corrupt middle lines`, async t => {
    const dir = await createDirectory(t);
    const file = path.join(dir, filename);
    const validPrefix = '{"seq":1,"item":"第一条"}\ninvalid\n{"seq":3}\n';
    await writeFile(file, validPrefix + tail);

    const warnings = [];
    const journal = await openJournal(dir, { clock: () => time, warn: (...args) => warnings.push(args) });
    assert.equal(await readFile(file, 'utf8'), validPrefix);
    assert.deepEqual(warnings, [
      ['Skipped corrupt journal record', { filename, offset: Buffer.byteLength(validPrefix.split('invalid')[0]) }],
      ['Truncated incomplete journal tail', { filename, offset: Buffer.byteLength(validPrefix) }],
    ]);
    await journal.append(['next']);
    const lastLine = (await readFile(file, 'utf8')).trimEnd().split('\n').at(-1);
    assert.equal(JSON.parse(lastLine).seq, 4);
  });
}
