#!/usr/bin/env node
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sendToC4 } from './lib/bridge.js';
import { DATA_DIR, readConfig } from './lib/config.js';
import { openDispatchLog } from './lib/dispatch-log.js';
import { createDispatcher } from './lib/dispatcher.js';
import { openJournal } from './lib/journal.js';
import { notifyOwner, readOwnerConfig } from './lib/owner.js';
import { createReceiver } from './lib/receiver.js';

async function main() {
  if (!readConfig().enabled) return;

  const journal = await openJournal(path.join(DATA_DIR, 'journal'));
  let dispatcher;
  try {
    const log = await openDispatchLog(path.join(DATA_DIR, 'state'), Date.now, async message => {
      await notifyOwner(message).catch(() => console.warn('Juhebot owner notice failed'));
    });
    dispatcher = createDispatcher({
      journal, log, getConfig: readOwnerConfig, deliver: sendToC4, notice: notifyOwner,
      requestRetryNotice: async () => console.warn('Juhebot private message was not stored in Core'),
      handleEvent: async ({ notifyType }) => console.info('Juhebot callback event received', notifyType),
    });
  } catch {
    await notifyOwner('Juhebot could not recover dispatcher state. Inbound messages remain in the journal.')
      .catch(() => console.warn('Juhebot owner notice failed'));
  }
  const receive = createReceiver({
    getConfig() {
      const config = readConfig();
      return config.enabled ? config : {};
    },
    journal,
  });

  const server = createServer((request, response) => {
    response.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (request.url.startsWith('/juhebot/media/')) {
      request.resume();
      response.writeHead(501).end('Juhebot media delivery is unavailable');
      return;
    }
    receive(request, response).catch(() => {
      console.error('Juhebot webhook request failed');
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  server.on('error', (error) => {
    console.error('Juhebot listener error', error.code);
    process.exitCode = 1;
  });
  server.listen(3497, '127.0.0.1', () => console.log('Juhebot callback listener is ready'));
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      stopping = true;
      server.close();
    });
  }
  while (dispatcher && !stopping) {
    try {
      await dispatcher.run();
    } catch (error) {
      console.error('Juhebot dispatcher could not process the journal');
      if (error.code === 'DISPATCH_LOG_WRITE') {
        await notifyOwner('Juhebot stopped dispatching after a state write failure. Check the dispatcher before restarting.')
          .catch(() => console.warn('Juhebot owner notice failed'));
        break;
      }
    }
    if (!stopping) await delay(1000);
  }
}

main().catch(() => {
  console.error('Failed to start Juhebot');
  process.exitCode = 1;
});
