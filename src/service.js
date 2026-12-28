import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { groupHistoryLimit } from './lib/access.js';
import { sendToC4 } from './lib/bridge.js';
import { DATA_DIR, readConfig, resolvePublicBaseUrl } from './lib/config.js';
import { openDispatchLog } from './lib/dispatch-log.js';
import { createDispatcher } from './lib/dispatcher.js';
import { openJournal } from './lib/journal.js';
import { notifyOwner, readOwnerConfig } from './lib/owner.js';
import { createReceiver } from './lib/receiver.js';
import { createApiClient } from './lib/api-client.js';
import { createOutbox, writeJson } from './lib/outbox.js';
import { queueReply } from './lib/send-policy.js';
import { createSenderWorker, lockSender, runSenderLoop } from './lib/sender-worker.js';
import { createReplayEnqueuer } from './lib/replay.js';
import { createHealth } from './lib/health.js';
import { createRoster } from './lib/roster.js';
import { openMediaServer } from './lib/media-server.js';
import { createOpenMediaBackend } from './lib/media/cdn-open.js';
import { DownloadError, pruneIncomingMedia } from './lib/media/download-guard.js';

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

  const state = path.join(DATA_DIR, 'state');
  let journal;
  try {
    await mkdir(state, { recursive: true, mode: 0o700 });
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
  const call = createApiClient({ getConfig: readConfig, stateDirectory: state });
  const mediaBackend = createOpenMediaBackend({ call });
  const roster = createRoster({ call });
  const mediaDirectory = path.join(DATA_DIR, 'media');
  const getPublicUrl = () => resolvePublicBaseUrl(readConfig());
  const health = createHealth({ directory: state, getConfig: readConfig, call, notice: notifyOwner, getPublicUrl });
  const sender = runWithHealthPolling(health, () => runSender({ outbox, history, call, state, mediaBackend, roster, getPublicUrl,
    stopping: () => stopping, setMediaServer: server => { mediaServer = server; },
  })).catch(async () => {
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
      downloadMedia: async () => { throw new DownloadError('UPSTREAM'); },
      pruneMedia: now => {
        const days = readConfig().mediaRetentionDays;
        return pruneIncomingMedia(mediaDirectory, now, Number.isSafeInteger(days) && days > 0 ? days : 7);
      },
      requestRetryNotice: async endpoint => queueReply({
        outbox, directory: DATA_DIR, config: await readOwnerConfig(), endpoint,
        text: '消息暂时无法处理，请稍后再试。', attachments: [],
      }),
      observeMessage: health.observeMessage,
      enqueueReplays: createReplayEnqueuer(state),
      handleEvent: async record => {
        const { notifyType, guid, item } = record;
        // https://weixins.apifox.cn/doc-9566473.md documents the changed room in data.chatroomUserName.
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

export async function runWithHealthPolling(health, run, {
  schedule = setInterval, cancel = clearInterval,
} = {}) {
  let pending;
  let failed = false;
  const poll = () => {
    pending ??= (async () => { await health.tick(); })()
      .then(() => { failed = false; })
      .catch(error => {
        if (!failed) console.warn('Juhebot health check could not complete', error?.code ?? '');
        failed = true;
      })
      .finally(() => { pending = undefined; });
    return pending;
  };
  const timer = schedule(poll, 10_000);
  try {
    poll();
    await run();
  } finally {
    cancel(timer);
    await pending;
  }
}

async function runSender({ outbox, history, stopping, call, state, mediaBackend, roster, getPublicUrl, setMediaServer }) {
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
      const limit = groupHistoryLimit(readConfig().groups?.[target]);
      if (limit) {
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
      if (!stopping()) await worker.tick();
    },
  });
}
