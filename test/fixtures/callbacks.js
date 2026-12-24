// 1010 and 1011 envelope and msg_id: https://weixins.apifox.cn/doc-9566462.md
// and https://weixins.apifox.cn/doc-9566463.md.
// Callback signing headers and 11001: https://github.com/Hanson/wechat-agent/blob/main/manual/callback.md
// Compatibility mode accepts a 11001 probe without a GUID or signature.
// The probe logs reachability and bypasses the journal. Live headers are unverified.
export const guid = 'fake-client-guid';
export const single = { guid, notify_type: 1010, data: { msg_id: '101' } };
export const batch = { guid, notify_type: 1011, data: [{ msg_id: '101' }, { msg_id: '102' }] };
export const probe = { notify_type: 11001 };
