#!/usr/bin/env node

import { DATA_DIR, readConfig } from '../src/lib/config.js';
import { readOutbound, readProcessStdin } from '../src/lib/outbound.js';
import { createOutbox } from '../src/lib/outbox.js';
import { queueReply } from '../src/lib/send-policy.js';

const LEGACY_MEDIA_LINE = /^\[MEDIA:\w+\].+$/;

try {
  let raw;
  const argv = process.argv.slice(2);
  const request = readOutbound(argv, () => { raw = readProcessStdin(); return raw; });
  if (request.attachments.length === 0 && LEGACY_MEDIA_LINE.test(request.text)) {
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
    await queueReply({ ...request, directory: DATA_DIR, config: readConfig(), outbox: createOutbox(DATA_DIR) });
  }
} catch (error) {
  console.error('SEND_FAILED ' + error.message);
  process.exitCode = 1;
}
