#!/usr/bin/env node
import { main } from './service.js';

main().catch(error => {
  console.error('Failed to start Juhebot', error.code ?? '');
  process.exitCode = 1;
});
