import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { acquireFileLock } from './file-lock.js';
import { readLines } from './journal.js';
import { readJson, writeJson } from './outbox.js';

const KEY = /^[a-z0-9-]+:[A-Za-z0-9_.:-]{1,160}$/;
const REQUEST = /^[a-f0-9]{64}\.json$/;

export async function requestReplay(state, key) {
  if (typeof key !== 'string' || !KEY.test(key) || key.includes(':replay:')) throw new Error('Invalid Juhebot dispatch key');
  const directory = path.join(state, 'replay');
  const lock = await acquireFileLock(path.join(state, 'replay.lock'), { wait: true });
  try {
    const filename = createHash('sha256').update(key).digest('hex') + '.json';
    const request = path.join(directory, filename);
    const replayPrefix = key + ':replay:';
    let outcome;
    // Check the pending marker before the log. The dispatcher removes it only
    // after writing a disposition, so there is no gap in the duplicate check.
    if (await readJson(request)) throw new Error('A replay for this message is already pending');
    for await (const line of readLines(path.join(state, 'dispatch.jsonl'))) {
      if (!line.complete) continue;
      let record;
      try {
        record = JSON.parse(line.bytes.toString('utf8'));
      } catch {
        continue;
      }
      if (record?.status !== 'done') continue;
      if (record.key === key) outcome = record.outcome;
      if (record.outcome === 'stored' && typeof record.key === 'string' && record.key.startsWith(replayPrefix) &&
          /^[a-f0-9-]{36}$/.test(record.key.slice(replayPrefix.length))) {
        throw new Error('A replay for this message is already stored in Core');
      }
    }
    if (outcome !== 'unknown') throw new Error('Only a retained unknown outcome can be replayed');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeJson(request, { key, replayId: randomUUID() });
  } finally {
    await lock.close();
  }
}

export function createReplayEnqueuer(state) {
  const appended = new Set();
  return async function enqueueReplays(journal, log) {
    const directory = path.join(state, 'replay');
    const names = await readdir(directory).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    for (const name of names.filter(name => REQUEST.test(name)).sort()) {
      const request = path.join(directory, name);
      const { key, replayId } = await readJson(request);
      const disposition = log.get(key);
      if (log.get(key + ':replay:' + replayId) || disposition?.outcome !== 'unknown') {
        await rm(request, { force: true });
        appended.delete(replayId);
        continue;
      }
      if (appended.has(replayId)) continue;
      const record = await journal.readRecord(disposition.position);
      if (!record || ![1010, 1011].includes(record.notifyType)) {
        await rm(request, { force: true });
        continue;
      }
      // Keep the request pending until the dispatcher records a disposition.
      // If a restart re-appends it, the stable replay ID deduplicates the delivery.
      await journal.append([record.item], {
        guid: record.guid, notifyType: record.notifyType, replayId, replayOriginalKey: key,
        originalReceivedAt: record.originalReceivedAt ?? record.receivedAt,
      });
      appended.add(replayId);
    }
  };
}
