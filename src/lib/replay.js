import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { readLines } from './journal.js';
import { readJson, writeJson } from './outbox.js';

const KEY = /^[a-z0-9-]+:[A-Za-z0-9_.:-]{1,160}$/;
const REQUEST = /^[a-f0-9-]{36}\.json$/;

export async function requestReplay(state, key) {
  if (!KEY.test(key ?? '')) throw new Error('Invalid Juhebot dispatch key');
  let outcome;
  for await (const line of readLines(path.join(state, 'dispatch.jsonl'))) {
    if (!line.complete) continue;
    try {
      const record = JSON.parse(line.bytes.toString('utf8'));
      if (record.key === key && record.status === 'done') outcome = record.outcome;
    } catch {
      // Ignore corrupt records as the dispatcher does on recovery.
    }
  }
  if (outcome !== 'unknown') throw new Error('Only a retained unknown outcome can be replayed');
  const directory = path.join(state, 'replay');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeJson(path.join(directory, randomUUID() + '.json'), { key });
}

export async function enqueueReplays(state, journal, log) {
  const directory = path.join(state, 'replay');
  const names = await readdir(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  for (const name of names.filter(name => REQUEST.test(name)).sort()) {
    const request = path.join(directory, name);
    const claimed = request + '.claimed';
    await rename(request, claimed);
    try {
      const { key } = await readJson(claimed);
      const disposition = log.get(key);
      if (disposition?.outcome !== 'unknown') continue;
      const record = await journal.readRecord(disposition.position);
      if (!record || ![1010, 1011].includes(record.notifyType)) continue;
      await journal.append([record.item], {
        guid: record.guid, notifyType: record.notifyType, replayId: name.slice(0, -5),
        originalReceivedAt: record.originalReceivedAt ?? record.receivedAt,
      });
    } finally {
      await rm(claimed, { force: true });
    }
  }
}
