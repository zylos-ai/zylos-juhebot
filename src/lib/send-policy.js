import path from 'node:path';
import { isUserSender, ownerMatches } from './access.js';
import { readJson } from './outbox.js';
import { parseAddress } from './session-group.js';

const MINUTE = 60_000;

export function canSend(config, address) {
  if (!config.enabled || !config.account?.guid || config.account.alias !== address.account) return false;
  if (address.group) {
    const group = config.groups?.[address.target];
    return config.groupPolicy !== 'disabled' && group?.send === true && group.enabled !== false && group.mode !== 'disabled';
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

export function splitText(markdown) {
  let text = '';
  const literalMentions = [];
  const blocks = markdown.split(/(\x60\x60\x60[^\n]*\n[\s\S]*?\x60\x60\x60)/g);
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (index % 2) {
      const code = block.replace(/^\x60\x60\x60[^\n]*\n|\x60\x60\x60$/g, '');
      for (const match of code.matchAll(/@/g)) literalMentions.push(text.length + match.index);
      text += code;
    } else {
      const plain = block.replace(/^\s{0,3}#{1,6}\s+/gm, '').replace(/\*\*|__|\x60/g, '')
        .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 $2');
      if (plain.includes('@')) {
        // These Markdown replacements preserve the order and count of @ signs.
        const inCode = block.split(/(\x60[^\x60\n]+\x60)/g).flatMap((part, index) =>
          Array.from(part.matchAll(/@/g), () => index % 2 === 1));
        let mention = 0;
        for (const match of plain.matchAll(/@/g)) {
          if (inCode[mention++]) literalMentions.push(text.length + match.index);
        }
      }
      text += plain;
    }
  }
  text = text.trimEnd();
  const segments = [];
  let start = text.length - text.trimStart().length;
  while (start < text.length) {
    let end = Math.min(start + 500, text.length);
    if (end < text.length) {
      const window = text.slice(start, end);
      const preferred = [window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf(' ')]
        .find(index => index > 150);
      if (preferred !== undefined) end = start + preferred;
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
      const at = text.lastIndexOf('@', end - 1);
      if (at > start && /@[^\s]+$/.test(text.slice(at, end)) && /^[\p{L}\p{N}_-]/u.test(text.slice(end))) end = at;
    }
    const chunk = text.slice(start, end).trimEnd();
    if (chunk) {
      const segment = { text: chunk };
      if (chunk.includes('@')) {
        segment.literalMentions = literalMentions.filter(index => index >= start && index < end).map(index => index - start);
        segment.following = text.slice(start + chunk.length, start + chunk.length + 500);
        segment.preceding = text[start - 1] ?? '';
      }
      segments.push(segment);
    }
    start = end + (text.slice(end).length - text.slice(end).trimStart().length);
  }
  return segments;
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
  return outbox.enqueue({ address, guid, texts, attachments, ttl: jobLifetime(config),
    maxInterval: Math.max(30_000, sendInterval(config)[1]) });
}

export function sendInterval(config) {
  const { minSeconds, maxSeconds } = config.sendInterval ?? {};
  if (Number.isSafeInteger(minSeconds) && Number.isSafeInteger(maxSeconds) &&
      minSeconds >= 5 && maxSeconds >= minSeconds && maxSeconds <= 3600) {
    return [minSeconds * 1000, maxSeconds * 1000];
  }
  return [15_000, 30_000];
}
