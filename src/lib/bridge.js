import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { buildC4ReceiveArgs, getC4ReceivePath } from './c4.js';

// Follow the WeChat bridge's spawn-only retry rule. Core may have committed
// the message before exiting, so the receive process has no timeout here.
export async function sendToC4({ endpoint, content, sessionGroup }, {
  execute = execFile, retryDelayMs = 2000,
} = {}) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const args = buildC4ReceiveArgs({
      source: 'juhebot', endpoint, content: content.replaceAll('\0', ''), sessionGroup,
    });
    const result = await new Promise(resolve => {
      try {
        execute(process.execPath, [getC4ReceivePath(), ...args], { encoding: 'utf8' },
          (error, stdout) => resolve({ error, stdout }));
      } catch {
        resolve({ invalidArguments: true });
      }
    });
    if (result.invalidArguments) return 'not_stored';
    let reply;
    try {
      reply = JSON.parse(result.stdout);
    } catch {
      // An absent or unreadable response does not establish persistence.
    }
    if (reply?.ok === true && !result.error) return 'stored';
    if (reply?.ok === false) {
      const persisted = reply.error?.persisted;
      if (!Array.isArray(persisted)) return 'unknown';
      return persisted.length ? 'stored' : 'not_stored';
    }
    if (typeof result.error?.code !== 'string' || !result.error.syscall?.startsWith('spawn')) {
      return 'unknown';
    }
    if (attempt === 1) await delay(retryDelayMs);
  }
  return 'not_stored';
}
