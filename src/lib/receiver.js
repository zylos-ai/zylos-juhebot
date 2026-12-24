import { createHmac, timingSafeEqual } from 'node:crypto';

const WEBHOOK_PREFIX = '/juhebot/webhook/';
const MAX_BODY_BYTES = 1024 * 1024;
const SIGNATURE_WINDOW_SECONDS = 300;
const TEST_CALLBACK = 11001;

function equalText(value, expected) {
  if (typeof value !== 'string' || typeof expected !== 'string' || !expected) return false;
  const left = Buffer.from(value);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function validSignature(headers, body, secret, now) {
  const timestamp = headers['x-jh-timestamp'];
  const signature = headers['x-jh-sign'];
  if (!secret || typeof timestamp !== 'string' || !/^\d+$/.test(timestamp)
      || typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)
      || Math.abs(now / 1000 - Number(timestamp)) > SIGNATURE_WINDOW_SECONDS) {
    return false;
  }
  const expected = createHmac('sha256', secret).update(timestamp + '.').update(body).digest('hex');
  return equalText(signature.toLowerCase(), expected);
}

async function readBody(request) {
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) {
    request.resume();
    return null;
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      request.resume();
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createReceiver({ getConfig, journal, clock = Date.now, log = console }) {
  return async function receive(request, response) {
    const reply = (status) => {
      response.statusCode = status;
      response.end();
    };
    const reject = (status) => {
      log.warn('Webhook request rejected', { status, ip: request.socket.remoteAddress });
      reply(status);
    };

    const config = getConfig();
    const pathname = request.url.split('?', 1)[0];
    if (!pathname.startsWith(WEBHOOK_PREFIX)
        || !equalText(pathname.slice(WEBHOOK_PREFIX.length), config.callback_token)) {
      request.resume();
      return reject(404);
    }
    if (request.method !== 'POST') {
      request.resume();
      return reply(405);
    }

    let body;
    try {
      body = await readBody(request);
    } catch {
      return reply(400);
    }
    if (body === null) return reply(413);

    const hasSignature = request.headers['x-jh-sign'] !== undefined;
    const signed = hasSignature && validSignature(request.headers, body, config.app_secret, clock());
    const strict = config.requireSignature !== false;
    if ((hasSignature || strict) && !signed) return reject(401);

    let payload;
    try {
      payload = JSON.parse(body.toString('utf8'));
    } catch {
      return reply(400);
    }
    if (!isRecord(payload) || !Number.isSafeInteger(payload.notify_type)) return reply(400);

    const hasGuid = payload.guid !== undefined && payload.guid !== null && payload.guid !== '';
    const knownGuid = equalText(payload.guid, config.account?.guid);
    const legacy = !strict && equalText(request.headers.appkey, config.app_key)
      && equalText(request.headers.appsecret, config.app_secret);

    if (payload.notify_type === TEST_CALLBACK) {
      if (hasGuid && !knownGuid) return reject(403);
      log.info(signed || legacy ? 'Callback reachable' : 'Callback reachable (source unverified)');
      return reply(200);
    }

    if (!knownGuid) return reject(signed || legacy ? 403 : 401);

    let items;
    switch (payload.notify_type) {
      case 1010:
        if (!isRecord(payload.data)) return reply(400);
        items = [payload.data];
        break;
      case 1011:
        if (!Array.isArray(payload.data) || !payload.data.every(isRecord)) return reply(400);
        items = payload.data;
        break;
      default:
        items = [payload];
    }

    try {
      await journal.append(items, { notifyType: payload.notify_type, guid: payload.guid });
    } catch {
      log.error('Failed to persist webhook records');
      return reply(500);
    }
    return reply(200);
  };
}
