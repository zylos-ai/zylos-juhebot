import assert from 'node:assert/strict';

// The set-notify-url request schema and the callback success contract are
// verified in health.test.js. This stub keeps the admin subprocess offline.
globalThis.fetch = async (url, request) => {
  assert.equal(url.origin, 'https://example.invalid');
  assert.equal(url.pathname, '/open/GuidRequest');
  const packet = JSON.parse(request.body);
  assert.equal(packet.path, '/client/set_notify_url');
  assert.equal(packet.data.guid, 'fake-guid');
  assert.equal(packet.data.notify_url, 'https://example.invalid/juhebot/webhook/' + 'x'.repeat(32));
  return { status: 200, json: async () => ({ err_code: 0, success: true }) };
};
