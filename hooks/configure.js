#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { CONFIG_PATH, DATA_DIR, readConfig } from '../src/lib/config.js';

const fields = {
  JUHEBOT_API_BASE: 'api_base',
  JUHEBOT_APP_KEY: 'app_key',
  JUHEBOT_APP_SECRET: 'app_secret',
  JUHEBOT_CALLBACK_TOKEN: 'callback_token',
};

try {
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const values = JSON.parse(input);
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error('Invalid configuration input');
  }
  const config = readConfig();
  for (const [name, field] of Object.entries(fields)) {
    if (typeof values[name] === 'string' && values[name].trim()) config[field] = values[name];
  }
  if (Object.values(fields).some(field => typeof config[field] !== 'string' || !config[field].trim())) {
    throw new Error('Required configuration values missing');
  }
  const base = new URL(config.api_base);
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/'
      || base.search || base.hash || !/^[A-Za-z0-9_-]{32,}$/.test(config.callback_token)) {
    throw new Error('Invalid API base or callback token');
  }

  await mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  const temporary = CONFIG_PATH + '.' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, CONFIG_PATH);
  } finally {
    await unlink(temporary).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  console.log('Juhebot configuration saved');
} catch {
  console.error('Failed to configure Juhebot. Check the required configuration values.');
  process.exitCode = 1;
}
