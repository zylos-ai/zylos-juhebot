#!/usr/bin/env node
import { createServer } from 'node:http';
import path from 'node:path';
import { DATA_DIR, readConfig } from './lib/config.js';
import { openJournal } from './lib/journal.js';
import { createReceiver } from './lib/receiver.js';

async function main() {
  if (!readConfig().enabled) return;

  const journal = await openJournal(path.join(DATA_DIR, 'journal'));
  const receive = createReceiver({
    getConfig() {
      const config = readConfig();
      return config.enabled ? config : {};
    },
    journal,
  });

  const server = createServer((request, response) => {
    response.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (request.url.startsWith('/juhebot/media/')) {
      request.resume();
      response.writeHead(501).end('Juhebot media delivery is unavailable');
      return;
    }
    receive(request, response).catch(() => {
      console.error('Juhebot webhook request failed');
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  server.on('error', (error) => {
    console.error('Juhebot listener error', error.code);
    process.exitCode = 1;
  });
  server.listen(3497, '127.0.0.1', () => console.log('Juhebot callback listener is ready'));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close());
  }
}

main().catch(() => {
  console.error('Failed to start Juhebot');
  process.exitCode = 1;
});
