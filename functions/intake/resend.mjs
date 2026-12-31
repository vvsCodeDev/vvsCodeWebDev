import { createHash } from 'node:crypto';

// Provider error bodies can contain visitor content. Only known, bounded
// diagnostic codes leave this module; never print the raw response or exception.
const ERROR_NAMES = new Set([
  'invalid_idempotency_key', 'validation_error', 'missing_api_key', 'restricted_api_key',
  'invalid_permission', 'suspended_api_key', 'concurrent_idempotent_requests',
  'invalid_idempotent_request', 'daily_quota_exceeded', 'monthly_quota_exceeded',
  'rate_limit_exceeded', 'application_error', 'service_unavailable', 'domain_not_verified'
]);
const SAFE_CODE = /^(?:resend_http_[1-5][0-9]{2}(?:_(?:invalid_idempotency_key|validation_error|missing_api_key|restricted_api_key|invalid_permission|suspended_api_key|concurrent_idempotent_requests|invalid_idempotent_request|daily_quota_exceeded|monthly_quota_exceeded|rate_limit_exceeded|application_error|service_unavailable|domain_not_verified))?|resend_(?:timeout|network_error|key_format|invalid_acceptance|invalid_reference))$/;
const PROVIDER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ResendDeliveryError extends Error {
  constructor(code) {
    super('Email provider did not accept notification');
    this.code = typeof code === 'string' && SAFE_CODE.test(code) ? code : 'resend_network_error';
  }
}

export function notificationFailureCode(error) {
  return error instanceof ResendDeliveryError && typeof error.code === 'string' && SAFE_CODE.test(error.code)
    ? error.code : 'notification_unknown';
}

export function validProviderId(value) {
  return typeof value === 'string' && PROVIDER_ID.test(value);
}

async function boundedJson(response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  try {
    let size = 0;
    const chunks = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16384) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

function errorHint(result) {
  // Match only documented fixed error names, plus a known validation message.
  // Do not return arbitrary provider fields, including message text.
  const name = result?.name;
  if (name === 'validation_error' && typeof result.message === 'string' &&
      /domain is not verified|verify your domain|verify a domain/i.test(result.message)) {
    return '_domain_not_verified';
  }
  return typeof name === 'string' && ERROR_NAMES.has(name) ? '_' + name : '';
}

export async function sendMail(mail, apiKey, messageId, fetchImpl = fetch) {
  if (typeof apiKey !== 'string' || !apiKey.startsWith('re_') || /\s/.test(apiKey)) {
    throw new ResendDeliveryError('resend_key_format');
  }
  if (typeof messageId !== 'string' || !messageId) {
    throw new ResendDeliveryError('resend_invalid_reference');
  }
  // Stable across retries of this inquiry. Resend retains the key for 24 hours.
  const idempotencyKey = 'vvscode-intake/' + createHash('sha256').update(messageId).digest('hex');
  let response;
  try {
    response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(8000), redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey
      },
      body: JSON.stringify({
        from: mail.from, to: [mail.to], reply_to: mail.replyTo,
        subject: mail.subject, text: mail.text
      })
    });
  } catch (error) {
    throw new ResendDeliveryError(error?.name === 'TimeoutError' || error?.name === 'AbortError'
      ? 'resend_timeout' : 'resend_network_error');
  }
  const result = await boundedJson(response);
  if (!response.ok) {
    throw new ResendDeliveryError('resend_http_' + response.status + errorHint(result));
  }
  if (!validProviderId(result?.id)) throw new ResendDeliveryError('resend_invalid_acceptance');
  return result.id;
}
