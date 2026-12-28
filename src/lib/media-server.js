import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { readJson, writeJson } from './outbox.js';

const ROUTE = '/juhebot/media/';
const TOKEN_LIFETIME = 600_000;
const JOB_ID = /^\d{16}-[a-f0-9-]{36}$/;
const TOKEN_ROUTE = /^\/juhebot\/media\/([a-f0-9]{64})\/[^/?]+$/;

export async function openMediaServer({ directory, getPublicUrl, clock = Date.now }) {
  const state = path.join(directory, 'state');
  const outbox = path.join(directory, 'outbox');
  const file = path.join(state, 'media-tokens.json');
  await mkdir(state, { recursive: true, mode: 0o700 });
  // Old tokens were issued by a worker that is no longer running. The next
  // upload attempt receives a fresh URL, including during upload recovery.
  const oldTokens = await readJson(file);
  let tokens = Object.create(null);
  if (oldTokens !== null) await writeJson(file, tokens);

  async function update(next) {
    tokens = next;
    await writeJson(file, next);
  }

  return {
    async withDownload({ job, attachment }, upload) {
      if (!JOB_ID.test(job.id) || !/^attachment-\d+$/.test(attachment.file)) {
        throw new Error('Invalid outbound media reference');
      }
      const publicBase = await getPublicUrl();
      if (!publicBase) throw new Error('Set publicBaseUrl to an HTTPS address to send Juhebot attachments');
      const base = new URL(publicBase);
      if (base.protocol !== 'https:' || base.username || base.password) {
        throw new Error('Juhebot media needs an HTTPS public URL');
      }
      const token = randomBytes(32).toString('hex');
      const registered = { jobId: job.id, file: attachment.file, size: attachment.size,
        sha256: attachment.sha256, expiresAt: clock() + TOKEN_LIFETIME };
      const url = new URL(ROUTE + token + '/' + encodeURIComponent(attachment.name), base);
      try {
        await update({ ...tokens, [token]: registered });
        return await upload(url.href);
      } finally {
        const next = { ...tokens };
        delete next[token];
        await update(next);
      }
    },
    async handle(request, response) {
      request.resume();
      const token = TOKEN_ROUTE.exec(request.url)?.[1];
      const entry = token && Object.hasOwn(tokens, token) ? tokens[token] : null;
      if (!entry || clock() >= entry.expiresAt || !['GET', 'HEAD'].includes(request.method)) {
        response.writeHead(404).end();
        return;
      }
      const filename = path.join(outbox, entry.jobId, entry.file);
      const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        .catch(() => null);
      if (!handle) {
        response.writeHead(404).end();
        return;
      }
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size !== entry.size || clock() >= entry.expiresAt || !Object.hasOwn(tokens, token)) {
          response.writeHead(404).end();
          return;
        }
        response.writeHead(200, {
          'Content-Type': 'application/octet-stream', 'Content-Length': stat.size, 'Cache-Control': 'no-store',
        });
        if (request.method === 'HEAD') {
          response.end();
          return;
        }
        await pipeline(handle.createReadStream(), response).catch(() => {});
      } finally {
        await handle.close();
      }
    },
  };
}
