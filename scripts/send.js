#!/usr/bin/env node

process.stdin.resume();
process.stdin.once('end', () => {
  console.error('Juhebot outbound delivery is unavailable');
  process.exitCode = 1;
});
