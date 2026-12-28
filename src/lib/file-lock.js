import { spawn } from 'node:child_process';
import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';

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

function runLocked(lockFd, command) {
  const options = { stdio: ['ignore', 'pipe', 'ignore', lockFd] };
  let child;
  if (process.platform === 'linux') {
    child = spawn('flock', ['--exclusive', '--no-fork', '--conflict-exit-code', '75',
      '--timeout', '3', '/proc/self/fd/3', ...command], options);
  } else if (process.platform === 'darwin') {
    child = spawn('/usr/bin/perl', ['-e', PERL_LOCK_SCRIPT, '3', ...command], options);
  } else {
    throw new Error('Juhebot file lock is unavailable on this platform');
  }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => child.kill(), 5000).unref();
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.once('error', cause => reject(new Error('Juhebot file lock is unavailable', { cause })));
    child.once('close', code => {
      clearTimeout(timeout);
      if (code === 0) {
        resolve(output);
      } else if (code === 75) {
        reject(new Error('Timed out waiting for the Juhebot file lock'));
      } else {
        reject(new Error('Juhebot file or locked command failed'));
      }
    });
  });
}

export async function withFileLock(lockFile, command) {
  await mkdir(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const lock = await open(lockFile, 'a', 0o600);
  try {
    return await runLocked(lock.fd, command);
  } finally {
    await lock.close();
  }
}

// Both implementations lock the inherited open file description. Keeping the
// original descriptor open keeps the lock alive after the helper exits.
export async function acquireFileLock(file, { wait = false } = {}) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const handle = await open(file, 'a', 0o600);
  let acquired = false;
  try {
    const options = { stdio: ['ignore', 'ignore', 'ignore', handle.fd] };
    const child = process.platform === 'linux'
      ? spawn('flock', ['-E', '75', ...(wait ? ['-w', '3'] : ['-n']), '3'], options)
      : process.platform === 'darwin'
        ? spawn('/usr/bin/perl', ['-e', PERL_LOCK_SCRIPT, wait ? '3' : '0', '/usr/bin/true'], options)
        : null;
    if (!child) throw new Error('Juhebot file lock is unavailable on this platform');
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (code === 75 && !wait) return null;
    if (code !== 0) throw new Error('Could not acquire Juhebot file lock');
    acquired = true;
    return handle;
  } finally {
    if (!acquired) await handle.close();
  }
}
