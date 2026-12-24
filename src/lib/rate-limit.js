import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFileLock } from './file-lock.js';

const modulePath = fileURLToPath(import.meta.url);
const PER_MINUTE = 30;
const TOKEN_INTERVAL = 60_000 / PER_MINUTE;

export async function reserveToken(stateDirectory, account, now = Date.now()) {
  const stateFile = path.join(stateDirectory, 'ratelimit.json');
  let result;
  try {
    result = await withFileLock(stateFile + '.lock', [
      process.execPath, modulePath, stateFile, account, String(now),
    ]);
  } catch (cause) {
    const detail = cause.message.replace('Juhebot file lock', 'Juhebot API rate limit lock');
    throw new Error(detail, { cause });
  }
  if (result !== 'allowed\n' && result !== 'limited\n') {
    throw new Error('Juhebot API rate limit returned an invalid result');
  }
  return result === 'allowed\n';
}

async function updateBucket(file, account, now) {
  let entries;
  try {
    entries = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    entries = {};
  }
  const previous = Object.hasOwn(entries, account) ? entries[account] : { tokens: PER_MINUTE, time: now };
  const elapsed = Math.max(0, now - previous.time);
  const tokens = Math.min(PER_MINUTE, previous.tokens + elapsed / TOKEN_INTERVAL);
  if (tokens < 1) return false;
  const next = { ...entries, [account]: { tokens: tokens - 1, time: Math.max(now, previous.time) } };
  const temp = file + '.tmp';
  await writeFile(temp, JSON.stringify(next) + '\n', { mode: 0o600 });
  await rename(temp, file);
  return true;
}

if (process.argv[1] === modulePath) {
  const [file, account, now] = process.argv.slice(2);
  const allowed = await updateBucket(file, account, Number(now));
  process.stdout.write(allowed ? 'allowed\n' : 'limited\n');
}
