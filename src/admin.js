#!/usr/bin/env node
import path from 'node:path';
import { DATA_DIR, readConfig } from './lib/config.js';
import { readRecentSenders } from './lib/journal.js';
import { resetOwner, setOwner } from './lib/owner.js';

try {
  const [command, argument, extra] = process.argv.slice(2);
  if (command === 'set-owner' && argument && extra === undefined) {
    await setOwner(argument);
    console.log('Juhebot owner binding updated');
  } else if (command === 'reset-owner' && argument === undefined) {
    await resetOwner();
    console.log('Juhebot owner binding reset');
  } else if (command === 'recent-senders' && extra === undefined
      && (argument === undefined || /^[1-9]\d{0,2}$/.test(argument))) {
    const config = readConfig();
    console.log(JSON.stringify(await readRecentSenders(path.join(DATA_DIR, 'journal'), config, Number(argument ?? 10)), null, 2));
  } else {
    throw new Error('Usage: node src/admin.js set-owner <wxid> | reset-owner | recent-senders [n]');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
