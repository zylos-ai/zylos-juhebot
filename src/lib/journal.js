import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const JOURNAL_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const NEWLINE = 0x0a;

async function* readLines(filePath) {
  let fragments = [];
  let offset = 0;
  for await (const chunk of createReadStream(filePath)) {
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

function parseLine(line) {
  if (!line.complete) return null;
  try {
    const record = JSON.parse(line.bytes.toString('utf8'));
    return Number.isSafeInteger(record?.seq) && record.seq > 0 ? record : null;
  } catch {
    return null;
  }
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
  for (const filename of (await readdir(directory)).filter(name => JOURNAL_FILE.test(name)).sort()) {
    seq = Math.max(seq, await recoverFile(directory, filename, warn));
  }

  let tail = Promise.resolve();
  let fileToRecover;

  async function appendBatch(items, receivedAt, { notifyType, guid }) {
    if (fileToRecover) {
      seq = Math.max(seq, await recoverFile(directory, fileToRecover, warn));
      fileToRecover = undefined;
    }
    const filename = receivedAt.slice(0, 10) + '.jsonl';
    const payload = items.map((item, index) => JSON.stringify({
      seq: seq + index + 1,
      receivedAt,
      notifyType,
      guid,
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
    } catch (error) {
      fileToRecover = filename;
      throw error;
    } finally {
      await file.close();
    }
    seq += items.length;
  }

  return {
    append(items, metadata = {}) {
      if (items.length === 0) return Promise.resolve();
      const receivedAt = new Date(clock()).toISOString();
      const result = tail.then(() => appendBatch(items, receivedAt, metadata));
      tail = result.catch(() => {});
      return result;
    },
  };
}
