import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireFileLock } from './file-lock.js';
import { readJson, writeJson } from './outbox.js';
import { canSend, jobLifetime, readAccountStatus, sendInterval } from './send-policy.js';
import { resolveMentions } from './at-mention.js';

const NOTICE_WINDOW = 600_000;
const NOTICE_BATCH_DELAY = 30_000;
const RETENTION_CHECK = 3_600_000;
const GET_STATUS = '/client/get_client_status';

export async function probeAccount(call, guid, caller = 'worker') {
  try {
    const result = await call({ caller, endpoint: GET_STATUS, expectedGuid: guid });
    if (result === '2') return 'online';
    if (result === '0' || result === '1') return 'offline';
  } catch {
    // An unrecognized or failed status check cannot authorize sending.
  }
  return 'unknown';
}

export function createSenderWorker({
  directory, outbox, getConfig, call, notice, roster, recordOutgoing = () => {},
  upload = async () => { throw new Error('Juhebot media upload is unavailable'); },
  sendAttachment = async () => { throw new Error('Juhebot media delivery is unavailable'); },
  clock = Date.now, random = Math.random,
}) {
  const state = path.join(directory, 'state');
  const timingFile = path.join(state, 'last-send.json');
  let nextCleanup = 0;
  const cancellations = new Map();

  async function alert(message) {
    try {
      await notice(message);
    } catch {
      console.warn('Juhebot sender owner notice failed');
    }
  }

  async function flushCancellations(queueEmpty) {
    const now = clock();
    for (const [reason, batch] of cancellations) {
      if (batch.items.length && now >= batch.nextNotice && (queueEmpty || now >= batch.due)) {
        const items = batch.items.splice(0);
        batch.nextNotice = now + NOTICE_WINDOW;
        await alert('Juhebot cancelled ' + items.length + ' queued replies (' + reason + '): ' + items.join('; '));
      }
      if (!batch.items.length && now >= batch.nextNotice) cancellations.delete(reason);
    }
  }

  async function finish(job, reason, index, status = 'cancelled', detail = '') {
    if (index !== undefined) job.segments[index].status = status;
    for (const segment of job.segments) {
      if (segment.status === 'queued') segment.status = 'cancelled';
    }
    job.phase = 'finished';
    job.finishedAt = clock();
    job.reason = reason;
    if (detail) job.detail = detail;
    await outbox.save(job);
    try {
      await outbox.archive(job);
    } catch {
      console.warn('Juhebot could not clean up a finished job');
    }
    if (reason === 'sent') return;
    const target = job.address.target;
    const confirmed = job.segments.filter(segment => segment.status === 'sent').length;
    const cancelled = job.segments.filter(segment => segment.status === 'cancelled').length;
    if (cancelled === job.segments.length && !detail) {
      if (!cancellations.has(reason)) cancellations.set(reason, { items: [], nextNotice: 0, due: 0 });
      const batch = cancellations.get(reason);
      if (!batch.items.length) batch.due = clock() + NOTICE_BATCH_DELAY;
      batch.items.push(target + ' at ' + new Date(job.createdAt).toISOString() + ' (' + cancelled + ' segments)');
      return;
    }
    const unknown = status === 'unknown' ? ' Segment ' + (index + 1) + ' may have been delivered.' : '';
    await alert('Juhebot reply to ' + target + ': confirmed ' + confirmed + '/' + job.segments.length +
      ' segments, ' + cancelled + ' cancelled (' + reason + ').' + detail + unknown);
  }

  async function eligible(job) {
    if (await outbox.isCancelled(job)) return 'cancelled by operator';
    const config = await getConfig();
    if (config.account?.guid !== job.guid || !canSend(config, job.address)) return 'permission revoked';
    if (!job.segments.some(segment => segment.status === 'sent') &&
        clock() - job.createdAt >= jobLifetime(config)) return 'expired';
    let status = await readAccountStatus(directory, job.guid, clock());
    if (status === 'unknown') status = await probeAccount(call, job.guid);
    return status === 'online' ? null : 'account offline or unconfirmed';
  }

  async function tick() {
    const now = clock();
    if (now >= nextCleanup) {
      nextCleanup = now + RETENTION_CHECK;
      try {
        const days = (await getConfig()).outboxResultRetentionDays;
        await outbox.prune(Number.isSafeInteger(days) && days > 0 ? days : 7);
      } catch (error) {
        console.warn('Juhebot outbox cleanup failed', error.code ?? '');
      }
    }
    const job = await outbox.next();
    await flushCancellations(!job);
    if (!job) return;
    const interrupted = job.segments.findIndex(segment => segment.status === 'sending');
    if (interrupted !== -1) return finish(job, 'interrupted send', interrupted, 'unknown');
    const index = job.segments.findIndex(segment => segment.status === 'queued');
    if (index === -1) return finish(job, 'sent');

    const config = await getConfig();
    if (index === 0 && now - job.createdAt >= jobLifetime(config)) return finish(job, 'expired');
    const [min, max] = sendInterval(config);
    const timing = await readJson(timingFile);
    if (timing && now < timing.nextAt && timing.nextAt <= now + max) return;
    const denied = await eligible(job);
    if (denied) return finish(job, denied);
    if (job.attachments.length && !job.uploads) {
      job.phase = 'uploading';
      await outbox.save(job);
      const uploads = [];
      for (const attachment of job.attachments) {
        try {
          uploads.push(await upload({ file: outbox.attachmentPath(job, attachment), attachment, job }));
        } catch {
          return finish(job, 'attachment upload failed', undefined, 'cancelled', ' File: ' + JSON.stringify(attachment.name));
        }
      }
      job.uploads = uploads;
      job.phase = 'ready';
      await outbox.save(job);
      const afterUpload = await eligible(job);
      if (afterUpload) return finish(job, afterUpload);
    }

    const segment = job.segments[index];
    let atList = [];
    if (roster && job.address.group && segment.text?.includes('@')) {
      try {
        const members = await roster.get(job.guid, job.address.target);
        atList = resolveMentions(segment, members, config.account?.wxid);
      } catch {
        console.warn('Juhebot roster unavailable; sending group text');
      }
      const afterLookup = await eligible(job);
      if (afterLookup) return finish(job, afterLookup);
    }
    const time = clock();
    await writeJson(timingFile, { time, nextAt: time + min + Math.floor(random() * (max - min + 1)) });
    segment.status = 'sending';
    await outbox.save(job);
    try {
      if (segment.text !== undefined) {
        await call({
          caller: 'worker', endpoint: atList.length ? '/msg/send_room_at' : '/msg/send_text', expectedGuid: job.guid,
          data: { to_username: job.address.target, content: segment.text, ...(atList.length && { at_list: atList }) },
        });
      } else {
        await sendAttachment({ job, attachment: job.attachments[segment.attachment],
          upload: job.uploads[segment.attachment] });
      }
    } catch (error) {
      if (error.outcome === 'rejected') return finish(job, 'platform rejected send', index, 'failed');
      if (error.outcome === 'not_sent') return finish(job, 'send refused locally', index);
      return finish(job, 'delivery result unknown', index, 'unknown');
    }

    segment.status = 'sent';
    await outbox.save(job);
    if (job.address.group && segment.text !== undefined) recordOutgoing(job.address.target, segment.text);
    if (index === job.segments.length - 1) await finish(job, 'sent');
  }

  return { tick };
}

export async function lockSender(directory) {
  return acquireFileLock(path.join(directory, 'state', 'worker.lock'));
}

export async function runSenderLoop({
  acquire, stopping, tick, notice, sleep = delay, clock = Date.now,
  warn = () => console.warn('Juhebot sender could not complete a processing cycle'),
}) {
  let lock;
  let failedSince;
  let nextNotice = 0;
  try {
    while (!stopping()) {
      try {
        lock ??= await acquire();
        if (!lock) {
          await sleep(1000);
          continue;
        }
        if (!stopping()) await tick();
        failedSince = undefined;
      } catch {
        const now = clock();
        if (failedSince === undefined) warn();
        failedSince ??= now;
        if (now - failedSince >= 300_000 && now >= nextNotice) {
          nextNotice = now + NOTICE_WINDOW;
          await notice('Juhebot sender has been unable to process its queue for at least five minutes.')
            .catch(() => warn());
        }
      }
      if (!stopping()) await sleep(1000);
    }
  } finally {
    await lock?.close();
  }
}
