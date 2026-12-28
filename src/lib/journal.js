import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isUserSender } from './access.js';

const JOURNAL_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const NEWLINE = 0x0a;

export async function* readLines(filePath, { start: offset = 0, limit } = {}) {
  let fragments = [];
  if (limit !== undefined && offset >= limit) return;
  for await (const chunk of createReadStream(filePath, { start: offset, end: limit === undefined ? undefined : limit - 1 })) {
    let start = 0;
    for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
      fragments.push(chunk.subarray(start, end));
      const bytes = Buffer.concat(fragments);
      yield { bytes, offset, complete: true };
      offset += bytes.length + 1;
      fragments = [];
      start = end + 1;
    }
    if (start < chunk.length) fragments.push(chunk.subarray(start));
  }
  if (fragments.length > 0) {
    yield { bytes: Buffer.concat(fragments), offset, complete: false };
  }
}

export function parseLine(line) {
  if (!line.complete) return null;
  try {
    const record = JSON.parse(line.bytes.toString('utf8'));
    return Number.isSafeInteger(record?.seq) && record.seq > 0 ? record : null;
  } catch {
    return null;
  }
}

export async function readRecentSenders(directory, config, limit) {
  const senders = new Map();
  const files = await readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const filename of files.filter(name => JOURNAL_FILE.test(name)).sort()) {
    try {
      for await (const line of readLines(path.join(directory, filename))) {
        const record = parseLine(line);
        if (record?.guid !== config.account?.guid || ![1010, 1011].includes(record?.notifyType)) continue;
        const item = record.item ?? {};
        const group = item.is_chatroom_msg === 1;
        const wxid = group ? item.chatroom_sender : item.from_username;
        if (!isUserSender(wxid, config.account?.wxid)) continue;
        senders.delete(wxid);
        senders.set(wxid, { wxid, nickname: item.nickname ?? '', ...(group ? { room: item.chatroom } : {}) });
        if (senders.size > limit) senders.delete(senders.keys().next().value);
      }
    } catch (error) {
      // A retention sweep can remove the file after it was listed.
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return [...senders.values()].reverse();
}

async function recoverFile(directory, filename, warn) {
  const filePath = path.join(directory, filename);
  const { size } = await stat(filePath);
  let lastSeq = 0;
  for await (const line of readLines(filePath)) {
    const record = parseLine(line);
    if (record) {
      lastSeq = Math.max(lastSeq, record.seq);
      continue;
    }

    const end = line.offset + line.bytes.length + Number(line.complete);
    if (end !== size) {
      warn('Skipped corrupt journal record', { filename, offset: line.offset });
      continue;
    }

    const file = await open(filePath, 'r+');
    try {
      await file.truncate(line.offset);
      await file.sync();
    } finally {
      await file.close();
    }
    warn('Truncated incomplete journal tail', { filename, offset: line.offset });
  }
  return lastSeq;
}

export async function openJournal(directory, {
  clock = Date.now,
  warn = console.warn,
  writeBatch = (file, payload) => file.writeFile(payload, 'utf8'),
} = {}) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let seq = 0;
  const committed = new Map();
  for (const filename of (await readdir(directory)).filter(name => JOURNAL_FILE.test(name)).sort()) {
    seq = Math.max(seq, await recoverFile(directory, filename, warn));
    committed.set(filename, (await stat(path.join(directory, filename))).size);
  }

  let tail = Promise.resolve();
  let fileToRecover;

  async function appendBatch(items, receivedAt, { notifyType, guid, replayId, replayOriginalKey, originalReceivedAt }) {
    if (fileToRecover) {
      seq = Math.max(seq, await recoverFile(directory, fileToRecover, warn));
      committed.set(fileToRecover, (await stat(path.join(directory, fileToRecover))).size);
      fileToRecover = undefined;
    }
    const filename = receivedAt.slice(0, 10) + '.jsonl';
    const payload = items.map((item, index) => JSON.stringify({
      seq: seq + index + 1,
      receivedAt,
      notifyType,
      guid,
      replayId,
      replayOriginalKey,
      originalReceivedAt,
      item,
    }) + '\n').join('');

    const file = await open(path.join(directory, filename), 'a', 0o600);
    try {
      await writeBatch(file, payload);
      await file.sync();
      const journalDirectory = await open(directory, 'r');
      try {
        await journalDirectory.sync();
      } finally {
        await journalDirectory.close();
      }
      committed.set(filename, (await file.stat()).size);
    } catch (error) {
      fileToRecover = filename;
      if (!committed.has(filename)) committed.set(filename, 0);
      throw error;
    } finally {
      await file.close();
    }
    seq += items.length;
  }

  return {
    async readRecord({ filename, offset }) {
      if (!JOURNAL_FILE.test(filename) || offset > (committed.get(filename) ?? 0)) return null;
      for await (const line of readLines(path.join(directory, filename), { limit: offset })) {
        if (line.offset + line.bytes.length + Number(line.complete) === offset) return parseLine(line);
      }
      return null;
    },
    async *readCommitted(cursor) {
      for (const [filename, limit] of [...committed].sort(([a], [b]) => a.localeCompare(b))) {
        if (cursor && filename < cursor.filename) continue;
        const start = filename === cursor?.filename ? cursor.offset : 0;
        try {
          for await (const line of readLines(path.join(directory, filename), { start, limit })) {
            yield {
              record: parseLine(line),
              position: { filename, offset: line.offset + line.bytes.length + Number(line.complete) },
            };
          }
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
    },
    prune(now, retentionDays, cursor) {
      const operation = tail.then(async () => {
        const cutoff = new Date(now - retentionDays * 86_400_000).toISOString().slice(0, 10) + '.jsonl';
        const expired = [...committed.keys()].filter(filename => filename < cutoff);
        let unprocessed = 0;
        for (const filename of expired) {
          if (cursor && filename < cursor.filename) continue;
          const start = filename === cursor?.filename ? cursor.offset : 0;
          try {
            for await (const line of readLines(path.join(directory, filename), { start, limit: committed.get(filename) })) {
              const record = parseLine(line);
              if (record?.notifyType === 1010 || record?.notifyType === 1011) unprocessed += 1;
            }
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
        }
        if (unprocessed > 0) {
          console.info(`Juhebot journal cleanup will delete ${unprocessed} unprocessed messages.`);
        }
        for (const filename of expired) {
          await unlink(path.join(directory, filename)).catch(error => {
            if (error.code !== 'ENOENT') throw error;
          });
          committed.delete(filename);
          if (fileToRecover === filename) fileToRecover = undefined;
        }
      });
      tail = operation.catch(() => {});
      return operation;
    },
    append(items, metadata = {}) {
      if (items.length === 0) return Promise.resolve();
      const receivedAt = new Date(clock()).toISOString();
      const result = tail.then(() => appendBatch(items, receivedAt, metadata));
      tail = result.catch(() => {});
      return result;
    },
  };
}
