import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { acquireFileLock } from './file-lock.js';
import { readConfig } from './config.js';
import { writeJson } from './outbox.js';
import { WECHAT_ID } from './session-group.js';

const policies = ['owner', 'allowlist', 'open'];

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function groupId(value) {
  requireValue(/^\d+@chatroom$/.test(value ?? ''), 'Expected a group ID ending in @chatroom');
  return value;
}

function userId(value) {
  requireValue(typeof value === 'string' && WECHAT_ID.test(value) && !value.endsWith('@chatroom'), 'Invalid WeChat user ID');
  return value;
}

function listChange(config, key, id, add) {
  const list = Array.isArray(config[key]) ? config[key] : [];
  const user = userId(id);
  config[key] = add ? [...new Set([...list, user])] : list.filter(value => value !== user);
}

function group(config, id) {
  const key = groupId(id);
  requireValue(Object.hasOwn(config.groups ?? {}, key), 'Group is not registered');
  return config.groups[key];
}

export const configCommands = {
  'set-dm-policy': (config, [policy]) => {
    requireValue(policies.includes(policy), 'Expected owner, allowlist or open');
    config.dmPolicy = policy;
  },
  'add-dm-allow': (config, [id]) => listChange(config, 'dmAllowFrom', id, true),
  'remove-dm-allow': (config, [id]) => listChange(config, 'dmAllowFrom', id, false),
  'add-internal': (config, [id]) => listChange(config, 'internalMembers', id, true),
  'remove-internal': (config, [id]) => listChange(config, 'internalMembers', id, false),
  'add-group': (config, [id, name]) => {
    config.groups ??= {};
    const key = groupId(id);
    requireValue(!Object.hasOwn(config.groups, key) && Boolean(name), 'Expected a new group and its display name');
    config.groups[key] = { name, mode: 'mention', send: false };
  },
  'remove-group': (config, [id]) => {
    group(config, id);
    delete config.groups[id];
  },
  'set-group-policy': (config, [policy]) => {
    requireValue(['allowlist', 'open', 'disabled'].includes(policy), 'Expected allowlist, open or disabled');
    config.groupPolicy = policy;
  },
  'set-group-allowfrom': (config, [id, ...members]) => {
    const users = members.flatMap(member => member.split(',')).filter(Boolean);
    group(config, id).allowFrom = [...new Set(users.map(user => user === '*' ? user : userId(user)))];
  },
  'set-group-history-limit': (config, [id, limit]) => {
    requireValue(/^\d{1,3}$/.test(limit ?? ''), 'Expected a history limit from 0 to 999');
    group(config, id).historyLimit = Number(limit);
  },
  'set-group-send': (config, [id, flag]) => {
    requireValue(['on', 'off'].includes(flag), 'Expected on or off');
    group(config, id).send = flag === 'on';
  },
  'add-account': (config, [alias, guid, wxid]) => {
    requireValue(!config.account?.guid, 'Only one Juhebot account can be registered');
    requireValue(/^[a-z0-9-]{1,40}$/.test(alias ?? '') && /^[A-Za-z0-9_-]{1,128}$/.test(guid ?? ''),
      'Expected a valid lowercase alias and instance GUID');
    config.account = { alias, guid, ...(wxid && { wxid: userId(wxid) }) };
  },
  'rotate-callback-token': config => {
    config.callback_token = randomBytes(32).toString('base64url');
  },
  'set-send-interval': (config, [min, max]) => {
    const minSeconds = Number(min);
    const maxSeconds = Number(max);
    requireValue([min, max].every(value => /^\d+$/.test(value ?? '')) &&
      minSeconds >= 5 && minSeconds <= maxSeconds && maxSeconds <= 3600,
    'Expected integer seconds with 5 <= minimum <= maximum <= 3600');
    config.sendInterval = { minSeconds, maxSeconds };
  },
  'allow-api': (config, [endpoint, caller]) => {
    requireValue(/^\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(endpoint ?? '') &&
      ['worker', 'dispatcher', 'health', 'admin'].includes(caller), 'Expected an API path and a known caller');
    config.allowedApis ??= {};
    config.allowedApis[caller] = [...new Set([...(config.allowedApis[caller] ?? []), endpoint])];
  },
};

export async function updateAdminConfig(directory, command, args) {
  const lock = await acquireFileLock(path.join(directory, 'state', 'owner.lock'), { wait: true });
  try {
    const file = path.join(directory, 'config.json');
    const config = readConfig(file);
    configCommands[command](config, args);
    await writeJson(file, config);
  } finally {
    await lock.close();
  }
}

export function publicConfig(config) {
  return JSON.parse(JSON.stringify(config, (key, value) =>
    /(?:key|secret|token|password|credential)$/i.test(key) && value ? '[redacted]' : value));
}
