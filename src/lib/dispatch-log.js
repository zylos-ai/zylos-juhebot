import { mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { readLines } from './journal.js';

const DAY = 86_400_000;
const outcomes = new Set(['pending', 'done', 'dup', 'dropped']);

function valid(entry) {
  return outcomes.has(entry?.status) && Number.isFinite(entry.time)
    && /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry.position?.filename ?? '')
    && Number.isSafeInteger(entry.position.offset) && entry.position.offset > 0
    && (entry.status !== 'pending' || typeof entry.key === 'string');
}

async function syncDirectory(directory) {
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function openDispatchLog(directory, clock = Date.now, warn = console.warn) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filename = path.join(directory, 'dispatch.jsonl');
  const handle = await open(filename, 'a+', 0o600);
  let cursor;
  let pending;
  let lastTerminal;
  let compactionDay;
  const keys = new Map();

  function apply(entry, recovering = false) {
    if (pending && (entry.key !== pending.key ||
        entry.position.filename !== pending.position.filename ||
        entry.position.offset !== pending.position.offset ||
        entry.status !== 'done')) {
      if (!recovering) throw new Error('Dispatch terminal record does not match pending record');
      // A later disposition proves the reader had already moved past this
      // position. Keep the pending key for deduplication, but do not replay it.
      keys.set(pending.key, { ...pending, status: 'done', outcome: 'unknown' });
      pending = undefined;
    }
    if (entry.key) keys.set(entry.key, entry);
    if (entry.status === 'pending') {
      pending = entry;
    } else {
      pending = undefined;
      cursor = entry.position;
      lastTerminal = entry;
    }
  }

  try {
    const { size } = await handle.stat();
    for await (const line of readLines(filename)) {
      let record;
      if (line.complete) {
        try {
          record = JSON.parse(line.bytes.toString('utf8'));
        } catch {
          // Recovery distinguishes incomplete tails from corrupt middle rows.
        }
      }
      if (!valid(record)) {
        if (line.offset + line.bytes.length + Number(line.complete) !== size) {
          await warn(`Skipped a corrupt Juhebot dispatch record at byte ${line.offset}.`);
          continue;
        }
        await handle.truncate(line.offset);
        await handle.sync();
        break;
      }
      apply(record, true);
    }
    await syncDirectory(directory);
  } finally {
    await handle.close();
  }

  return {
    get cursor() { return cursor; },
    get pending() { return pending; },
    get(key) { return keys.get(key); },
    has(key) {
      const recent = keys.get(key);
      return recent !== undefined && recent.time >= clock() - DAY;
    },
    async append(entry) {
      if (!valid(entry)) throw new Error('Invalid dispatch log entry');
      try {
        const file = await open(filename, 'a', 0o600);
        try {
          await file.writeFile(JSON.stringify(entry) + '\n');
          await file.sync();
        } finally {
          await file.close();
        }
      } catch (cause) {
        const error = new Error('Dispatch log write failed', { cause });
        error.code = 'DISPATCH_LOG_WRITE';
        throw error;
      }
      apply(entry);
    },
    async compact() {
      const now = clock();
      const day = Math.floor(now / DAY);
      if (day === compactionDay || pending) return;
      for (const [key, entry] of keys) {
        if (entry.time < now - DAY) keys.delete(key);
      }
      const records = [...keys.values()].filter(entry => entry !== lastTerminal);
      if (lastTerminal) records.push(lastTerminal);
      const temporary = filename + '.tmp';
      const file = await open(temporary, 'w', 0o600);
      try {
        try {
          await file.writeFile(records.map(entry => JSON.stringify(entry) + '\n').join(''));
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temporary, filename);
        await syncDirectory(directory);
        compactionDay = day;
      } finally {
        await unlink(temporary).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
    },
  };
}
