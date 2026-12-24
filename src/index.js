#!/usr/bin/env node
import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { sendToC4 } from './lib/bridge.js';
import { DATA_DIR, readConfig } from './lib/config.js';
import { openDispatchLog } from './lib/dispatch-log.js';
import { createDispatcher } from './lib/dispatcher.js';
import { openJournal } from './lib/journal.js';
import { notifyOwner, readOwnerConfig } from './lib/owner.js';
import { createReceiver } from './lib/receiver.js';

export async function main({ port = 3497 } = {}) {
  if (!readConfig().enabled) return;

  let receive;
  const server = createServer((request, response) => {
    response.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (request.url.startsWith('/juhebot/media/')) {
      request.resume();
      response.writeHead(501).end('Juhebot media delivery is unavailable');
      return;
    }
    if (!receive) {
      request.resume();
      response.writeHead(503).end();
      return;
    }
    receive(request, response).catch(() => {
      console.error('Juhebot webhook request failed');
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  let stopping = false;
  const stop = () => {
    stopping = true;
    server.close();
  };
  const listening = once(server, 'listening');
  server.listen(port, '127.0.0.1');
  await listening;
  server.on('error', error => {
    console.error('Juhebot listener error', error.code);
    process.exitCode = 1;
    stop();
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, stop);
  }

  let journal;
  try {
    journal = await openJournal(path.join(DATA_DIR, 'journal'));
    receive = createReceiver({
      getConfig() {
        const config = readConfig();
        return config.enabled ? config : {};
      },
      journal,
    });
  } catch (error) {
    stop();
    throw error;
  }
  if (stopping) return;
  console.log('Juhebot callback listener is ready');

  let dispatcher;
  try {
    const log = await openDispatchLog(path.join(DATA_DIR, 'state'), Date.now, async message => {
      await notifyOwner(message).catch(() => console.warn('Juhebot owner notice failed'));
    });
    dispatcher = createDispatcher({
      journal, log, getConfig: readOwnerConfig, getRetentionDays: () => readConfig().journalRetentionDays,
      deliver: sendToC4, notice: notifyOwner,
      requestRetryNotice: async () => console.warn('Juhebot private message was not stored in Core'),
      handleEvent: async ({ notifyType }) => console.info('Juhebot callback event received', notifyType),
    });
  } catch {
    await notifyOwner('Juhebot could not recover dispatcher state. Inbound messages remain in the journal.')
      .catch(() => console.warn('Juhebot owner notice failed'));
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error('Failed to start Juhebot', error.code ?? '');
    process.exitCode = 1;
  });
}
