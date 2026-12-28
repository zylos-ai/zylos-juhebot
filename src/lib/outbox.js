import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { acquireFileLock } from './file-lock.js';

const MAX_JOBS = 20;
export const MAX_INTERVAL = 30_000;
const DAY = 86_400_000;
const STAGING_LIFETIME = 3_600_000;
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

export function createOutbox(directory, clock = Date.now, lockFile = acquireFileLock) {
  const root = path.join(directory, 'outbox');
  const state = path.join(directory, 'state');
  const completed = path.join(root, 'done');
  const jobFile = id => path.join(root, id, 'job.json');

  async function entries(directory) {
    return readdir(directory).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
  }

  async function locked(action) {
    const lock = await lockFile(path.join(state, 'outbox.lock'), { wait: true });
    try {
      return await action(await entries(root));
    } finally {
      await lock.close();
    }
  }

  async function archive(job) {
    for (const attachment of job.attachments) {
      await rm(path.join(root, job.id, attachment.file), { force: true });
    }
    await mkdir(completed, { recursive: true, mode: 0o700 });
    await rename(path.join(root, job.id), path.join(completed, job.id));
    await syncDirectory(completed);
    await syncDirectory(root);
  }

  async function pending(names) {
    const jobs = [];
    for (const id of names.filter(name => JOB_ID.test(name))) {
      const job = await readJson(jobFile(id));
      if (job && job.finishedAt === undefined) jobs.push(job);
    }
    return jobs;
  }

  return {
    async enqueue({ address, guid, texts, attachments, ttl, maxInterval = MAX_INTERVAL }) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      const staging = await mkdtemp(path.join(root, '.staging-'));
      try {
        const copies = [];
        for (const attachment of attachments) copies.push(await copyAttachment(attachment, staging, copies.length));
        const segments = [
          ...texts.map(text => ({ ...(typeof text === 'string' ? { text } : text), status: 'queued' })),
          ...['image', 'file'].flatMap(kind => copies.flatMap((copy, attachment) =>
            copy.kind === kind ? [{ attachment, status: 'queued' }] : [])),
        ];
        return await locked(async names => {
          const active = await pending(names);
          if (active.length >= MAX_JOBS) throw new Error('Juhebot send queue is full');
          const remaining = active.reduce((count, job) =>
            count + job.segments.filter(segment => ['queued', 'sending'].includes(segment.status)).length, 0);
          const wait = (remaining + segments.length) * maxInterval;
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
    async next() {
      const names = (await entries(root)).filter(name => JOB_ID.test(name)).sort();
      for (const id of names) {
        const job = await readJson(jobFile(id));
        if (!job) continue;
        if (job.finishedAt === undefined) return job;
        // Recover a terminal result committed before the archive move.
        await archive(job);
      }
    },
    async list() {
      const jobs = [];
      for (const directory of [root, completed]) {
        for (const id of (await entries(directory)).filter(name => JOB_ID.test(name)).sort()) {
          const job = await readJson(path.join(directory, id, 'job.json'));
          if (job) jobs.push({ id, target: job.address.target, createdAt: job.createdAt, reason: job.reason,
            segments: job.segments.map(segment => segment.status) });
        }
      }
      return jobs;
    },
    async cancel(id) {
      if (!JOB_ID.test(id)) throw new Error('Invalid Juhebot job ID');
      const job = await readJson(jobFile(id));
      if (!job || job.finishedAt !== undefined || job.segments.every(segment => segment.status !== 'queued')) {
        throw new Error('Juhebot job has no queued segments');
      }
      await writeJson(path.join(root, id, 'cancel.json'), { requestedAt: clock() });
    },
    async isCancelled(job) {
      return Boolean(await readJson(path.join(root, job.id, 'cancel.json')));
    },
    save: job => writeJson(jobFile(job.id), job),
    attachmentPath: (job, attachment) => path.join(root, job.id, attachment.file),
    archive,
    async prune(days) {
      const cutoff = clock() - days * DAY;
      for (const id of (await entries(completed)).filter(name => JOB_ID.test(name))) {
        const job = await readJson(path.join(completed, id, 'job.json'));
        if (job?.finishedAt <= cutoff) await rm(path.join(completed, id), { recursive: true, force: true });
      }
      for (const name of (await entries(root)).filter(name => name.startsWith('.staging-'))) {
        const entry = path.join(root, name);
        const info = await stat(entry).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (info?.isDirectory() && clock() - info.mtimeMs >= STAGING_LIFETIME) {
          await rm(entry, { recursive: true, force: true });
        }
      }
    },
  };
}
