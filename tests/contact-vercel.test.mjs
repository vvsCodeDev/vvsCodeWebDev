import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHmac } from 'node:crypto';
import { createHandlers, MAX_PER_DAY, WINDOW_MS, LEASE_MS } from '../functions/intake/core.mjs';
import { createFirestoreStore } from '../functions/intake/firestore.mjs';
import { notificationFailureCode, sendMail, ResendDeliveryError } from '../functions/intake/resend.mjs';

const valid = { name: ' Test User ', email: 'test@example.invalid', subject: ' Test inquiry ', message: ' Test message\nSecond line ' };
const origin = 'https://vvscode.net';
const salt = 'test-only-ip-salt-0123456789abcdef';
const cronSecret = 'test-only-cron-secret-0123456789abcdef';
const deleted = Symbol('delete');
const start = Date.UTC(2026, 11, 31, 12);
const fieldValue = { serverTimestamp: () => ({ serverTimestamp: true }), delete: () => deleted };

function setup() {
  const records = new Map();
  const sent = [];
  const errors = [];
  let counter = 0;
  let time = start;
  let failDb = false;
  let failMail = false;
  let mailStarted;
  let releaseMail;
  let transactionTail = Promise.resolve();
  const snap = (key) => ({ id: key.split('/').at(-1), ref: ref(key), data: () => records.get(key) });
  const ref = (key) => ({ key, id: key.split('/').at(-1) });
  function query(name, predicates = [], order, maximum = Infinity) {
    return {
      doc(id = 'test-' + ++counter) { return ref(name + '/' + id); },
      where(key, operator, value) {
        assert.equal(operator, '<=');
        return query(name, [...predicates, ([, data]) => Object.hasOwn(data, key) && data[key] <= value], order, maximum);
      },
      orderBy(key) { return query(name, predicates, key, maximum); },
      limit(max) { return query(name, predicates, order, max); },
      async get() {
        if (failDb) throw new Error('storage outage');
        const rows = [...records.entries()].filter(row => row[0].startsWith(name + '/') && predicates.every(fn => fn(row)));
        if (order) rows.sort((a, b) => a[1][order] - b[1][order]);
        return { docs: rows.slice(0, maximum).map(([key]) => snap(key)) };
      }
    };
  }
  const db = {
    collection: name => query(name),
    runTransaction(fn) {
      // Serialize mock transactions to model Firestore conflict retries.
      const operation = transactionTail.then(async () => {
        if (failDb) throw new Error('storage outage');
        const pending = [];
        const result = await fn({
          get: async r => snap(r.key),
          set: (r, data) => pending.push(() => records.set(r.key, data)),
          create: (r, data) => pending.push(() => {
            assert(!records.has(r.key)); records.set(r.key, data);
          }),
          update: (r, data) => pending.push(() => {
            assert(records.has(r.key));
            const row = { ...records.get(r.key) };
            for (const [key, value] of Object.entries(data)) {
              if (value === deleted) delete row[key]; else row[key] = value;
            }
            records.set(r.key, row);
          }),
          delete: r => pending.push(() => records.delete(r.key))
        });
        pending.forEach(commit => commit());
        return result;
      });
      transactionTail = operation.catch(() => {});
      return operation;
    }
  };
  const store = createFirestoreStore(db, fieldValue);
  const config = { ipSalt: salt, cronSecret, resendApiKey: 're_test_key',
    alertEmailTo: 'recipient@example.invalid', alertEmailFrom: 'sender@example.invalid' };
  const handlers = createHandlers({
    getStore: () => store,
    getConfig: () => config,
    now: () => time,
    logger: { error: (...args) => errors.push(args.join(' ')) },
    sendMail: async (message, _apiKey, reference) => {
      if (mailStarted) {
        mailStarted();
        await new Promise(resolve => { releaseMail = resolve; });
        mailStarted = undefined;
      }
      if (failMail) throw failMail instanceof Error ? failMail : new Error('mail provider unavailable');
      sent.push({ ...message, reference });
      return '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794';
    }
  });
  const request = (opts = {}) => {
    const { body = JSON.stringify(valid), method = 'POST', headers = {}, ...other } = opts;
    return handlers.contact(new Request('https://intake.example.invalid/api/contact', {
      method, headers: { origin, 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.10', ...headers },
      ...(method === 'GET' || method === 'OPTIONS' ? {} : { body }), ...other
    }));
  };
  const retry = (opts = {}) => handlers.retry(new Request('https://intake.example.invalid/api/retry-contact', {
    method: opts.method || 'GET', headers: { authorization: 'Bearer ' + cronSecret, ...opts.headers }
  }));
  const submit = async opts => {
    const r = await request(opts);
    assert.equal(r.status, 200); return (await r.json()).messageId;
  };
  return { records, sent, errors, request, retry, submit, store, config,
    advance: ms => { time += ms; }, setFailDb: value => { failDb = value; },
    setFailMail: value => { failMail = value; },
    pauseMail: () => new Promise(resolve => { mailStarted = resolve; }),
    resumeMail: () => releaseMail(),
    message: id => records.get('contactMessages/' + id),
    count: () => [...records.keys()].filter(key => key.startsWith('contactMessages/')).length
  };
}

test('allowed CORS preflight and denial of unrelated origins', async () => {
  const s = setup();
  const ok = await s.request({ method: 'OPTIONS' });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('access-control-allow-origin'), origin);
  const rejected = await s.request({ headers: { origin: 'https://other.example' } });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers.get('access-control-allow-origin'), null);
  assert.equal((await s.request({ headers: { origin: '' } })).status, 403);
  assert.equal(s.records.size, 0);
});

test('method, media type, malformed JSON and both body size checks', async () => {
  const s = setup();
  assert.equal((await s.request({ method: 'GET' })).status, 405);
  assert.equal((await s.request({ headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await s.request({ body: '{' })).status, 400);
  assert.equal((await s.request({ headers: { 'content-length': '32001' } })).status, 413);
  assert.equal((await s.request({ body: 'a'.repeat(32001) })).status, 413);
  assert.equal(s.records.size, 0);
});

test('strict inputs: malformed email, injection, null, lengths and invalid UTF-8', async () => {
  const s = setup();
  for (const body of [null, [], {}, { ...valid, email: 'bad' }, { ...valid, name: 3 },
    { ...valid, name: 'a\nb' }, { ...valid, subject: 'a\r\nb' }, { ...valid, message: 'a\0b' },
    { ...valid, message: 'a'.repeat(5001) }]) {
    assert.equal((await s.request({ body: JSON.stringify(body) })).status, 400);
  }
  assert.equal((await s.request({ body: Buffer.from([255]) })).status, 400);
  assert.equal(s.records.size, 0);
});

test('honeypot receives generic success without saving or notifying', async () => {
  const s = setup();
  const r = await s.request({ body: JSON.stringify({ ...valid, hp: 'bot' }) });
  assert.deepEqual(await r.json(), { ok: true });
  assert.equal(s.records.size, 0);
});

test('missing/untrusted IP and missing salt fail closed', async () => {
  const s = setup();
  assert.equal((await s.request({ headers: { 'x-forwarded-for': '192.0.2.10, 192.0.2.11' } })).status, 503);
  assert.equal((await s.request({ headers: { 'x-forwarded-for': '', 'x-real-ip': '192.0.2.10' } })).status, 503);
  s.config.ipSalt = '';
  assert.equal((await s.request()).status, 503);
  assert.equal(s.records.size, 0);
});

test('persist trimmed inquiry with HMAC, not raw IP; email remains pending', async () => {
  const s = setup();
  const id = await s.submit({ body: JSON.stringify({ ...valid, extra: 'discard' }) });
  const data = s.message(id);
  assert.equal(data.name, 'Test User');
  assert.equal(data.subject, 'Test inquiry');
  assert.equal(data.email, valid.email);
  assert.equal(data.message, 'Test message\nSecond line');
  assert.equal(data.status, 'received');
  assert.equal(data.ipHash, createHmac('sha256', salt).update('192.0.2.10').digest('hex'));
  assert.equal(data.extra, undefined);
  assert(!JSON.stringify(data).includes('192.0.2.10'));
  assert.equal(data.nextAttemptAt, start);
  assert.equal(s.sent.length, 0);
});

test('transactional concurrent per-IP limit, other IP unaffected, then window resets', async () => {
  const s = setup();
  const results = await Promise.all(Array.from({ length: 6 }, () => s.request()));
  assert.equal(results.filter(r => r.status === 200).length, 5);
  assert.equal(results.filter(r => r.status === 429).length, 1);
  assert.equal(s.count(), 5);
  await s.submit({ headers: { 'x-forwarded-for': '192.0.2.11' } });
  s.advance(WINDOW_MS);
  await s.submit();
  assert.equal(s.count(), 7);
});

test('global daily limit protects accepted storage and resets next UTC day', async () => {
  const s = setup();
  s.records.set('contactRateLimits/_vercel_daily', { day: '2026-12-31', count: MAX_PER_DAY });
  assert.equal((await s.request()).status, 429);
  assert.equal(s.count(), 0);
  s.advance(24 * 60 * 60 * 1000);
  await s.submit();
});

test('storage failure is generic and logs no visitor content', async () => {
  const s = setup();
  s.setFailDb(true);
  const r = await s.request();
  assert.equal(r.status, 500);
  assert.deepEqual(await r.json(), { error: 'Internal server error' });
  assert.equal(s.count(), 0);
  assert(!s.errors.join(' ').includes(valid.email));
});

test('worker rejects absent/invalid credentials and wrong method', async () => {
  const s = setup();
  const id = await s.submit();
  assert.equal((await s.retry({ headers: { authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await s.retry({ method: 'POST' })).status, 405);
  s.config.cronSecret = undefined;
  assert.equal((await s.retry()).status, 401);
  assert.equal(s.message(id).notificationAttempts, 0);
});

test('missing email configuration preserves pending inquiry', async () => {
  const s = setup();
  const id = await s.submit();
  s.config.resendApiKey = undefined;
  assert.equal((await s.retry()).status, 503);
  assert.equal(s.message(id).notificationAttempts, 0);
  assert.equal(s.sent.length, 0);
});

test('worker delivers plain text with reply-to and records acceptance without resending', async () => {
  const s = setup();
  const id = await s.submit({ body: JSON.stringify({ ...valid, message: '<b>Literal text</b>' }) });
  assert.equal((await s.retry()).status, 200);
  assert.equal(s.sent.length, 1);
  const mail = s.sent[0];
  assert.equal(mail.replyTo, valid.email);
  assert.equal(mail.reference, id);
  assert.equal(mail.to, 'recipient@example.invalid');
  assert.equal(mail.from, 'sender@example.invalid');
  assert.equal(mail.subject, 'Contact: Test inquiry');
  assert(mail.text.includes('<b>Literal text</b>'));
  assert(mail.text.includes(id));
  assert.equal(mail.html, undefined);
  assert.equal(s.message(id).status, 'notification_sent');
  assert.equal(s.message(id).notificationProvider, 'resend');
  assert.equal(s.message(id).notificationProviderId, '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794');
  assert.equal(s.message(id).nextAttemptAt, undefined);
  await s.retry();
  assert.equal(s.sent.length, 1);
});

test('provider failure preserves and backs off inquiry; later run succeeds', async () => {
  const s = setup();
  const id = await s.submit();
  s.setFailMail(new ResendDeliveryError('resend_http_403_domain_not_verified'));
  assert.equal((await s.retry()).status, 200);
  assert.equal(s.message(id).status, 'received');
  assert.equal(s.message(id).notificationAttempts, 1);
  assert.equal(s.message(id).lastNotificationErrorCode, 'resend_http_403_domain_not_verified');
  assert(s.errors.join(' ').includes('resend_http_403_domain_not_verified'));
  assert.equal(s.message(id).nextAttemptAt, start + 5 * 60 * 1000);
  assert(!s.errors.join(' ').includes(valid.email));
  s.setFailMail(false);
  await s.retry();
  assert.equal(s.sent.length, 0);
  s.advance(5 * 60 * 1000);
  await s.retry();
  assert.equal(s.sent.length, 1);
  assert.equal(s.message(id).status, 'notification_sent');
  assert.equal(s.message(id).lastNotificationErrorCode, undefined);
});

test('overlapping workers do not send twice while a lease is active', async () => {
  const s = setup();
  const id = await s.submit();
  const paused = s.pauseMail();
  const first = s.retry();
  await paused;
  assert.equal(s.message(id).notificationAttempts, 1);
  await s.retry();
  assert.equal(s.sent.length, 0);
  s.resumeMail();
  await first;
  assert.equal(s.sent.length, 1);
});

test('expired worker leases can recover; stale workers cannot commit', async () => {
  const s = setup();
  const id = await s.submit();
  assert(await s.store.claim(id, 'old-token', start));
  s.advance(LEASE_MS);
  const fresh = await s.store.claim(id, 'new-token', start + LEASE_MS);
  assert.equal(fresh.notificationAttempts, 2);
  assert.equal(await s.store.finish(id, 'old-token', { kind: 'sent' }, start + LEASE_MS), false);
  assert.equal(await s.store.finish(id, 'new-token', { kind: 'sent' }, start + LEASE_MS), true);
  assert.equal(s.message(id).status, 'notification_sent');
});

test('worker skips invalid and honeypot records; prunes only expired IP counters', async () => {
  const s = setup();
  s.records.set('contactMessages/invalid', { status: 'received', nextAttemptAt: start, email: 'invalid' });
  s.records.set('contactMessages/bot', { ...valid, status: 'received', nextAttemptAt: start, honeypotHit: true });
  s.records.set('contactRateLimits/expired', { expiresAt: new Date(start - 1) });
  s.records.set('contactRateLimits/fresh', { expiresAt: new Date(start + 1000) });
  await s.retry();
  assert.equal(s.sent.length, 0);
  assert.equal(s.message('invalid').status, 'invalid');
  assert.equal(s.message('bot').status, 'invalid');
  assert(!s.records.has('contactRateLimits/expired'));
  assert(s.records.has('contactRateLimits/fresh'));
});

const sampleMail = { to: 'recipient@example.invalid', from: 'sender@example.invalid',
  replyTo: 'visitor@example.invalid', subject: 'Test inquiry', text: 'Private visitor content' };
const providerId = '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794';

test('Resend submits plain text with reply-to and an idempotency key, then returns the provider reference', async () => {
  const keys = [];
  const transport = async (url, opts) => {
    assert.equal(url, 'https://api.resend.com/emails');
    assert.equal(opts.method, 'POST');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers.Authorization, 'Bearer re_test_key');
    assert.match(opts.headers['Idempotency-Key'], /^vvscode-intake\/[0-9a-f]{64}$/);
    keys.push(opts.headers['Idempotency-Key']);
    assert.deepEqual(JSON.parse(opts.body), {
      from: sampleMail.from, to: [sampleMail.to], reply_to: sampleMail.replyTo,
      subject: sampleMail.subject, text: sampleMail.text
    });
    return Response.json({ id: providerId });
  };
  assert.equal(await sendMail(sampleMail, 're_test_key', 'doc-a', transport), providerId);
  await sendMail(sampleMail, 're_test_key', 'doc-a', transport);
  await sendMail(sampleMail, 're_test_key', 'doc-b', transport);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);
});

test('Resend never marks a response with no valid provider ID as accepted', async () => {
  for (const result of [{}, { id: 'visitor@example.invalid' }, { id: 42 }]) {
    await assert.rejects(sendMail(sampleMail, 're_test_key', 'doc-a', async () => Response.json(result)),
      e => notificationFailureCode(e) === 'resend_invalid_acceptance');
  }
});

test('Resend rejection reasons are allow-listed without exposing provider response or visitor details', async () => {
  for (const [status, name, message, code] of [
    [403, 'validation_error', 'The notify.example.invalid domain is not verified', 'resend_http_403_domain_not_verified'],
    [401, 'validation_error', 'API key is invalid', 'resend_http_401_validation_error'],
    [403, 'suspended_api_key', 'Account is suspended', 'resend_http_403_suspended_api_key'],
    [429, 'daily_quota_exceeded', 'Exceeded daily sending quota', 'resend_http_429_daily_quota_exceeded'],
    [429, 'monthly_quota_exceeded', 'Exceeded monthly sending quota', 'resend_http_429_monthly_quota_exceeded'],
    [409, 'invalid_idempotent_request', 'Idempotency key conflict', 'resend_http_409_invalid_idempotent_request'],
    [500, 'visitor@example.invalid', 'Private visitor content', 'resend_http_500']
  ]) {
    await assert.rejects(sendMail(sampleMail, 're_test_key', 'doc-a', async () =>
      Response.json({ name, message: message + ' visitor@example.invalid' }, { status })), error => {
      assert.equal(notificationFailureCode(error), code);
      assert(!JSON.stringify(error).includes('visitor@example.invalid'));
      assert(!error.message.includes(message));
      return true;
    });
  }
});

test('Resend malformed and oversized response bodies fall back to HTTP status only', async () => {
  for (const body of ['not JSON visitor@example.invalid', 'a'.repeat(17000)]) {
    await assert.rejects(sendMail(sampleMail, 're_test_key', 'doc-a', async () => new Response(body, { status: 500 })),
      e => notificationFailureCode(e) === 'resend_http_500');
  }
});

test('Resend rejects invalid key formats without a request, and classifies network and timeout errors safely', async () => {
  await assert.rejects(sendMail(sampleMail, 'Bearer re_test_key', 'doc-a', async () => { assert.fail('must not send'); }),
    e => notificationFailureCode(e) === 'resend_key_format');
  await assert.rejects(sendMail(sampleMail, 're_test_key', '', async () => { assert.fail('must not send'); }),
    e => notificationFailureCode(e) === 'resend_invalid_reference');
  await assert.rejects(sendMail(sampleMail, 're_test_key', 'doc-a', async () => { throw new Error('Private visitor content'); }),
    e => notificationFailureCode(e) === 'resend_network_error' && !e.message.includes('Private visitor content'));
  await assert.rejects(sendMail(sampleMail, 're_test_key', 'doc-a', async () => { throw new DOMException('private detail', 'TimeoutError'); }),
    e => notificationFailureCode(e) === 'resend_timeout');
  assert.equal(notificationFailureCode(new Error('resend_http_401_validation_error')), 'notification_unknown');
});

test('unknown delivery errors persist only an allow-listed generic code and never log the error message', async () => {
  const s = setup();
  const id = await s.submit();
  s.setFailMail(new Error('visitor@example.invalid re_test_key'));
  await s.retry();
  assert.equal(s.message(id).lastNotificationErrorCode, 'notification_unknown');
  assert(!s.errors.join(' ').includes('visitor@example.invalid'));
  assert(!s.errors.join(' ').includes('re_test_key'));
});
