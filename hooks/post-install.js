#!/usr/bin/env node
/**
 * Post-install hook for zylos-juhebot
 *
 * Called by zylos after configure hook and CLI installation.
 * CLI handles: download, npm install, manifest, registration.
 * zylos/agent handles: config collection, configure hook, this hook, service start.
 *
 * This hook handles component-specific setup:
 * - Create subdirectories
 * - Create default config.json when no configure hook values were provided
 * - Verify required config fields if needed
 */

import fs from 'node:fs';
import path from 'node:path';

// ZYLOS_DIR is set in the component sandbox (/zylos), where HOME is not the
// owner's home; on the host it may be unset.
const ZYLOS_DIR = process.env.ZYLOS_DIR || path.join(process.env.HOME, 'zylos');
const DATA_DIR = path.join(ZYLOS_DIR, 'components/juhebot');

// Minimal initial config - full defaults are in src/lib/config.js
const INITIAL_CONFIG = {
  enabled: true
};

if (process.env.ZYLOS_DIR === '/zylos' || process.env.ZYLOS_DATA_DIR === '/zylos/data' ||
    process.env.ZYLOS_SKILL_DIR === '/zylos/component') {
  console.error('Juhebot requires a host installation because its send protection uses host system-message markers.');
  process.exit(1);
}

console.log('[post-install] Running juhebot-specific setup...\n');

// 1. Create subdirectories
console.log('Creating subdirectories...');
fs.mkdirSync(path.join(DATA_DIR, 'logs'), { recursive: true });
console.log('  - logs/');

// 2. Create default config if not exists
const configPath = path.join(DATA_DIR, 'config.json');
if (!fs.existsSync(configPath)) {
  console.log('\nCreating default config.json...');
  fs.writeFileSync(configPath, JSON.stringify(INITIAL_CONFIG, null, 2));
  console.log('  - config.json created');
} else {
  console.log('\nConfig already exists, skipping.');
}

// 3. Verify required config fields (customize as needed)
// Example: Check for required API key in config.json
// const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
// if (!cfg.api_key) {
//   console.log('\n[!] api_key not found in config.json');
// }

// Note: PM2 service is started by Claude after this hook completes.

console.log('Use a dedicated WeChat account. Provider automation can lead to account restrictions.');
console.log('Keep owner alerts on Dashboard or another messaging channel.');
console.log('All private and group messages on this account, including customer messages, pass through Juhebot servers.');
console.log('This use violates the WeChat user agreement. The account holder bears the consequences.');
console.log('Anyone with app_key and app_secret can bypass the local API allowlist.');
console.log('If the account is banned, contacts and chat history may be unrecoverable.');
console.log('Run set-owner before expecting private messages to wake the Agent. See recent-senders in SKILL.md if you do not know the owner wxid.');
console.log('Set publicBaseUrl to an HTTPS address if Core has no HTTPS public address.');
console.log('Disable reverse-proxy access logging for /juhebot/webhook/* and /juhebot/media/* before enabling these routes.');
console.log('\n[post-install] Complete!');
