import { WECHAT_ID } from './session-group.js';

const systemAccounts = new Set(['filehelper', 'weixin', 'fmessage', 'newsapp']);

export function isUserSender(sender, ownId) {
  return typeof sender === 'string' && WECHAT_ID.test(sender) && sender !== ownId
    && !sender.startsWith('gh_') && !systemAccounts.has(sender);
}

export function ownerMatches(config, sender) {
  return config.owner?.bound === true && config.owner.wxid === sender;
}

export function allowsDm(config, sender, receivedAt) {
  if (config.owner?.bound !== true || !WECHAT_ID.test(config.owner.wxid ?? '')) return false;
  const boundAt = Date.parse(config.owner.bound_at);
  const received = Date.parse(receivedAt);
  if (!Number.isFinite(boundAt) || !Number.isFinite(received) || received < boundAt) return false;
  return ownerMatches(config, sender) || config.dmPolicy === 'open'
    || (config.dmPolicy === 'allowlist' && Array.isArray(config.dmAllowFrom)
      && config.dmAllowFrom.includes(sender));
}

export function allowedGroup(config, address, sender) {
  const policy = config.groupPolicy ?? 'allowlist';
  if (policy !== 'open' && policy !== 'allowlist') return null;
  const groups = config.groups ?? {};
  const group = Object.hasOwn(groups, address) ? groups[address] : null;
  if (group?.enabled === false || group?.mode === 'disabled') return null;
  if (!group) return policy === 'open' ? {} : null;
  const allowed = group.allowFrom ?? [];
  if (ownerMatches(config, sender)) return group;
  if (!Array.isArray(allowed)) return null;
  return allowed.length === 0 || allowed.includes('*') || allowed.includes(sender) ? group : null;
}

export function groupHistoryLimit(group) {
  const limit = group?.historyLimit;
  return Number.isSafeInteger(limit) && limit >= 0 ? limit : 10;
}
