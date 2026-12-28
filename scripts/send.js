#!/usr/bin/env node

import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, readConfig, resolvePublicBaseUrl } from '../src/lib/config.js';
import { authorizeAttachments, readOutbound, readProcessStdin, withinDirectories } from '../src/lib/outbound.js';
import { createOutbox } from '../src/lib/outbox.js';
import { queueReply } from '../src/lib/send-policy.js';

async function attachmentDirectories() {
  const components = path.dirname(DATA_DIR);
  const directories = [path.join(components, '..', 'workspace'), '/tmp', '/zylos/data/.c4-outbound'];
  const entries = await readdir(components, { withFileTypes: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  for (const entry of entries.filter(entry => entry.isDirectory())) {
    const media = path.join(components, entry.name, 'media');
    const info = await lstat(media).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info?.isDirectory()) directories.push(media);
  }
  return directories;
}

async function authorizeFiles(attachments) {
  if (!attachments.length) return attachments;
  const allowAttachment = withinDirectories(await attachmentDirectories());
  const files = [];
  for (const attachment of attachments) {
    const resolved = await realpath(attachment.path).catch(() => null);
    const file = resolved ? { ...attachment, path: resolved } : attachment;
    await authorizeAttachments([file], allowAttachment);
    files.push(file);
  }
  return files;
}

try {
  let raw;
  const argv = process.argv.slice(2);
  const request = readOutbound(argv, () => { raw = readProcessStdin(); return raw; });
  if (request.attachments.length === 0 && request.text.trimStart().startsWith('[MEDIA:')) {
    throw new Error('Use c4-send --attach to send files');
  }
  if (process.env.ZYLOS_SYSTEM_SEND === '1') {
    const c4Id = raw ? JSON.parse(raw).c4_id : null;
    const preview = request.text.slice(0, 80)
      .replace(/https?:\/\/\S+|[A-Za-z0-9_=-]{24,}/g, '[redacted]');
    console.error('Juhebot ignored Core system notice', JSON.stringify({
      endpoint: request.endpoint, c4Id, length: request.text.length, preview,
    }));
  } else if (request.text !== '[SKIP]') {
    const config = readConfig();
    if (request.attachments.length && !resolvePublicBaseUrl(config)) {
      throw new Error('Set publicBaseUrl to an HTTPS address to send Juhebot attachments');
    }
    const attachments = await authorizeFiles(request.attachments);
    await queueReply({ ...request, attachments, directory: DATA_DIR, config, outbox: createOutbox(DATA_DIR) });
  }
} catch (error) {
  console.error('SEND_FAILED ' + error.message);
  process.exitCode = 1;
}
