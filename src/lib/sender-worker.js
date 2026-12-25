import path from 'node:path';
import { acquireFileLock } from './file-lock.js';
import { MAX_INTERVAL, readJson, writeJson } from './outbox.js';
import { canSend, jobLifetime, readAccountStatus } from './send-policy.js';

const MIN_INTERVAL = 15_000;
const NOTICE_WINDOW = 600_000;
const RETENTION_CHECK = 3_600_000;
const GET_STATUS = '/client/get_client_status';

export async function probeAccount(call, guid) {
  try {
    const result = await call({ caller: 'worker', endpoint: GET_STATUS, expectedGuid: guid });
    if (result === '2') return 'online';
    if (result === '0' || result === '1') return 'offline';
  } catch {
    // An unrecognized or failed status check cannot authorize sending.
  }
  return 'unknown';
}

export function createSenderWorker({
  directory, outbox, getConfig, call, notice, recordOutgoing = () => {},
  upload = async () => { throw new Error('Juhebot media upload is unavailable'); },
  sendAttachment = async () => { throw new Error('Juhebot media delivery is unavailable'); },
  clock = Date.now, random = Math.random,
}) {
  const state = path.join(directory, 'state');
  const timingFile = path.join(state, 'last-send.json');
  let nextCleanup = 0;
  let nextExpiryNotice = 0;
  let expirations = [];

  async function alert(message) {
    try {
      await notice(message);
    } catch {
      console.warn('Juhebot sender owner notice failed');
    }
  }

  async function flushExpirations() {
    if (!expirations.length || clock() < nextExpiryNotice) return;
    const batch = expirations;
    expirations = [];
    nextExpiryNotice = clock() + NOTICE_WINDOW;
    await alert('Juhebot expired ' + batch.length + ' queued replies: ' + batch.join('; '));
  }

  async function finish(job, reason, index, status = 'cancelled') {
    if (index !== undefined) job.segments[index].status = status;
    for (const segment of job.segments) {
      if (segment.status === 'queued') segment.status = 'cancelled';
    }
    job.phase = 'finished';
    job.finishedAt = clock();
    job.reason = reason;
    await outbox.save(job);
    try {
      await outbox.cleanup(job);
    } catch {
      console.warn('Juhebot could not clean up a finished job');
    }
    if (reason === 'sent') return;
    const target = job.address.target;
    const confirmed = job.segments.filter(segment => segment.status === 'sent').length;
    const cancelled = job.segments.filter(segment => segment.status === 'cancelled').length;
    if (reason === 'expired') {
      expirations.push(target + ' at ' + new Date(job.createdAt).toISOString() + ' (' + cancelled + ' segments)');
      await flushExpirations();
      return;
    }
    const unknown = status === 'unknown' ? ' Segment ' + (index + 1) + ' may have been delivered.' : '';
    await alert('Juhebot reply to ' + target + ': confirmed ' + confirmed + '/' + job.segments.length +
      ' segments, ' + cancelled + ' cancelled (' + reason + ').' + unknown);
  }

  async function eligible(job) {
    const config = await getConfig();
    if (config.account?.guid !== job.guid || !canSend(config, job.address)) return 'permission revoked';
    if (!job.segments.some(segment => segment.status === 'sent') &&
        clock() - job.createdAt >= jobLifetime(config)) return 'expired';
    let status = await readAccountStatus(directory, job.guid, clock());
    if (status === 'unknown') status = await probeAccount(call, job.guid);
    return status === 'online' ? null : 'account offline or unconfirmed';
  }

  async function tick() {
    await flushExpirations();
    const now = clock();
    if (now >= nextCleanup) {
      const days = (await getConfig()).outboxResultRetentionDays;
      await outbox.prune(Number.isSafeInteger(days) && days > 0 ? days : 7);
      nextCleanup = now + RETENTION_CHECK;
    }
    const job = await outbox.next();
    if (!job) return;
    const interrupted = job.segments.findIndex(segment => segment.status === 'sending');
    if (interrupted !== -1) return finish(job, 'interrupted send', interrupted, 'unknown');
    const index = job.segments.findIndex(segment => segment.status === 'queued');
    if (index === -1) return finish(job, 'sent');

    const config = await getConfig();
    if (index === 0 && now - job.createdAt >= jobLifetime(config)) return finish(job, 'expired');
    const timing = await readJson(timingFile);
    if (timing && now < timing.nextAt) return;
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
          return finish(job, 'attachment upload failed for ' + JSON.stringify(attachment.name));
        }
      }
      job.uploads = uploads;
      job.phase = 'ready';
      await outbox.save(job);
      const afterUpload = await eligible(job);
      if (afterUpload) return finish(job, afterUpload);
    }

    const segment = job.segments[index];
    const time = clock();
    await writeJson(timingFile, {
      time, nextAt: time + MIN_INTERVAL + Math.floor(random() * (MAX_INTERVAL - MIN_INTERVAL + 1)),
    });
    segment.status = 'sending';
    await outbox.save(job);
    try {
      if (segment.text !== undefined) {
        await call({
          caller: 'worker', endpoint: '/msg/send_text', expectedGuid: job.guid,
          data: { to_username: job.address.target, content: segment.text },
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
