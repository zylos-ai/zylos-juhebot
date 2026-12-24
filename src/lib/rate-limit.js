import { spawn } from 'node:child_process';
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const modulePath = fileURLToPath(import.meta.url);
const PER_MINUTE = 30;
const TOKEN_INTERVAL = 60_000 / PER_MINUTE;

// Port the lock handoff in zylos-core cli/lib/config-lock.js. The helper keeps
// descriptor 3 open until the bucket update completes, including on macOS.
const PERL_LOCK_SCRIPT = String.raw`
use strict;
use warnings;
use Fcntl qw(:flock F_SETFD);
use Time::HiRes qw(clock_gettime CLOCK_MONOTONIC sleep);
my $timeout = shift @ARGV;
open(my $lock, '<&=3') or exit 73;
my $deadline = clock_gettime(CLOCK_MONOTONIC) + $timeout;
while (!flock($lock, LOCK_EX | LOCK_NB)) {
  exit 75 if clock_gettime(CLOCK_MONOTONIC) >= $deadline;
  sleep(0.01);
}
fcntl($lock, F_SETFD, 0) or exit 73;
exec @ARGV;
exit 73;
`;

function runLockedUpdate(lockFd, command) {
  const options = { stdio: ['ignore', 'pipe', 'ignore', lockFd] };
  let child;
  if (process.platform === 'linux') {
    child = spawn('flock', ['--exclusive', '--no-fork', '--conflict-exit-code', '75',
      '--timeout', '3', '/proc/self/fd/3', ...command], options);
  } else if (process.platform === 'darwin') {
    child = spawn('/usr/bin/perl', ['-e', PERL_LOCK_SCRIPT, '3', ...command], options);
  } else {
    throw new Error('Juhebot API rate limit lock is unavailable on this platform');
  }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => child.kill(), 5000).unref();
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.once('error', cause => reject(new Error('Juhebot API rate limit lock is unavailable', { cause })));
    child.once('close', code => {
      clearTimeout(timeout);
      if (code === 0 && (output === 'allowed\n' || output === 'limited\n')) {
        resolve(output === 'allowed\n');
      } else if (code === 75) {
        reject(new Error('Timed out waiting for the Juhebot API rate limit lock'));
      } else {
        reject(new Error('Juhebot API rate limit lock or bucket update failed'));
      }
    });
  });
}

export async function reserveToken(stateDirectory, account, now = Date.now()) {
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const stateFile = path.join(stateDirectory, 'ratelimit.json');
  const lock = await open(`${stateFile}.lock`, 'a', 0o600);
  try {
    return await runLockedUpdate(lock.fd, [process.execPath, modulePath, stateFile, account, String(now)]);
  } finally {
    await lock.close();
  }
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
