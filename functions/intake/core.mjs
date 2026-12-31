import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { notificationFailureCode } from './resend.mjs';

export const WINDOW_MS = 10 * 60 * 1000;
export const MAX_PER_IP = 5;
export const MAX_PER_DAY = 250;
export const MAX_BODY = 32000;
export const LEASE_MS = 120000;
const ALLOWED_ORIGINS = new Set([
  'https://vvscode.net', 'https://www.vvscode.net',
  'https://vvscodeweb-c0453.web.app', 'https://vvscodeweb-c0453.firebaseapp.com'
]);
const limits = { name: 100, email: 254, subject: 160, message: 5000 };

export function cleanInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const output = {};
  for (const [key, limit] of Object.entries(limits)) {
    if (typeof value[key] !== 'string') return null;
    const clean = value[key].trim();
    if (!clean || clean.length > limit || clean.includes('\0')) return null;
    if (key !== 'message' && /[\r\n]/.test(clean)) return null;
    output[key] = clean;
  }
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(output.email)) return null;
  return output;
}

function json(body, status, headers = {}) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

// Only trust the Vercel-injected x-forwarded-for header, which Vercel overwrites
// for direct requests. Do not enable a custom trusted-proxy policy for this project.
function resolvedIp(request) {
  const ip = request.headers.get('x-forwarded-for')?.trim();
  if (!ip || !isIP(ip)) return null;
  if (isIP(ip) === 6) {
    try { return new URL('http://[' + ip + ']').hostname; } catch { return null; }
  }
  return ip;
}

async function parseBody(request) {
  const declared = request.headers.get('content-length');
  if (declared && Number(declared) > MAX_BODY) return { tooLarge: true };
  if (!request.body) return { invalid: true };
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel().catch(() => {});
        return { tooLarge: true };
      }
      chunks.push(Buffer.from(value));
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return { value: JSON.parse(text) };
  } catch {
    return { invalid: true };
  } finally {
    reader.releaseLock();
  }
}

function authorized(request, secret) {
  if (typeof secret !== 'string' || secret.length < 32) return false;
  const expected = Buffer.from('Bearer ' + secret);
  const received = Buffer.from(request.headers.get('authorization') || '');
  return expected.length === received.length && timingSafeEqual(expected, received);
}

function retryDelay(attempt) {
  return Math.min(6 * 60 * 60 * 1000, 5 * 60 * 1000 * 2 ** Math.min(Math.max(attempt - 1, 0), 10));
}

export function createHandlers({ getStore, getConfig, sendMail, now = Date.now, logger = console }) {
  async function contact(request) {
    const origin = request.headers.get('origin');
    const headers = { Vary: 'Origin', 'Cache-Control': 'no-store' };
    if (!origin || !ALLOWED_ORIGINS.has(origin)) return json({ error: 'Origin not allowed' }, 403, headers);
    Object.assign(headers, {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { ...headers, Allow: 'POST, OPTIONS' });
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return json({ error: 'Expected JSON' }, 415, headers);
    }
    const parsed = await parseBody(request);
    if (parsed.tooLarge) return json({ error: 'Message too large' }, 413, headers);
    if (parsed.invalid) return json({ error: 'Invalid JSON' }, 400, headers);
    if (typeof parsed.value?.hp === 'string' && parsed.value.hp.trim()) return json({ ok: true }, 200, headers);
    const input = cleanInput(parsed.value);
    if (!input) return json({ error: 'Invalid or missing contact fields' }, 400, headers);
    const ip = resolvedIp(request);
    const salt = getConfig().ipSalt;
    if (!ip || typeof salt !== 'string' || salt.length < 32) {
      logger.error('Contact intake configuration or resolved IP unavailable');
      return json({ error: 'Service unavailable' }, 503, headers);
    }
    const ipHash = createHmac('sha256', salt).update(ip).digest('hex');
    try {
      const accepted = await getStore().receive(input, ipHash, now());
      if (!accepted) return json({ error: 'Too many submissions' }, 429, { ...headers, 'Retry-After': '600' });
      // A successful response means the inquiry and its notification job are stored,
      // not that the email has been delivered.
      return json({ ok: true, messageId: accepted }, 200, headers);
    } catch {
      logger.error('Contact message could not be stored');
      return json({ error: 'Internal server error' }, 500, headers);
    }
  }

  async function retry(request) {
    const config = getConfig();
    if (!authorized(request, config.cronSecret)) return json({ error: 'Unauthorized' }, 401);
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405, { Allow: 'GET' });
    if (!config.resendApiKey || !cleanInput({ name: 'x', email: config.alertEmailTo, subject: 'x', message: 'x' }) ||
        !cleanInput({ name: 'x', email: config.alertEmailFrom, subject: 'x', message: 'x' })) {
      logger.error('Contact email configuration unavailable');
      return json({ error: 'Service unavailable' }, 503);
    }
    try {
      const store = getStore();
      const due = await store.due(now(), 10);
      const results = await Promise.allSettled(due.map(async id => {
        const token = randomUUID();
        const claimed = await store.claim(id, token, now());
        if (!claimed) return 'skipped';
        const input = cleanInput(claimed);
        if (!input || claimed.honeypotHit) {
          await store.finish(id, token, { kind: 'invalid' }, now());
          return 'skipped';
        }
        const text = [
          'New contact message from vvsCode.net', '', 'Name: ' + input.name,
          'Email: ' + input.email, 'Subject: ' + input.subject, '', input.message,
          '', 'Reference: ' + id
        ].join('\n');
        let providerId;
        try {
          providerId = await sendMail({ to: config.alertEmailTo, from: config.alertEmailFrom,
            replyTo: input.email, subject: 'Contact: ' + input.subject, text }, config.resendApiKey, id);
        } catch (error) {
          const code = notificationFailureCode(error);
          logger.error('Contact notification attempt failed', id, code);
          await store.finish(id, token, { kind: 'retry', delay: retryDelay(claimed.notificationAttempts), code }, now());
          return 'retry';
        }
        await store.finish(id, token, { kind: 'sent', providerId }, now());
        return 'sent';
      }));
      const failed = results.some(result => result.status === 'rejected');
      if (failed) logger.error('Contact notification worker storage operation failed');
      await store.pruneRateLimits(now(), 100);
      return json({ ok: !failed, scanned: due.length, sent: results.filter(r => r.status === 'fulfilled' && r.value === 'sent').length }, failed ? 500 : 200);
    } catch {
      logger.error('Contact notification worker failed');
      return json({ error: 'Internal server error' }, 500);
    }
  }

  return { contact, retry };
}
