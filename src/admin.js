#!/usr/bin/env node
import path from 'node:path';
import { DATA_DIR, readConfig, resolvePublicBaseUrl } from './lib/config.js';
import { readRecentSenders } from './lib/journal.js';
import { resetOwner, setOwner } from './lib/owner.js';
import { apiAllowlist, createApiClient } from './lib/api-client.js';
import { configCommands, publicConfig, updateAdminConfig } from './lib/admin-config.js';
import { callbackUrl } from './lib/health.js';
import { createOutbox } from './lib/outbox.js';
import { requestReplay } from './lib/replay.js';
import { probeAccount } from './lib/sender-worker.js';

const state = path.join(DATA_DIR, 'state');
const call = createApiClient({ getConfig: readConfig, stateDirectory: state });
const output = value => console.log(JSON.stringify(value, null, 2));
const configArity = {
  'set-dm-policy': [1, 1], 'add-dm-allow': [1, 1], 'remove-dm-allow': [1, 1],
  'add-internal': [1, 1], 'remove-internal': [1, 1], 'add-group': [2, 2],
  'remove-group': [1, 1], 'set-group-policy': [1, 1], 'set-group-allowfrom': [1, Infinity],
  'set-group-history-limit': [2, 2], 'set-group-send': [2, 2], 'add-account': [3, 3],
  'rotate-callback-token': [0, 0], 'set-send-interval': [2, 2], 'allow-api': [2, 2],
};
const configLists = {
  'show-owner': 'owner', 'list-dm-allow': 'dmAllowFrom', 'list-groups': 'groups', 'list-internal': 'internalMembers',
};

async function dispatch(command, args) {
  const [argument, extra] = args;
  if (Object.hasOwn(configCommands, command)) {
    const [minimum, maximum] = configArity[command];
    if (args.length < minimum || args.length > maximum) throw new Error('Incorrect command argument count');
    await updateAdminConfig(DATA_DIR, command, args);
    console.log('Juhebot configuration saved');
    if (command === 'rotate-callback-token') console.log('Run set-callback to register the new token.');
    if (command === 'allow-api') console.log('Additional API access can trigger provider restrictions.');
    return;
  }

  const config = readConfig();
  if (args.length === 0 && Object.hasOwn(configLists, command)) {
    const key = configLists[command];
    output(config[key] ?? (command === 'show-owner' ? { bound: false } : command === 'list-groups' ? {} : []));
  } else if (command === 'show' && args.length === 0) {
    output(publicConfig(config));
    if (config.requireSignature === false) console.log('Warning: callback signature verification is disabled.');
  } else if (command === 'list-api' && args.length === 0) {
    output(apiAllowlist(config));
  } else if (command === 'set-owner' && args.length === 1) {
    await setOwner(argument);
    console.log('Juhebot owner binding updated');
  } else if (command === 'reset-owner' && args.length === 0) {
    await resetOwner();
    console.log('Juhebot owner binding cleared. Bind the owner again before accepting private messages.');
  } else if (command === 'recent-senders' && args.length <= 1 && (argument === undefined || /^[1-9]\d{0,2}$/.test(argument))) {
    output(await readRecentSenders(path.join(DATA_DIR, 'journal'), config, Number(argument ?? 10)));
  } else if (command === 'status' && args.length === 0) {
    const guid = config.account?.guid;
    if (!guid) throw new Error('Register a Juhebot account first');
    output({ status: await probeAccount(call, guid, 'admin') });
  } else if (command === 'set-callback' && args.length === 0) {
    await call({ caller: 'admin', endpoint: '/client/set_notify_url', expectedGuid: config.account?.guid,
      data: { notify_url: callbackUrl(config, resolvePublicBaseUrl(config)) } });
    console.log('Juhebot callback registered');
    if (!config.owner?.bound) {
      console.warn('Private messages will not wake the agent until the owner is bound. Use recent-senders to find the WeChat ID, then run set-owner.');
    }
  } else if (command === 'test-callback' && args.length === 0) {
    await call({ caller: 'admin', endpoint: '/open/TestCallback', expectedGuid: config.account?.guid });
    console.log('Juhebot accepted the callback test. Check the listener for the 11001 event.');
  } else if (command === 'queue' && (args.length === 0 || args.length === 1 && argument === 'list')) {
    output(await createOutbox(DATA_DIR).list());
  } else if (command === 'queue' && args.length === 2 && argument === 'cancel') {
    await createOutbox(DATA_DIR).cancel(extra);
    console.log('Cancellation requested for unsent segments');
  } else if (command === 'replay' && args.length === 1) {
    await requestReplay(state, argument);
    console.log('Juhebot replay queued for the dispatcher');
  } else {
    throw new Error('Usage: node src/admin.js <' + [...Object.keys(configArity), ...Object.keys(configLists),
      'show', 'set-owner', 'reset-owner', 'recent-senders', 'status', 'set-callback', 'test-callback', 'queue', 'replay', 'list-api',
    ].join(' | ') + '> [arguments]');
  }
}

try {
  const [command, ...args] = process.argv.slice(2);
  await dispatch(command, args);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
