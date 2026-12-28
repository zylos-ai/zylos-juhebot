import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveMentions } from '../src/lib/at-mention.js';
import { createRoster } from '../src/lib/roster.js';
import { splitText } from '../src/lib/send-policy.js';
import { rosterMembers } from './fixtures/roster.js';

test('explicit mentions use the longest exact unambiguous name outside code, email and paths', () => {
  const [segment] = splitText('@ALICE SMITH @Alice. @SAM @Self @所有人 @everyone ' +
    'word@Alice path/@Alice `@Alice Smith`');
  assert.deepEqual(resolveMentions(segment, rosterMembers, 'fake-self'), ['fake-alice-smith', 'fake-alice']);
  const [rejected] = splitText('@SAM @Self @所有人 @everyone word@Alice path/@Alice `@Alice Smith`\n```js\n@Alice Smith\n```');
  assert.deepEqual(resolveMentions(rejected, rosterMembers, 'fake-self'), []);
});

test('a longer token cannot resolve to a shorter member name', () => {
  const [segment] = splitText('@Samuel @Sam2');
  assert.deepEqual(resolveMentions(segment, [{ wxid: 'fake-sam', nickname: 'Sam' }]), []);
});

test('mentions use separate lists by segment and a multi-word match cut across a boundary stays literal', () => {
  const segments = splitText('Review ' + 'x'.repeat(483) + ' @Alice Smith ' + 'y'.repeat(300) + ' @ALICE SMITH');
  assert.equal(segments.length, 2);
  assert.ok(segments[0].text.endsWith('@Alice'));
  assert.ok(segments[1].text.startsWith('Smith '));
  assert.deepEqual(resolveMentions(segments[0], rosterMembers), []);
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
  const secondRoom = '456@chatroom';
  await Promise.all([roster.get(guid, room), roster.get(guid, room)]);
  await roster.get(guid, secondRoom);
  await roster.get('other-guid', room);
  assert.equal(requests.length, 3);
  roster.invalidate(guid, undefined);
  await roster.get(guid, room);
  assert.equal(requests.length, 3);

  roster.invalidate(guid, room);
  await roster.get(guid, room);
  await roster.get(guid, secondRoom);
  await roster.get('other-guid', room);
  assert.equal(requests.length, 4);
  now += 3_600_000;
  await roster.get(guid, room);
  assert.equal(requests.length, 5);
  assert.deepEqual(requests.slice(3).map(request => [request.expectedGuid, request.data.room_username]), [
    [guid, room], [guid, room],
  ]);
});

test('a roster without a verified decoder fails before calling the provider', async () => {
  let calls = 0;
  const roster = createRoster({ call: async () => { calls += 1; } });
  await assert.rejects(roster.get('fake-guid', '123@chatroom'), /Unverified Juhebot roster response format/);
  assert.equal(calls, 0);
});
