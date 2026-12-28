import path from 'node:path';
import { isUserSender, ownerMatches } from './access.js';
import { readJson } from './outbox.js';
import { parseAddress } from './session-group.js';

const MINUTE = 60_000;

export function canSend(config, address) {
  if (!config.enabled || !config.account?.guid || config.account.alias !== address.account) return false;
  if (address.group) {
    const group = config.groups?.[address.target];
    return group?.send === true && group.enabled !== false && group.mode !== 'disabled';
  }
  return isUserSender(address.target, config.account.wxid) && !address.target.endsWith('@chatroom')
    && (ownerMatches(config, address.target) || config.dmPolicy === 'open'
      || (config.dmPolicy === 'allowlist' && Array.isArray(config.dmAllowFrom)
        && config.dmAllowFrom.includes(address.target)));
}

export function jobLifetime(config) {
  return (Number.isFinite(config.jobTtlMinutes) && config.jobTtlMinutes > 0
    ? config.jobTtlMinutes : 30) * MINUTE;
}

export async function readAccountStatus(directory, guid, now) {
  const status = await readJson(path.join(directory, 'state', 'status.json'));
  if (status?.guid !== guid || !Number.isFinite(status.checkedAt) ||
      status.checkedAt > now || now - status.checkedAt > 5 * MINUTE + MINUTE) return 'unknown';
  return ['online', 'offline'].includes(status.status) ? status.status : 'unknown';
}

function plainText(text) {
  return text.split(/(\x60\x60\x60[^\n]*\n[\s\S]*?\x60\x60\x60)/g).map((block, index) => {
    if (index % 2) return block.replace(/^\x60\x60\x60[^\n]*\n|\x60\x60\x60$/g, '');
    return block.replace(/^\s{0,3}#{1,6}\s+/gm, '').replace(/\*\*|__|\x60/g, '')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 $2');
  }).join('').trim();
}

function splitText(text) {
  const chunks = [];
  let remaining = plainText(text);
  while (remaining.length > 500) {
    const window = remaining.slice(0, 500);
    const preferred = [window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf(' ')]
      .find(index => index > 150);
    let end = preferred ?? 500;
    if (/[\uD800-\uDBFF]/.test(remaining[end - 1])) end -= 1;
    chunks.push(remaining.slice(0, end).trim());
    remaining = remaining.slice(end).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export async function queueReply({ outbox, directory, config, endpoint, text, attachments, now = Date.now() }) {
  const address = parseAddress(endpoint);
  if (!canSend(config, address)) throw new Error('Juhebot send permission denied');
  const guid = config.account.guid;
  const heartbeat = await readJson(path.join(directory, 'state', 'heartbeat.json'));
  if (!Number.isFinite(heartbeat?.time) || heartbeat.time > now || now - heartbeat.time > MINUTE ||
      await readAccountStatus(directory, guid, now) !== 'online') {
    throw new Error('Juhebot account or sender is offline');
  }
  const texts = splitText(text);
  if (!texts.length && !attachments.length) throw new Error('Juhebot reply is empty');
  return outbox.enqueue({ address, guid, texts, attachments, ttl: jobLifetime(config) });
}
