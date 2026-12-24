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
