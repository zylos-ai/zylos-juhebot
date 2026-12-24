import { execFile } from 'node:child_process';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_PATH, DATA_DIR, readConfig } from './config.js';
import { getC4ReceivePath } from './c4.js';
import { withFileLock } from './file-lock.js';
import { WECHAT_ID } from './session-group.js';

const helper = fileURLToPath(import.meta.url);
const unbound = { bound: false, wxid: '', nickname: '', bound_at: '' };

export function notifyOwner(text) {
  const script = path.join(path.dirname(getC4ReceivePath()), 'c4-owner-notice.js');
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [script], { timeout: 10_000 }, error => {
      if (error) reject(new Error('Juhebot owner notice failed'));
      else resolve();
    });
    child.stdin.on('error', () => {});
    child.stdin.end(text);
  });
}

export function readOwnerConfig(dataDirectory = DATA_DIR) {
  return ownerOperation(dataDirectory, 'read');
}

async function ownerOperation(directory, action, ...args) {
  const output = await withFileLock(path.join(directory, 'state', 'owner.lock'), [
    process.execPath, helper, directory, action, ...args,
  ]);
  return JSON.parse(output);
}

export async function setOwner(wxid, { directory = DATA_DIR, clock = Date.now, notice = notifyOwner } = {}) {
  if (typeof wxid !== 'string' || !WECHAT_ID.test(wxid) || /@chatroom$/.test(wxid)) {
    throw new Error('Invalid owner WeChat ID');
  }
  const owner = await ownerOperation(directory, 'set', wxid, new Date(clock()).toISOString());
  await ownerNotice(notice, 'Juhebot owner binding updated.');
  return owner;
}

export async function resetOwner({ directory = DATA_DIR, notice = notifyOwner } = {}) {
  const owner = await ownerOperation(directory, 'reset');
  await ownerNotice(notice, 'Juhebot owner binding reset.');
  return owner;
}

async function ownerNotice(notice, message) {
  try {
    await notice(message);
  } catch {
    console.warn('Juhebot owner binding saved, but the owner notice failed');
  }
}

async function updateOwner(directory, action, wxid, time) {
  const file = directory === DATA_DIR ? CONFIG_PATH : path.join(directory, 'config.json');
  const config = readConfig(file);
  if (action === 'read') return config;
  if (action !== 'set' && action !== 'reset') throw new Error('Unknown owner operation');
  const owner = action === 'set'
    ? { bound: true, wxid, nickname: '', bound_at: time }
    : unbound;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = file + '.owner.tmp';
  try {
    const handle = await open(temp, 'w', 0o600);
    try {
      await handle.chmod(0o600);
      await handle.writeFile(JSON.stringify({ ...config, owner }, null, 2) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } finally {
    await unlink(temp).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  return owner;
}

if (process.argv[1] === helper) {
  try {
    const result = await updateOwner(...process.argv.slice(2));
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch {
    process.exitCode = 1;
  }
}
