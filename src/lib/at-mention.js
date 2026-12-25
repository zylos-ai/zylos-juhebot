const BROADCAST = /^(?:all|everyone|所有人)(?![\p{L}\p{N}_-])/iu;

function continuesName(text) {
  return /^(?:[\p{L}\p{N}_-]|\.[\p{L}\p{N}_-])/u.test(text);
}

export function resolveMentions(segment, members, ownId) {
  const names = new Map();
  for (const member of members) {
    for (const name of [member.nickname, member.displayName]) {
      if (!name) continue;
      const key = name.toLowerCase();
      if (!names.has(key)) names.set(key, new Set());
      names.get(key).add(member.wxid);
    }
  }
  const orderedNames = [...names.keys()].sort((a, b) => b.length - a.length);
  const mentioned = new Set();
  const text = segment.text.toLowerCase();
  const full = text + (segment.following ?? '').toLowerCase();
  const literal = new Set(segment.literalMentions);
  for (const match of text.matchAll(/@/g)) {
    const index = match.index;
    const before = index === 0 ? segment.preceding ?? '' : text[index - 1];
    if (literal.has(index) || /[a-z0-9_.+/-]/i.test(before)) continue;
    const rest = full.slice(index + 1);
    if (BROADCAST.test(rest)) continue;
    const matchName = orderedNames.find(name => rest.startsWith(name) && !continuesName(rest.slice(name.length)));
    if (!matchName || index + 1 + matchName.length > text.length) continue;
    const candidates = names.get(matchName);
    const [wxid] = candidates;
    if (candidates.size === 1 && wxid !== ownId) mentioned.add(wxid);
  }
  return [...mentioned];
}
