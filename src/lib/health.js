import path from 'node:path';
import { readJson, writeJson } from './outbox.js';
import { acquireFileLock } from './file-lock.js';
import { probeAccount } from './sender-worker.js';

const MINUTE = 60_000;
const RESET_INTERVAL = 10 * MINUTE;
const OFFLINE_EVENTS = new Set([1004, 1006, 1007, 1008]);

export function callbackUrl(config, publicBase) {
  if (!publicBase) throw new Error('Set publicBaseUrl to an HTTPS address before registering the Juhebot callback');
  const base = new URL(publicBase);
  if (base.protocol !== 'https:' || base.username || base.password) throw new Error('Juhebot requires an HTTPS public base URL');
  if (!/^[A-Za-z0-9_-]{32,}$/.test(config.callback_token ?? '')) throw new Error('Juhebot callback token is not configured');
  return new URL('/juhebot/webhook/' + config.callback_token, base).href;
}

async function reserveReset(directory, guid, time) {
  const file = path.join(directory, 'callback-reset.json');
  const lock = await acquireFileLock(file + '.lock', { wait: true });
  try {
    const previous = await readJson(file);
    if (previous?.guid === guid && time - previous.time < RESET_INTERVAL) return false;
    await writeJson(file, { guid, time });
    return true;
  } finally {
    await lock.close();
  }
}

export function createHealth({ directory, getConfig, call, notice, getPublicUrl, clock = Date.now }) {
  let nextCheck = 0;
  let activeGuid;
  let failures = 0;
  let lastMessage = clock();
  let silenceNotified = false;
  let lastOffline = -Infinity;
  let observedStatus = 'unknown';
  let chain = Promise.resolve();

  function sequential(action) {
    const pending = chain.then(action);
    chain = pending.catch(() => {});
    return pending;
  }

  async function alert(message) {
    await notice(message).catch(() => console.warn('Juhebot health owner notice failed'));
  }

  async function saveStatus(guid, status) {
    await writeJson(path.join(directory, 'status.json'), { guid, status, checkedAt: clock() });
    observedStatus = status;
  }

  return {
    observeMessage({ receivedAt }) {
      const time = Date.parse(receivedAt);
      if (Number.isFinite(time) && time > lastMessage) {
        lastMessage = time;
        silenceNotified = false;
      }
    },
    event(record) {
      return sequential(async () => {
        const config = getConfig();
        const { guid, notifyType, item } = record;
        if (!config.enabled || !guid || config.account?.guid !== guid) return;
        if (OFFLINE_EVENTS.has(notifyType)) {
          const first = observedStatus !== 'offline';
          lastOffline = clock();
          nextCheck = clock() + 5 * MINUTE;
          activeGuid = guid;
          await saveStatus(guid, 'offline');
          if (first) await alert('Juhebot reported the account offline. Sending is paused. Ask the account owner to sign in.');
        } else if (notifyType === 1003) {
          if (!config.account.wxid || item?.data?.username !== config.account.wxid) {
            await alert('Juhebot sign-in event did not match the registered account.');
            return;
          }
          console.info('Juhebot verified the sign-in event');
          activeGuid = guid;
          await saveStatus(guid, 'online');
          const publicBase = await getPublicUrl();
          if (!publicBase) {
            await alert('Set publicBaseUrl to an HTTPS address before registering the Juhebot callback.');
            return;
          }
          if (!await reserveReset(directory, guid, clock())) return;
          try {
            await call({ caller: 'health', endpoint: '/client/set_notify_url', expectedGuid: guid,
              confirmedLogin: true, data: { notify_url: callbackUrl(config, publicBase) } });
          } catch {
            await alert('Juhebot could not reset the callback after sign-in. Check the configuration and set it again.');
            return;
          }
          if (clock() - lastOffline <= 30 * MINUTE) {
            await alert('Juhebot verified sign-in and reset the callback. An offline event occurred in the preceding 30 minutes.');
          }
        } else if (notifyType === 2006) {
          await alert('Juhebot reported an account synchronization failure (2006).');
        } else if (notifyType === 1044 || notifyType === 1045) {
          // Apifox doc-9650828 and doc-9650829 specify data.room_username.
          const room = item?.data?.room_username;
          const validRoom = typeof room === 'string' && /^\d+@chatroom$/.test(room);
          const name = validRoom ? config.groups?.[room]?.name : undefined;
          const group = validRoom ? ' ' + room + (name ? ' (' + JSON.stringify(name) + ')' : '') : '';
          const event = notifyType === 1044 ? 'removed the account from a group' : 'reported a dissolved group';
          await alert('Juhebot ' + event + group + ' (' + notifyType + ').');
        }
      });
    },
    tick() {
      return sequential(async () => {
        const config = getConfig();
        const guid = config.enabled ? config.account?.guid : undefined;
        if (!guid) return;
        const time = clock();
        if (guid !== activeGuid) {
          activeGuid = guid;
          failures = 0;
          nextCheck = 0;
          observedStatus = 'unknown';
          silenceNotified = false;
          lastOffline = -Infinity;
        }
        if (time >= nextCheck) {
          const status = await probeAccount(call, guid, 'health');
          if (status === 'unknown') {
            failures += 1;
            nextCheck = clock() + (failures === 1 ? 20_000 : 5 * MINUTE);
            console.warn('Juhebot account status check was inconclusive');
            if (failures === 2) await alert('Two consecutive Juhebot status checks failed.');
          } else {
            const previous = observedStatus;
            nextCheck = time + 5 * MINUTE;
            failures = 0;
            await saveStatus(guid, status);
            if (status === 'offline' && previous !== 'offline') await alert('Juhebot status reports the account offline.');
          }
        }
        const configured = config.noEventNoticeMinutes;
        const threshold = Number.isFinite(configured) && configured > 0 ? configured : 60;
        if (configured !== 0 && observedStatus === 'online' && !silenceNotified && time - lastMessage >= threshold * MINUTE) {
          silenceNotified = true;
          await alert('Juhebot received no message callbacks for ' + Math.floor((time - lastMessage) / MINUTE) +
            ' minutes. Send a controlled test message to check delivery.');
        }
      });
    },
  };
}
