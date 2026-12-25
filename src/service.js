import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sendToC4 } from './lib/bridge.js';
import { DATA_DIR, readConfig } from './lib/config.js';
import { openDispatchLog } from './lib/dispatch-log.js';
import { createDispatcher } from './lib/dispatcher.js';
import { openJournal } from './lib/journal.js';
import { notifyOwner, readOwnerConfig } from './lib/owner.js';
import { createReceiver } from './lib/receiver.js';
import { createApiClient } from './lib/api-client.js';
import { createOutbox, writeJson } from './lib/outbox.js';
import { queueReply } from './lib/send-policy.js';
import { createSenderWorker, lockSender, probeAccount } from './lib/sender-worker.js';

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

  const outbox = createOutbox(DATA_DIR);
  const history = new Map();
  const sender = runSender(outbox, history, () => stopping).catch(async () => {
    console.error('Juhebot stopped the sender after a worker error');
    await notifyOwner('Juhebot stopped the sender after a worker error. Check the outbox before restarting.')
      .catch(() => console.warn('Juhebot owner notice failed'));
  });
  let dispatcher;
  try {
    const log = await openDispatchLog(path.join(DATA_DIR, 'state'), Date.now, async message => {
      await notifyOwner(message).catch(() => console.warn('Juhebot owner notice failed'));
    });
    dispatcher = createDispatcher({
      journal, log, getConfig: readOwnerConfig, getRetentionDays: () => readConfig().journalRetentionDays,
      deliver: sendToC4, notice: notifyOwner,
      history,
      requestRetryNotice: async endpoint => queueReply({
        outbox, directory: DATA_DIR, config: await readOwnerConfig(), endpoint,
        text: '消息暂时无法处理，请稍后再试。', attachments: [],
      }),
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
  await sender;
}

async function runSender(outbox, history, stopping) {
  const lock = await lockSender(DATA_DIR);
  if (!lock) {
    console.warn('Juhebot sender is already running');
    return;
  }
  const state = path.join(DATA_DIR, 'state');
  const call = createApiClient({ getConfig: readConfig, stateDirectory: state });
  const worker = createSenderWorker({
    directory: DATA_DIR, outbox, getConfig: readConfig, call, notice: notifyOwner,
    recordOutgoing(target, text) {
      const limit = readConfig().groups?.[target]?.historyLimit ?? 10;
      if (Number.isSafeInteger(limit) && limit > 0) {
        history.set(target, [...(history.get(target) ?? []), { user_name: '[Connected Account]', text }].slice(-limit));
      }
    },
  });
  let nextHeartbeat = 0;
  let nextProbe = 0;
  let lastGuid;
  try {
    while (!stopping()) {
      const now = Date.now();
      if (now >= nextHeartbeat) {
        await writeJson(path.join(state, 'heartbeat.json'), { time: now });
        nextHeartbeat = now + 10_000;
      }
      const config = readConfig();
      const guid = config.enabled ? config.account?.guid : undefined;
      if (guid && (guid !== lastGuid || now >= nextProbe)) {
        const status = await probeAccount(call, guid);
        await writeJson(path.join(state, 'status.json'), { guid, status, checkedAt: Date.now() });
        lastGuid = guid;
        nextProbe = now + 300_000;
      }
      if (!stopping()) await worker.tick();
      if (!stopping()) await delay(1000);
    }
  } finally {
    await lock.close();
  }
}
