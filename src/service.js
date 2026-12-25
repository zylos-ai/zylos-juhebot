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
import { createSenderWorker, lockSender, runSenderLoop } from './lib/sender-worker.js';
import { enqueueReplays } from './lib/replay.js';
import { createHealth } from './lib/health.js';
import { createRoster } from './lib/roster.js';
import { openMediaServer } from './lib/media-server.js';
import { createOpenMediaBackend } from './lib/media/cdn-open.js';
import { pruneIncomingMedia, saveIncomingMedia } from './lib/media/download-guard.js';

export async function main({ port = 3497 } = {}) {
  if (!readConfig().enabled) return;

  let receive;
  let mediaServer;
  const server = createServer((request, response) => {
    response.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (request.url.startsWith('/juhebot/media/')) {
      if (mediaServer) {
        mediaServer.handle(request, response).catch(() => {
          if (!response.headersSent) response.writeHead(404);
          response.end();
        });
      } else {
        request.resume();
        response.writeHead(404).end();
      }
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
  const state = path.join(DATA_DIR, 'state');
  const call = createApiClient({ getConfig: readConfig, stateDirectory: state });
  const mediaBackend = createOpenMediaBackend({ call });
  const roster = createRoster({ call });
  const mediaDirectory = path.join(DATA_DIR, 'media');
  const getPublicUrl = () => readConfig().media?.publicBaseUrl || process.env.AGENT_PUBLIC_BASE_URL;
  const health = createHealth({ directory: state, getConfig: readConfig, call, notice: notifyOwner, getPublicUrl });
  const sender = runSender({ outbox, history, call, state, mediaBackend, roster, health, getPublicUrl,
    stopping: () => stopping, setMediaServer: server => { mediaServer = server; },
  }).catch(async () => {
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
      downloadMedia: ({ account, kind, item, messageId }) => saveIncomingMedia({
        directory: mediaDirectory, account, kind, msgFields: item, messageId, downloader: mediaBackend,
      }),
      pruneMedia: now => {
        const days = readConfig().mediaRetentionDays;
        return pruneIncomingMedia(mediaDirectory, now, Number.isSafeInteger(days) && days > 0 ? days : 7);
      },
      requestRetryNotice: async endpoint => queueReply({
        outbox, directory: DATA_DIR, config: await readOwnerConfig(), endpoint,
        text: '消息暂时无法处理，请稍后再试。', attachments: [],
      }),
      observeMessage: health.observeMessage,
      enqueueReplays: (journal, log) => enqueueReplays(state, journal, log),
      handleEvent: async record => {
        const { notifyType, guid, item } = record;
        if (notifyType === 1210) roster.invalidate(guid, item?.data?.chatroomUserName);
        await health.event(record);
        console.info('Juhebot callback event received', notifyType);
      },
    });
  } catch {
    await notifyOwner('Juhebot could not recover dispatcher state. Inbound messages remain in the journal.')
      .catch(() => console.warn('Juhebot owner notice failed'));
  }
  if (dispatcher) await runDispatcherLoop({ dispatcher, stopping: () => stopping, notice: notifyOwner });
  await sender;
}

export async function runDispatcherLoop({
  dispatcher, stopping, notice, clock = Date.now, sleep = delay,
  warn = () => console.error('Juhebot dispatcher could not process the journal'),
}) {
  let failedSince;
  let nextNotice = 0;
  const alert = message => notice(message).catch(() => console.warn('Juhebot owner notice failed'));
  while (!stopping()) {
    try {
      await dispatcher.run();
      failedSince = undefined;
    } catch (error) {
      if (failedSince === undefined) warn();
      if (error.code === 'DISPATCH_LOG_WRITE') {
        await alert('Juhebot stopped dispatching after a state write failure. Check the dispatcher before restarting.');
        break;
      }
      const now = clock();
      failedSince ??= now;
      if (now - failedSince >= 300_000 && now >= nextNotice) {
        nextNotice = now + 600_000;
        await alert('Juhebot has been unable to dispatch inbound messages for at least five minutes.');
      }
    }
    if (!stopping()) await sleep(1000);
  }
}

async function runSender({ outbox, history, stopping, call, state, mediaBackend, roster, health, getPublicUrl, setMediaServer }) {
  let media;
  let heartbeatTimer;
  let heartbeatWrite;
  let heartbeatError;
  const heartbeat = () => {
    heartbeatWrite ??= writeJson(path.join(state, 'heartbeat.json'), { time: Date.now() })
      .then(() => { heartbeatError = undefined; })
      .catch(error => { heartbeatError = error; })
      .finally(() => { heartbeatWrite = undefined; });
    return heartbeatWrite;
  };
  const worker = createSenderWorker({
    directory: DATA_DIR, outbox, getConfig: readConfig, call, notice: notifyOwner, roster,
    upload: ({ file, attachment, job }) => media.withDownload({ job, attachment }, publicUrl =>
      mediaBackend.upload({ account: { guid: job.guid }, kind: attachment.kind, localPath: file,
        size: attachment.size, sha256: attachment.sha256, fileName: attachment.name, publicUrl })),
    sendAttachment: ({ job, attachment, upload }) => call({
      caller: 'worker', expectedGuid: job.guid,
      endpoint: attachment.kind === 'image' ? '/msg/send_image' : '/msg/send_file',
      data: { ...upload.sendFields, to_username: job.address.target },
    }),
    recordOutgoing(target, text) {
      const limit = readConfig().groups?.[target]?.historyLimit ?? 10;
      if (Number.isSafeInteger(limit) && limit > 0) {
        history.set(target, [...(history.get(target) ?? []), { user_name: '[Connected Account]', text }].slice(-limit));
      }
    },
  });
  await runSenderLoop({
    stopping, notice: notifyOwner,
    async acquire() {
      const lock = await lockSender(DATA_DIR);
      if (!lock) return null;
      return {
        async close() {
          clearInterval(heartbeatTimer);
          await heartbeatWrite;
          setMediaServer(undefined);
          await lock.close();
        },
      };
    },
    async tick() {
      if (!media) {
        media = await openMediaServer({ directory: DATA_DIR, getPublicUrl });
        setMediaServer(media);
        await heartbeat();
        heartbeatTimer = setInterval(heartbeat, 10_000);
      }
      if (heartbeatError) throw heartbeatError;
      await health.tick();
      if (!stopping()) await worker.tick();
    },
  });
}
