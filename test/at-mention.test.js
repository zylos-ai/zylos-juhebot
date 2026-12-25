import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveMentions } from '../src/lib/at-mention.js';
import { createRoster } from '../src/lib/roster.js';
import { splitText } from '../src/lib/send-policy.js';
import { rosterMembers } from './fixtures/roster.js';

test('explicit mentions use the longest exact unambiguous name outside code, email and paths', () => {
  const [segment] = splitText('@ALICE SMITH @Alice. @SAM @Self @所有人 @everyone ' +
    'word@Alice path/@Alice `@Alice Smith`\n```js\n@Alice Smith\n```');
  assert.deepEqual(resolveMentions(segment, rosterMembers, 'fake-self'), ['fake-alice-smith', 'fake-alice']);
  const [rejected] = splitText('@SAM @Self @所有人 @everyone word@Alice path/@Alice `@Alice Smith`');
  assert.deepEqual(resolveMentions(rejected, rosterMembers, 'fake-self'), []);
});

test('mentions use separate lists by segment and a multi-word match cut across a boundary stays literal', () => {
  const segments = splitText('@Alice ' + 'x'.repeat(483) + ' @Alice Smith ' + 'y'.repeat(300) + ' @ALICE SMITH');
  assert.equal(segments.length, 2);
  assert.deepEqual(resolveMentions(segments[0], rosterMembers), ['fake-alice']);
  assert.deepEqual(resolveMentions(segments[1], rosterMembers), ['fake-alice-smith']);
  assert.ok(segments.every(segment => segment.text.length <= 500));
});

test('member lookups are scoped by account and room, expire after an hour and invalidate on roster events', async () => {
  let now = 100;
  const requests = [];
  const roster = createRoster({
    call: async request => { requests.push(request); return {}; },
    decode: () => rosterMembers, clock: () => now,
  });
  const guid = 'fake-guid';
  const room = '123@chatroom';
  await Promise.all([roster.get(guid, room), roster.get(guid, room)]);
  assert.equal(requests.length, 1);
  await roster.get('other-guid', room);
  assert.equal(requests.length, 2);
  roster.invalidate(guid, '456@chatroom');
  await roster.get(guid, room);
  assert.equal(requests.length, 2);
  roster.invalidate(guid, room);
  await roster.get(guid, room);
  assert.equal(requests.length, 3);
  now += 3_600_000;
  await roster.get(guid, room);
  assert.equal(requests.length, 4);
  assert.equal(requests[0].data.room_username, room);
});

test('an unverified provider response cannot introduce mention recipients', async () => {
  const roster = createRoster({ call: async () => ({ baseResponse: { ret: 0 } }) });
  await assert.rejects(roster.get('fake-guid', '123@chatroom'), /Unrecognized Juhebot roster/);
});
