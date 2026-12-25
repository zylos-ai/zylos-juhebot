// Apifox api-316658230 documents the room_username request. Response structure
// is unverified. These names belong to the normalized local roster interface,
// and the fixture does not assume a provider response layout.
export const rosterMembers = [
  { wxid: 'fake-alice', nickname: 'Alice' },
  { wxid: 'fake-alice-smith', nickname: 'Alice Smith' },
  { wxid: 'fake-sam-1', nickname: 'Sam' },
  { wxid: 'fake-sam-2', displayName: 'Sam' },
  { wxid: 'fake-self', nickname: 'Self' },
  { wxid: 'fake-all', nickname: '所有人' },
];
