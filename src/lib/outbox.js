import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { acquireFileLock } from './file-lock.js';

const MAX_JOBS = 20;
export const MAX_INTERVAL = 30_000;
const DAY = 86_400_000;
const JOB_ID = /^\d{16}-[a-f0-9-]{36}$/;

export async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function syncDirectory(directory) {
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function writeJson(file, value) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(value) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
    await syncDirectory(path.dirname(file));
  } finally {
    await unlink(temporary).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

async function copyAttachment(attachment, directory, index) {
  const file = 'attachment-' + index;
  const limit = (attachment.kind === 'image' ? 10 : 30) * 1024 * 1024;
  try {
    const source = await open(attachment.path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = await source.stat();
      if (!stat.isFile() || stat.size === 0 || stat.size > limit) throw new Error('Invalid attachment size or type');
      const target = await open(path.join(directory, file), 'wx', 0o600);
      try {
        const hash = createHash('sha256');
        const buffer = Buffer.alloc(64 * 1024);
        let size = 0;
        for (;;) {
          const { bytesRead } = await source.read(buffer);
          if (bytesRead === 0) break;
          size += bytesRead;
          if (size > stat.size) throw new Error('Attachment changed during copy');
          const chunk = buffer.subarray(0, bytesRead);
          await target.writeFile(chunk);
          hash.update(chunk);
        }
        if (size !== stat.size) throw new Error('Attachment changed during copy');
        await target.sync();
        return { kind: attachment.kind, name: attachment.name, file, size, sha256: hash.digest('hex') };
      } finally {
        await target.close();
      }
    } finally {
      await source.close();
    }
  } catch (cause) {
    throw new Error('Could not copy attachment ' + JSON.stringify(attachment.name), { cause });
  }
}

export function createOutbox(directory, clock = Date.now) {
  const root = path.join(directory, 'outbox');
  const state = path.join(directory, 'state');
  const jobFile = id => path.join(root, id, 'job.json');

  async function locked(action) {
    const lock = await acquireFileLock(path.join(state, 'outbox.lock'), { wait: true });
    try {
      const names = await readdir(root).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return [];
      });
      return await action(names.filter(name => JOB_ID.test(name)).sort());
    } finally {
      await lock.close();
    }
  }

  async function pending(names) {
    const jobs = [];
    for (const id of names) {
      const job = await readJson(jobFile(id));
      if (job && job.finishedAt === undefined) jobs.push(job);
    }
    return jobs;
  }

  return {
    async enqueue({ address, guid, texts, attachments, ttl }) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      const staging = await mkdtemp(path.join(root, '.staging-'));
      try {
        const copies = [];
        for (const attachment of attachments) copies.push(await copyAttachment(attachment, staging, copies.length));
        const segments = [
          ...texts.map(text => ({ text, status: 'queued' })),
          ...['image', 'file'].flatMap(kind => copies.flatMap((copy, attachment) =>
            copy.kind === kind ? [{ attachment, status: 'queued' }] : [])),
        ];
        return await locked(async names => {
          const active = await pending(names);
          if (active.length >= MAX_JOBS) throw new Error('Juhebot send queue is full');
          const remaining = active.reduce((count, job) =>
            count + job.segments.filter(segment => ['queued', 'sending'].includes(segment.status)).length, 0);
          const wait = (remaining + segments.length) * MAX_INTERVAL;
          if (wait > ttl) {
            throw new Error('Estimated queue wait of ' + (wait / 60_000) + ' minutes exceeds the ' +
              (ttl / 60_000) + '-minute job lifetime. Try again later or shorten the reply.');
          }
          const createdAt = clock();
          const sequenceFile = path.join(state, 'outbox-sequence.json');
          const sequence = (await readJson(sequenceFile) ?? 0) + 1;
          await writeJson(sequenceFile, sequence);
          const id = String(sequence).padStart(16, '0') + '-' + randomUUID();
          const job = { id, address, guid, createdAt, phase: 'queued', attachments: copies, segments };
          await writeJson(path.join(staging, 'job.json'), job);
          const destination = path.join(root, id);
          await rename(staging, destination);
          try {
            await syncDirectory(root);
          } catch (error) {
            await rm(destination, { recursive: true, force: true });
            throw error;
          }
          return job;
        });
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    },
    next: async () => (await locked(pending))[0],
    save: job => writeJson(jobFile(job.id), job),
    attachmentPath: (job, attachment) => path.join(root, job.id, attachment.file),
    async cleanup(job) {
      for (const attachment of job.attachments) {
        await rm(path.join(root, job.id, attachment.file), { force: true });
      }
    },
    async prune(days) {
      await locked(async names => {
        for (const id of names) {
          const job = await readJson(jobFile(id));
          if (job?.finishedAt !== undefined) {
            if (clock() - job.finishedAt >= days * DAY) {
              await rm(path.join(root, id), { recursive: true, force: true });
            } else {
              await this.cleanup(job);
            }
          }
        }
      });
    },
  };
}
