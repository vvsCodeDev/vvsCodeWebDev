# Vercel contact intake release

## Scope

This is an intake-only migration, not a website or database migration. The original SendGrid account’s free trial expired on October 26, 2025; its first three real notification attempts failed on December 31, 2026, while the test inquiry was confirmed safely stored by a direct Firestore REST read. Resend replaces only the email transport. Keep Firebase Hosting at vvscode.net, the existing Firebase project `vvscodeweb-c0453`, and both SAV Adventure Supabase environments unchanged. No Firebase Blaze upgrade or new Supabase project is required. The legacy Firebase functions and their tests remain in the repository for reference; do not deploy them concurrently with this new worker.

The Vercel Node.js endpoint persists contact data and queues the notification atomically in Firestore. A protected five-minute scheduled job delivers pending messages via Resend, releases failed attempts for exponential retry, and prunes expired hashed-IP rate counters without requiring Firestore's paid TTL feature. A short transactional lease prevents concurrent duplicate send attempts. Resend receives a stable per-inquiry idempotency key (24-hour retention), reducing duplicate notifications if the worker crashes after provider acceptance. The provider ID is recorded on acceptance; duplicate delivery is still possible after the idempotency window or provider/configuration change. Only allow-listed HTTP/error codes are stored in lastNotificationErrorCode and logged with the inquiry ID; raw provider bodies, API keys and visitor details are never logged. Provider acceptance never means inbox confirmation.

The endpoint restricts browser origins to the public site, checks JSON/raw byte length and field lengths, silently discards honeypot submissions, derives an HMAC from the platform-resolved IP (not a submitted IP), and caps accepted inquiries at five per IP per ten minutes and 250 globally per UTC day. The global cap is deliberately conservative for the free database. This cap limits accepted writes, not every billable Vercel invocation or Firestore read; enforce edge abuse controls and monitor Vercel usage/Firestore quotas. No visitor content or raw IP is emitted by application logs. The Firestore browser rules must deny direct access to both contact collections.

The verified stable production endpoint is `https://vvscode-intake.vercel.app/api/contact`, owned by the existing vvsCode Vercel project. The frontend in this repository now targets that endpoint, with a versioned script URL to avoid previously cached JavaScript. Firebase Hosting still requires a separate release. **Confirm actual inbox arrival and the live security responses before deploying hosting.** Never guess a domain; visitors' contact information must not be sent to a deployment owned by someone else.

## 1. Verify the repository

From the existing `vvscodewebdev` checkout, use Node 24.12.0 or newer:

```sh
git switch main
git pull --ff-only origin main
npm --prefix tests run test:contact:vercel
npm --prefix functions ci --omit=dev
npm --prefix functions audit --omit=dev
```

The new test suite uses an in-memory transactional Firestore double and a fake email transport; it performs no live submissions. The existing locked production dependencies and Node 24 manifest are unchanged. A real Vercel build, Firestore transaction, platform headers, and live Resend email are release gates. Dev-tool security findings from INTAKE_RELEASE.md are separate.

## 2. Prepare Firestore

In the Firebase console verify `vvscodeweb-c0453` contains the intended default Standard-edition Firestore database. If it does not exist, create the free default database in production/locked mode. Check live Firestore rules against `firestore.rules`; only deploy those rules if safe for the rest of the project (merge the two deny rules into any unrelated rules, rather than replacing unrelated access policies). The intake does not require a paid Firebase Functions deployment or Google Secret Manager.

In the Google Cloud console for the same project, provision a **dedicated intake service account** with only the Firestore read/write role (`roles/datastore.user`, Cloud Datastore User). No Owner, Editor, or broad Firebase Admin role. Verify organizational policy permits a key; create a JSON service-account key only if allowed. A service-account credential is privileged and bypasses public Firestore security rules; keep it out of the repository, screenshots, chat, shell history and public files. Use a local private download location and transfer it directly into Vercel Secrets. Remove the downloaded copy securely when no longer needed and rotate/revoke the key if exposed. Consider federated short-lived credentials as future hardening.

Retain an appropriate data retention and backup/export policy for actual inquiries. The worker only prunes rate-limit counters, never customer inquiries.

## 3. Configure the API-only project on Vercel

For the existing vvscode-intake project, do not reimport or change DNS. Its verified production API is https://vvscode-intake.vercel.app/api/contact. For a fresh installation only, open the existing paid Vercel team, not a new billable team. Import `vvsCodeDev/vvsCodeWebDev` from GitHub. Create a dedicated project for the intake (suggested name `vvscode-intake`, subject to availability). Keep the production branch `main` and set the **Root Directory** to `functions`. Use the Other preset, Node.js 24.x, and the committed `functions/vercel.json`: no build step, locked production-only install, and static output restricted to `vercel-public`. Do not use the whole functions directory as public output.

Before deployment, add or verify these variables in the project's Production environment as Secret/write-only values. Do not give previews access to production credentials.

- `FIREBASE_SERVICE_ACCOUNT_JSON`: the complete JSON file for the dedicated account, entered in the secret field (not the file path).
- `IP_SALT`: 32 random bytes as hex, generated locally.
- `CRON_SECRET`: a different 32 random bytes as hex, generated locally. Vercel sends it as a bearer token on scheduled requests.
- `RESEND_API_KEY`: a Resend Sending access key restricted to the verified sending domain.
- `ALERT_EMAIL_TO`: confirmed vvsCode recipient.
- `ALERT_EMAIL_FROM`: an address on the verified Resend sending domain (suggested `intake@notify.vvscode.net`).

The two random values can each be generated locally with `openssl rand -hex 32`; never share them in chat/commits. Use Resend’s free plan (3,000 emails/month and 100/day as of Dec 31, 2026) and verify the sending domain. Add `notify.vvscode.net` in Resend Domains, copy the exact required DNS records into the authoritative DNS provider, and verify them. Do not replace the existing root-domain MX, website, or email DNS records; do not enable inbound mail on the Resend subdomain for this intake. Create a sending-only API key restricted to the verified domain. Configure the new key and sender in Production before merging/deploying this migration, to avoid an unnecessary extra build. The obsolete SENDGRID_API_KEY can be removed after the new configuration is verified; it is no longer read by this version.

Deploy the project on the existing Vercel account. Verify the production alias/domain belongs to the new project and the production API permits external requests; keep preview deployment protection enabled. No change to vvscode.net DNS or Firebase Hosting is needed. Inspect deployment logs, Node runtime and scheduled-job registration in Vercel. Vercel Cron Jobs are currently supported and scheduled to migrate automatically to Schedules in 2027.

## 4. Controlled smoke test, then switch the existing form

The stable production alias was verified by Vercel CLI inspection on December 31, 2026. A controlled POST returned HTTP 200 and its returned document was verified in the intended Firestore project. After replacing SendGrid with Resend, the record reached `notification_sent` and the owner confirmed Resend's Delivered event. That event establishes acceptance by the recipient mail server, not inbox placement. Confirm inbox arrival separately. Preflight and wrong-origin tests do not store anything:

```sh
INTAKE_URL='https://vvscode-intake.vercel.app/api/contact'
curl -i -X OPTIONS "$INTAKE_URL" \
  -H 'Origin: https://vvscode.net' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: Content-Type'
curl -i -X POST "$INTAKE_URL" \
  -H 'Origin: https://not-vvscode.example' \
  -H 'Content-Type: application/json' -d '{}'
```

Expect 204 from preflight (including allowed origin) and 403 for the other origin. An unauthenticated GET to the new project's `/api/retry-contact` must return 401.

With owner approval, send one clearly marked real test submission from an allowed origin (include the owner's controlled reply-to so reply can be verified). Inspect its Firestore record by the returned message ID, confirm the notification worker processes it within a scheduled run, confirm `notification_sent` and actual inbox arrival; the provider ID is available as notificationProviderId and the provider as notificationProvider. If delivery is still pending, inspect lastNotificationErrorCode (only fixed codes, no email addresses or raw provider response), notificationAttempts and nextAttemptAt. The pre-existing test record remains queued and will retry using Resend after deployment; do not submit it again just to trigger a retry. Test retry by simulated provider failure in a non-production environment; the offline suite already covers that logic. Check the client IP header and hashed storage, and ensure browser clients cannot read/write the records directly.

The `endpoint` constant in `public/assets/contact.js`, the browser smoke test mock, and the contact page's script cache-busting query have been updated to the verified production API. Once the live security responses and actual inbox delivery are confirmed, pull the reviewed change and deploy hosting:

```sh
git switch main
git pull --ff-only origin main
npx -y firebase-tools@latest deploy --only hosting --project vvscodeweb-c0453
```

Then submit one controlled inquiry through the actual website, confirm receipt, Firestore persistence, inbox delivery and reply-to. Check invalid input, failure feedback, mobile usability, and the demo links. Do not claim the form live until all checks pass. Existing frontend displays the email fallback if the endpoint is unavailable. If needed, roll back only the frontend configuration without changing data or opening Firestore rules.

## Cost and monitoring

Existing Vercel paid-team usage credit should cover modest intake traffic, but an additional cost of zero is a target, not a guarantee. Vercel usage, Resend free-plan limits/fees, and remaining Firestore quotas must be verified. On Resend Free, requests over the daily/monthly quota may fail; the worker retains those inquiries and retries later. Monitor backlog and quotas before exceeding capacity. Spark-mode Firestore rejects requests when quotas are exhausted; the application returns an error rather than false success. Five-minute scheduling creates about 8,640 invocations in a 30-day month even with no leads, and uses queries on Firestore. Monitor the Vercel project usage and worker results; check for pending messages regularly. Protect the public API against distributed abuse at the edge, using supported Vercel Firewall controls if included in the existing subscription.

## Official references

- https://vercel.com/docs/functions/runtimes/node-js
- https://vercel.com/docs/headers/request-headers
- https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs
- https://vercel.com/docs/environment-variables/sensitive-environment-variables
- https://firebase.google.com/docs/firestore/pricing
- https://firebase.google.com/docs/admin/setup
- https://resend.com/pricing
- https://resend.com/docs/dashboard/domains/introduction
- https://resend.com/docs/dashboard/api-keys/permissions
- https://resend.com/docs/api-reference/emails/send-email
