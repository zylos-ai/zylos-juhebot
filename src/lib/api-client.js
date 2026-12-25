import { reserveToken } from './rate-limit.js';

const sendPaths = ['/msg/send_text', '/msg/send_room_at', '/msg/send_image', '/msg/send_file'];
const uploadMedia = '/cloud/cdn_upload';
const downloadMedia = '/cloud/cdn_download';
const getStatus = '/client/get_client_status';
const getMembers = '/room/get_chatroom_member_detail';
const setCallback = '/client/set_notify_url';
const testCallback = '/open/TestCallback';

const allowedPaths = {
  worker: new Set([...sendPaths, uploadMedia, getMembers, getStatus]),
  dispatcher: new Set([downloadMedia]),
  health: new Set([getStatus, setCallback]),
  admin: new Set([getMembers, getStatus, setCallback, testCallback, '/contact/get_contact']),
};

function responseOutcome(endpoint, body) {
  if (endpoint === setCallback) {
    if (body?.err_code === 0 && body.success === true) return 'sent';
    if ((Number.isInteger(body?.err_code) && body.err_code !== 0) || body?.success === false) {
      return 'rejected';
    }
    return 'unknown';
  }
  if (endpoint === testCallback) {
    if (body?.success === true) return 'sent';
    return body?.success === false ? 'rejected' : 'unknown';
  }

  // The status passthrough documents a string response with codes 0, 1, and 2.
  if (endpoint === getStatus && ['0', '1', '2'].includes(body)) return 'sent';
  const ret = body?.baseResponse?.ret;
  if (endpoint === uploadMedia && ret === undefined && typeof body?.file_id === 'string') return 'sent';
  if (endpoint === downloadMedia && Number.isInteger(body?.errcode)) return body.errcode === 0 ? 'sent' : 'rejected';
  if (Number.isInteger(ret) && ret !== 0) return 'rejected';
  if (ret !== 0) return 'unknown';
  if (sendPaths.includes(endpoint)) {
    if (body.list === undefined) return 'sent';
    const itemRet = body.list?.[0]?.ret;
    if (itemRet === 0) return 'sent';
    return Number.isInteger(itemRet) ? 'rejected' : 'unknown';
  }
  return 'sent';
}

function apiError(outcome, message, options) {
  return Object.assign(new Error(message, options), { outcome });
}

export function createApiClient({ getConfig, stateDirectory, transport = fetch, clock = Date.now }) {
  return async function call({ caller, endpoint, data = {}, confirmedLogin = false, expectedGuid }) {
    let url;
    let requestBody;
    try {
      const config = getConfig();
      const explicitlyAllowed = config?.allowedApis?.[caller]?.includes(endpoint) ?? false;
      if (!Object.hasOwn(allowedPaths, caller) || (!allowedPaths[caller].has(endpoint) && !explicitlyAllowed)) {
        throw new Error('Juhebot API is not allowed for this caller');
      }
      if (caller === 'health' && endpoint === setCallback && !confirmedLogin) {
        throw new Error('Callback reset requires a verified login event');
      }

      const { api_base, app_key, app_secret, account } = config ?? {};
      if (!api_base || !app_key || !app_secret || !account?.guid) {
        throw new Error('Juhebot API settings are incomplete');
      }

      if (expectedGuid !== undefined && account.guid !== expectedGuid) {
        throw new Error('Juhebot account changed');
      }
      const direct = endpoint === testCallback;
      url = new URL(direct ? testCallback : '/open/GuidRequest', api_base);
      if (url.protocol !== 'https:' || url.username || url.password) {
        throw new Error('Juhebot API base must use HTTPS');
      }
      const requestData = { ...data, guid: account.guid };
      requestBody = JSON.stringify(direct
        ? { app_key, app_secret, guid: account.guid }
        : { app_key, app_secret, path: endpoint, data: requestData });
      if (!await reserveToken(stateDirectory, account.guid, clock())) {
        throw new Error('Juhebot API rate limit reached');
      }
    } catch (error) {
      throw apiError('not_sent', error.message, { cause: error });
    }

    let response;
    try {
      response = await transport(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: requestBody,
        redirect: 'error',
        signal: AbortSignal.timeout(endpoint === uploadMedia ? 125_000 : 10_000),
      });
    } catch {
      throw apiError('unknown', 'Juhebot API request failed');
    }
    if (response?.status !== 200) {
      throw apiError('unknown', `Juhebot API returned HTTP ${response?.status ?? 'unknown'}`);
    }
    let result;
    try {
      result = await response.json();
    } catch {
      throw apiError('unknown', 'Juhebot API returned invalid JSON');
    }
    const outcome = responseOutcome(endpoint, result);
    if (outcome === 'rejected') throw apiError(outcome, 'Juhebot API reported failure');
    if (outcome === 'unknown') throw apiError(outcome, 'Juhebot API returned an unrecognized response');
    return result;
  };
}

export function apiAllowlist(config) {
  return Object.fromEntries(Object.entries(allowedPaths).map(([caller, paths]) =>
    [caller, [...new Set([...paths, ...(config.allowedApis?.[caller] ?? [])])]]));
}
