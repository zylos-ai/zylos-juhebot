import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const modulePath = fileURLToPath(import.meta.url);
const PER_MINUTE = 30;
const TOKEN_INTERVAL = 60_000 / PER_MINUTE;

export async function reserveToken(stateDirectory, account, now = Date.now()) {
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const stateFile = path.join(stateDirectory, 'ratelimit.json');
  const { stdout } = await execute('flock', [
    '-w', '3', `${stateFile}.lock`,
    process.execPath, modulePath, stateFile, account, String(now),
  ], { timeout: 5000 });
  return stdout.trim() === 'allowed';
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
