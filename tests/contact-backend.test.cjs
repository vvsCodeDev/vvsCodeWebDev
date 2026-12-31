// Exercises the compiled production handlers without initializing Firebase or SendGrid.
// Cloud SDKs are deliberately replaced; emulator and inbox verification remain release gates.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const crypto = require('node:crypto');

const compiled = readFileSync(path.join(__dirname, '../functions/lib/index.js'), 'utf8');
const valid = { name: ' Test User ', email: 'test@example.invalid', subject: ' Test inquiry ', message: ' Test message\nSecond line ' };
const origin = 'https://vvscode.net';
const windowMs = 10 * 60 * 1000;

function setup() {
  const records = new Map();
  const sent = [];
  const errors = [];
  let id = 0;
  let now = 1000000000000;
  let failStorage = false;
  let failMail = false;
  let mailAttempts = 0;
  const clock = class extends Date { static now() { return now; } };
  const timestamp = () => ({ serverTimestamp: true });
  function ref(key) {
    return {
      key,
      id: key.split('/').at(-1),
      async get() { return { data: () => records.get(key) }; },
      async update(fields) { records.set(key, { ...records.get(key), ...fields }); }
    };
  }
  const db = {
    collection(name) { return { doc(docId) { return ref(name + '/' + (docId ?? 'test-' + ++id)); } }; },
    async runTransaction(callback) {
      if (failStorage) throw new Error('Simulated storage outage');
      const operations = [];
      const result = await callback({
        get: doc => doc.get(),
        set: (doc, data) => operations.push(() => records.set(doc.key, data)),
        create: (doc, data) => operations.push(() => {
          if (records.has(doc.key)) throw new Error('Duplicate document');
          records.set(doc.key, data);
        })
      });
      operations.forEach(operation => operation());
      return result;
    }
  };
  const mail = {
    setApiKey() {},
    async send(message) {
      mailAttempts++;
      if (failMail) throw new Error('Simulated mail outage');
      sent.push(message);
    }
  };
  const stubs = {
    'firebase-functions/v2/firestore': { onDocumentCreated: (_options, handler) => handler },
    'firebase-functions/v2/https': { onRequest: (_options, handler) => handler },
    'firebase-functions/params': { defineSecret: name => ({ value: () => ({
      IP_SALT: 'test-salt', SENDGRID_API_KEY: 'test-key',
      ALERT_EMAIL_TO: 'recipient@example.invalid', ALERT_EMAIL_FROM: 'sender@example.invalid'
    })[name] }) },
    'firebase-admin/firestore': { getFirestore: () => db, FieldValue: { serverTimestamp: timestamp } },
    'firebase-admin/app': { getApps: () => [], initializeApp() {} },
    '@sendgrid/mail': mail,
    crypto
  };
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, Date: clock,
    console: { log() {}, warn() {}, error(...args) { errors.push(args.join(' ')); } },
    require(name) {
      if (!Object.hasOwn(stubs, name)) throw new Error('Unexpected module: ' + name);
      return stubs[name];
    }
  }, { filename: 'compiled-contact-handlers.js' });
  async function request(overrides = {}) {
    const req = {
      method: 'POST', headers: { origin }, ip: '192.0.2.10',
      socket: { remoteAddress: '192.0.2.10' }, body: { ...valid },
      rawBody: Buffer.from(JSON.stringify(valid)), is: type => type === 'application/json',
      ...overrides
    };
    const result = { headers: {}, status: 200 };
    const res = {
      set(name, value) { result.headers[name.toLowerCase()] = value; return res; },
      status(code) { result.status = code; return res; },
      json(body) { result.body = body; return res; },
      send(body) { result.body = body; return res; }
    };
    await exports.contactForm(req, res);
    return result;
  }
  return {
    request, records, sent, errors, advance: ms => { now += ms; },
    failStorage() { failStorage = true; },
    failMail(value) { failMail = value; },
    mailAttempts: () => mailAttempts,
    notify: id => exports.onContactMessageCreated({ params: { docId: id } }),
    count: collection => [...records.keys()].filter(key => key.startsWith(collection + '/')).length
  };
}

test('allowed preflight returns 204 and appropriate CORS headers', async () => {
  const s = setup();
  const r = await s.request({ method: 'OPTIONS' });
  assert.equal(r.status, 204);
  assert.equal(r.headers['access-control-allow-origin'], origin);
  assert.equal(r.headers['access-control-allow-methods'], 'POST, OPTIONS');
  assert.equal(s.records.size, 0);
});

test('unapproved origin is rejected without storage', async () => {
  const s = setup();
  const r = await s.request({ headers: { origin: 'https://example.invalid' } });
  assert.equal(r.status, 403);
  assert.equal(r.headers['access-control-allow-origin'], undefined);
  assert.equal(s.records.size, 0);
});

test('wrong method, content type and oversized payload are rejected', async () => {
  const s = setup();
  assert.equal((await s.request({ method: 'GET' })).status, 405);
  assert.equal((await s.request({ is: () => false })).status, 415);
  assert.equal((await s.request({ rawBody: Buffer.alloc(32001) })).status, 413);
  assert.equal(s.records.size, 0);
});

test('invalid inputs, malformed email, header injection and limits are rejected', async () => {
  const s = setup();
  const cases = [
    null, [], {}, { ...valid, name: 12 }, { ...valid, name: '  ' },
    { ...valid, email: 'invalid' }, { ...valid, subject: 'x\r\ny' },
    { ...valid, email: 'x@example.invalid\ny@example.invalid' },
    { ...valid, message: 'a\0b' }, { ...valid, message: 'x'.repeat(5001) },
    { ...valid, name: 'x'.repeat(101) }, { ...valid, subject: 'x'.repeat(161) }
  ];
  for (const body of cases) assert.equal((await s.request({ body })).status, 400);
  assert.equal(s.records.size, 0);
});

test('honeypot bots receive generic success but are not stored', async () => {
  const s = setup();
  const r = await s.request({ body: { ...valid, hp: 'spam' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.messageId, undefined);
  assert.equal(s.records.size, 0);
});

test('valid inquiry is trimmed and persisted with an HMAC instead of a raw IP', async () => {
  const s = setup();
  const r = await s.request({ body: { ...valid, extra: 'ignore me' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  const m = s.records.get('contactMessages/' + r.body.messageId);
  assert.equal(m.name, 'Test User');
  assert.equal(m.subject, 'Test inquiry');
  assert.equal(m.email, valid.email);
  assert.equal(m.message, 'Test message\nSecond line');
  assert.equal(m.status, 'received');
  assert.equal(m.extra, undefined);
  assert.equal(m.ipHash, crypto.createHmac('sha256', 'test-salt').update('192.0.2.10').digest('hex'));
  assert.equal(JSON.stringify(m).includes('192.0.2.10'), false);
  assert.equal(s.sent.length, 0);
});

test('sixth accepted inquiry is rate-limited; window resets, other IP independent', async () => {
  const s = setup();
  for (let i = 0; i < 5; i++) assert.equal((await s.request()).status, 200);
  const r = await s.request();
  assert.equal(r.status, 429);
  assert.equal(r.headers['retry-after'], '600');
  assert.equal(s.count('contactMessages'), 5);
  assert.equal((await s.request({ ip: '192.0.2.11' })).status, 200);
  s.advance(windowMs);
  assert.equal((await s.request()).status, 200);
  assert.equal(s.count('contactMessages'), 7);
});

test('storage failure returns generic 500 without logging inquiry contents', async () => {
  const s = setup();
  s.failStorage();
  const r = await s.request();
  assert.equal(r.status, 500);
  assert.equal(r.body.error, 'Internal server error');
  assert.equal(s.records.size, 0);
  assert.equal(s.errors.join(' ').includes(valid.email), false);
});

test('notification is plain text, reply-to is set, and provider acceptance is recorded', async () => {
  const s = setup();
  const r = await s.request({ body: { ...valid, message: '<b>Literal markup</b>' } });
  const id = r.body.messageId;
  await s.notify(id);
  assert.equal(s.sent.length, 1);
  const mail = s.sent[0];
  assert.equal(mail.to, 'recipient@example.invalid');
  assert.equal(mail.from, 'sender@example.invalid');
  assert.equal(mail.replyTo, valid.email);
  assert.equal(mail.subject, 'Contact: Test inquiry');
  assert.equal(mail.html, undefined);
  assert.ok(mail.text.includes('<b>Literal markup</b>'));
  assert.equal(s.records.get('contactMessages/' + id).status, 'notification_sent');
  await s.notify(id);
  assert.equal(s.sent.length, 1);
});

test('provider failure triggers retry, keeps inquiry received, and logs no visitor content', async () => {
  const s = setup();
  const { body } = await s.request();
  s.failMail(true);
  await assert.rejects(s.notify(body.messageId), /retry requested/);
  assert.equal(s.records.get('contactMessages/' + body.messageId).status, 'received');
  assert.equal(s.errors.join(' ').includes(valid.email), false);
  s.failMail(false);
  await s.notify(body.messageId);
  assert.equal(s.mailAttempts(), 2);
  assert.equal(s.sent.length, 1);
  assert.equal(s.records.get('contactMessages/' + body.messageId).status, 'notification_sent');
});

test('invalid, missing, and honeypot documents do not send email', async () => {
  const s = setup();
  await s.notify('missing');
  s.records.set('contactMessages/invalid', { email: 'invalid' });
  await s.notify('invalid');
  assert.equal(s.records.get('contactMessages/invalid').status, 'invalid');
  s.records.set('contactMessages/bot', { ...valid, honeypotHit: true });
  await s.notify('bot');
  assert.equal(s.mailAttempts(), 0);
});
