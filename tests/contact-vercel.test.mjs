import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHmac } from 'node:crypto';
import { createHandlers, MAX_PER_DAY, WINDOW_MS, LEASE_MS } from '../functions/intake/core.mjs';
import { createFirestoreStore } from '../functions/intake/firestore.mjs';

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
  const config = { ipSalt: salt, cronSecret, sendGridApiKey: 'test-api-key',
    alertEmailTo: 'recipient@example.invalid', alertEmailFrom: 'sender@example.invalid' };
  const handlers = createHandlers({
    getStore: () => store,
    getConfig: () => config,
    now: () => time,
    logger: { error: (...args) => errors.push(args.join(' ')) },
    sendMail: async message => {
      if (mailStarted) {
        mailStarted();
        await new Promise(resolve => { releaseMail = resolve; });
        mailStarted = undefined;
      }
      if (failMail) throw new Error('mail provider unavailable');
      sent.push(message);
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
  s.config.sendGridApiKey = undefined;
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
  assert.equal(mail.to, 'recipient@example.invalid');
  assert.equal(mail.from, 'sender@example.invalid');
  assert.equal(mail.subject, 'Contact: Test inquiry');
  assert(mail.text.includes('<b>Literal text</b>'));
  assert(mail.text.includes(id));
  assert.equal(mail.html, undefined);
  assert.equal(s.message(id).status, 'notification_sent');
  assert.equal(s.message(id).nextAttemptAt, undefined);
  await s.retry();
  assert.equal(s.sent.length, 1);
});

test('provider failure preserves and backs off inquiry; later run succeeds', async () => {
  const s = setup();
  const id = await s.submit();
  s.setFailMail(true);
  assert.equal((await s.retry()).status, 200);
  assert.equal(s.message(id).status, 'received');
  assert.equal(s.message(id).notificationAttempts, 1);
  assert.equal(s.message(id).nextAttemptAt, start + 5 * 60 * 1000);
  assert(!s.errors.join(' ').includes(valid.email));
  s.setFailMail(false);
  await s.retry();
  assert.equal(s.sent.length, 0);
  s.advance(5 * 60 * 1000);
  await s.retry();
  assert.equal(s.sent.length, 1);
  assert.equal(s.message(id).status, 'notification_sent');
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
