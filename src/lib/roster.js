import { WECHAT_ID } from './session-group.js';

const ROSTER_TTL = 60 * 60 * 1000;
const GROUP_ID = /^\d+@chatroom$/;

export function createRoster({ call, decode, clock = Date.now }) {
  const cache = new Map();
  const loading = new Map();
  const keyFor = (guid, room) => guid + ':' + room;

  return {
    invalidate(guid, room) {
      if (!GROUP_ID.test(room)) return;
      const key = keyFor(guid, room);
      cache.delete(key);
      loading.delete(key);
    },
    async get(guid, room) {
      if (!GROUP_ID.test(room)) throw new Error('Invalid Juhebot group');
      if (typeof decode !== 'function') throw new Error('Unverified Juhebot roster response format');
      const key = keyFor(guid, room);
      const entry = cache.get(key);
      if (entry && clock() < entry.expiresAt) return entry.members;
      if (loading.has(key)) return loading.get(key);
      const request = call({
        caller: 'worker', endpoint: '/room/get_chatroom_member_detail', expectedGuid: guid,
        data: { room_username: room },
      }).then(response => {
        const members = decode(response);
        if (!Array.isArray(members)) throw new Error('Unrecognized Juhebot roster response');
        const valid = members.filter(member => typeof member?.wxid === 'string' && WECHAT_ID.test(member.wxid))
          .map(member => ({
            wxid: member.wxid, nickname: typeof member.nickname === 'string' ? member.nickname : '',
            displayName: typeof member.displayName === 'string' ? member.displayName : '',
          }));
        if (loading.get(key) === request) cache.set(key, { members: valid, expiresAt: clock() + ROSTER_TTL });
        return valid;
      }).finally(() => {
        if (loading.get(key) === request) loading.delete(key);
      });
      loading.set(key, request);
      return request;
    },
  };
}
