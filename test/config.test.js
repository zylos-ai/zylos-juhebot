import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { c4Fixture } from './helpers/c4-fixture.js';

// The data directory must follow ZYLOS_DIR: in the component sandbox
// ZYLOS_DIR is /zylos and HOME is an empty directory.
test('config resolves the data directory from ZYLOS_DIR, falling back to HOME/zylos', async t => {
  const fixture = c4Fixture(t);
  const sandboxed = await import('../src/lib/config.js?zylos-dir');
  assert.equal(path.dirname(sandboxed.DATA_DIR), path.join(fixture.zylosDir, 'components'));
  assert.equal(sandboxed.CONFIG_PATH, path.join(sandboxed.DATA_DIR, 'config.json'));

  delete process.env.ZYLOS_DIR;
  const host = await import('../src/lib/config.js?home');
  assert.equal(path.dirname(host.DATA_DIR), path.join(fixture.home, 'zylos', 'components'));
});

test('the HTTPS public address follows component, Core URL and Core domain precedence', async t => {
  const { zylosDir } = c4Fixture(t);
  const { resolvePublicBaseUrl } = await import('../src/lib/config.js');
  const coreFile = path.join(zylosDir, 'core-config.json');
  assert.equal(resolvePublicBaseUrl({}, coreFile), undefined);
  writeFileSync(coreFile, JSON.stringify({ public_url: 'https://core.example.invalid/', domain: 'domain.example.invalid' }));
  assert.equal(resolvePublicBaseUrl({ publicBaseUrl: 'https://component.example.invalid' }, coreFile), 'https://component.example.invalid');
  assert.equal(resolvePublicBaseUrl({}, coreFile), 'https://core.example.invalid');
  assert.equal(resolvePublicBaseUrl({ publicBaseUrl: 'http://component.example.invalid' }, coreFile), undefined);
  assert.equal(resolvePublicBaseUrl({ publicBaseUrl: 'https://user@example.invalid' }, coreFile), undefined);
  writeFileSync(coreFile, JSON.stringify({ domain: 'domain.example.invalid' }));
  assert.equal(resolvePublicBaseUrl({}, coreFile), 'https://domain.example.invalid');
  writeFileSync(coreFile, JSON.stringify({ domain: 'domain.example.invalid', port: 8080 }));
  assert.equal(resolvePublicBaseUrl({}, coreFile), undefined);
  writeFileSync(coreFile, JSON.stringify({ domain: 'domain.example.invalid', protocol: 'http' }));
  assert.equal(resolvePublicBaseUrl({}, coreFile), undefined);
});

test('configure rejects short callback tokens and accepts the 32-character boundary', t => {
  const { zylosDir } = c4Fixture(t);
  const hook = fileURLToPath(new URL('../hooks/configure.js', import.meta.url));
  const configFile = path.join(zylosDir, 'components/juhebot/config.json');
  const configure = (token, apiBase = 'https://juhebot.invalid') => spawnSync(process.execPath, [hook], {
    input: JSON.stringify({
      JUHEBOT_API_BASE: apiBase,
      JUHEBOT_APP_KEY: 'fake-key',
      JUHEBOT_APP_SECRET: 'fake-secret',
      JUHEBOT_CALLBACK_TOKEN: token,
    }),
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(configure('a'.repeat(31)).status, 1);
  assert.equal(existsSync(configFile), false);
  assert.equal(configure('a'.repeat(31) + '/').status, 1);
  const validToken = 'a'.repeat(30) + '_-';
  assert.equal(configure(validToken, 'http://juhebot.invalid').status, 1);
  assert.equal(existsSync(configFile), false);
  assert.equal(configure(validToken).status, 0);
  assert.equal(JSON.parse(readFileSync(configFile, 'utf8')).callback_token, validToken);
  assert.equal(statSync(configFile).mode & 0o777, 0o600);
  assert.equal(configure('short').status, 1);
  assert.equal(JSON.parse(readFileSync(configFile, 'utf8')).callback_token, validToken);
});
