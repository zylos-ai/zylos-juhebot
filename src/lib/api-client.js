import { reserveToken } from './rate-limit.js';

const sendPaths = ['/msg/send_text', '/msg/send_room_at', '/msg/send_image', '/msg/send_file'];
const getStatus = '/client/get_client_status';
const getMembers = '/room/get_chatroom_member_detail';
const setCallback = '/client/set_notify_url';
const testCallback = '/open/TestCallback';

const allowedPaths = {
  worker: new Set([...sendPaths, '/cloud/cdn_upload', getMembers, getStatus]),
  dispatcher: new Set(['/cloud/cdn_download']),
  health: new Set([getStatus, setCallback]),
  admin: new Set([getMembers, getStatus, setCallback, testCallback, '/contact/get_contact']),
};

function succeeded(endpoint, body) {
  if (sendPaths.includes(endpoint)) {
    const first = body?.list?.[0];
    return body?.baseResponse?.ret === 0 && (body.list === undefined || first?.ret === 0);
  }
  if (endpoint === setCallback) return body?.err_code === 0 && body?.success === true;
  if (endpoint === testCallback) return body?.success === true;
  return body?.baseResponse?.ret === 0;
}

export function createApiClient({ getConfig, stateDirectory, transport = fetch, clock = Date.now }) {
  return async function call({ caller, endpoint, data = {}, confirmedLogin = false }) {
    const config = getConfig();
    const explicitlyAllowed = config.allowedApis?.[caller]?.includes(endpoint) ?? false;
    if (!Object.hasOwn(allowedPaths, caller) || (!allowedPaths[caller].has(endpoint) && !explicitlyAllowed)) {
      throw new Error('Juhebot API is not allowed for this caller');
    }
    if (caller === 'health' && endpoint === setCallback && !confirmedLogin) {
      throw new Error('Callback reset requires a verified login event');
    }

    const { api_base, app_key, app_secret, account } = config;
    if (!api_base || !app_key || !app_secret || !account?.guid) {
      throw new Error('Juhebot API settings are incomplete');
    }

    const direct = endpoint === testCallback;
    const url = new URL(direct ? testCallback : '/open/GuidRequest', api_base);
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('Juhebot API base must use HTTPS');
    }
    if (!await reserveToken(stateDirectory, account.guid, clock())) {
      throw new Error('Juhebot API rate limit reached');
    }

    const requestData = { ...data, guid: account.guid };
    const payload = direct
      ? { app_key, app_secret, guid: account.guid }
      : { app_key, app_secret, path: endpoint, data: requestData };
    let response;
    try {
      response = await transport(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error('Juhebot API request failed');
    }
    if (response.status !== 200) throw new Error(`Juhebot API returned HTTP ${response.status}`);
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error('Juhebot API returned invalid JSON');
    }
    if (!succeeded(endpoint, result)) throw new Error('Juhebot API reported failure');
    return result;
  };
}
