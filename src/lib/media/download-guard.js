import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

export const MAX_MEDIA_BYTES = 30 * 1024 * 1024;

export class DownloadError extends Error {
  constructor(code, retryable = false) {
    super('Juhebot media download failed: ' + code);
    this.code = code;
    this.retryable = retryable;
  }
}

function extension(kind, prefix) {
  if (kind === 'image') {
    if (prefix.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'jpg';
    if (prefix.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
    if (/^GIF8[79]a/.test(prefix.toString('ascii'))) return 'gif';
    if (prefix.toString('ascii', 0, 4) === 'RIFF' && prefix.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  }
  if (prefix.toString('ascii', 0, 5) === '%PDF-') return 'pdf';
  return 'bin';
}

export async function saveIncomingMedia({
  directory, downloader, account, kind, msgFields, messageId, clock = Date.now,
}) {
  const expectedSize = msgFields.file_size;
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) throw new DownloadError('SIZE_MISMATCH');
  if (expectedSize === 0) throw new DownloadError('EMPTY');
  if (expectedSize > MAX_MEDIA_BYTES) throw new DownloadError('TOO_LARGE');

  await mkdir(directory, { recursive: true, mode: 0o700 });
  const uuid = randomUUID();
  const temporary = path.join(directory, '.part-' + uuid);
  const output = await open(temporary, 'wx', 0o600);
  try {
    let size = 0;
    let prefix = Buffer.alloc(0);
    const { stream, declaredSize } = await downloader.open({ account, kind, msgFields, maxBytes: expectedSize });
    if (declaredSize !== expectedSize) {
      await stream[Symbol.asyncIterator]().return();
      throw new DownloadError('SIZE_MISMATCH');
    }
    for await (const part of stream) {
      const chunk = Buffer.from(part);
      size += chunk.length;
      if (size > MAX_MEDIA_BYTES) throw new DownloadError('TOO_LARGE');
      if (size > expectedSize) throw new DownloadError('SIZE_MISMATCH');
      if (prefix.length < 12) prefix = Buffer.concat([prefix, chunk.subarray(0, 12 - prefix.length)]);
      await output.writeFile(chunk);
    }
    if (size === 0) throw new DownloadError('EMPTY');
    if (size !== expectedSize) throw new DownloadError('SIZE_MISMATCH');
    await output.sync();
    const digest = createHash('sha256').update(messageId).digest('hex').slice(0, 16);
    const name = 'juhebot-' + clock() + '-' + digest + '-' + uuid + '.' + extension(kind, prefix);
    const destination = path.join(directory, name);
    await rename(temporary, destination);
    return destination;
  } catch (error) {
    if (error instanceof DownloadError) throw error;
    throw new DownloadError('UPSTREAM', true);
  } finally {
    await output.close();
    await rm(temporary, { force: true });
  }
}

export async function pruneIncomingMedia(directory, now, days) {
  const files = await readdir(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  const cutoff = now - days * 86_400_000;
  for (const name of files) {
    if (!/^(?:juhebot-\d+-[a-f0-9-]+\.[a-z]+|\.part-[a-f0-9-]+)$/.test(name)) continue;
    const filename = path.join(directory, name);
    const info = await stat(filename).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info?.isFile() && info.mtimeMs <= cutoff) await rm(filename, { force: true });
  }
}
