import { createOutbox } from '../../src/lib/outbox.js';
import { createSenderWorker, lockSender } from '../../src/lib/sender-worker.js';

const directory = process.argv[2];
const lock = await lockSender(directory);
if (!lock) process.exit(1);
process.on('disconnect', () => process.exit(1));
try {
  const now = Number(process.argv[3]);
  await createSenderWorker({
    directory, outbox: createOutbox(directory, () => now), clock: () => now,
    getConfig: () => JSON.parse(process.argv[4]), random: () => 0,
    notice: async () => {},
    call: async () => {
      process.send('send reached');
      await new Promise(() => {});
    },
  }).tick();
} finally {
  await lock.close();
}
