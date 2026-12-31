# Vercel contact intake release

## Scope

This is an intake-only migration, not a website or database migration. Keep Firebase Hosting at vvscode.net, the existing Firebase project `vvscodeweb-c0453`, and both SAV Adventure Supabase environments unchanged. No Firebase Blaze upgrade or new Supabase project is required. The legacy Firebase functions and their tests remain in the repository for reference; do not deploy them concurrently with this new worker.

The Vercel Node.js endpoint persists contact data and queues the notification atomically in Firestore. A protected five-minute scheduled job delivers pending messages via SendGrid, releases failed attempts for exponential retry, and prunes expired hashed-IP rate counters without requiring Firestore's paid TTL feature. A short transactional lease prevents concurrent duplicate send attempts, but provider acceptance followed by process/storage failure can still cause duplicate emails. Provider acceptance never means inbox confirmation.

The endpoint restricts browser origins to the public site, checks JSON/raw byte length and field lengths, silently discards honeypot submissions, derives an HMAC from the platform-resolved IP (not a submitted IP), and caps accepted inquiries at five per IP per ten minutes and 250 globally per UTC day. The global cap is deliberately conservative for the free database. This cap limits accepted writes, not every billable Vercel invocation or Firestore read; enforce edge abuse controls and monitor Vercel usage/Firestore quotas. No visitor content or raw IP is emitted by application logs. The Firestore browser rules must deny direct access to both contact collections.

The active public form still targets its previous Firebase URL. **Do not change that endpoint or deploy the frontend until the new, owned Vercel production URL and inbox delivery are verified.** Never guess a domain; visitors' contact information must not be sent to a deployment owned by someone else.

## 1. Verify the repository

From the existing `vvscodewebdev` checkout, use Node 24.12.0 or newer:

```sh
git switch main
git pull --ff-only origin main
npm --prefix tests run test:contact:vercel
npm --prefix functions ci --omit=dev
npm --prefix functions audit --omit=dev
```

The new test suite uses an in-memory transactional Firestore double and a fake email transport; it performs no live submissions. The existing locked production dependencies and Node 24 manifest are unchanged. A real Vercel build, Firestore transaction, platform headers, and live SendGrid email are release gates. Dev-tool security findings from INTAKE_RELEASE.md are separate.

## 2. Prepare Firestore

In the Firebase console verify `vvscodeweb-c0453` contains the intended default Standard-edition Firestore database. If it does not exist, create the free default database in production/locked mode. Check live Firestore rules against `firestore.rules`; only deploy those rules if safe for the rest of the project (merge the two deny rules into any unrelated rules, rather than replacing unrelated access policies). The intake does not require a paid Firebase Functions deployment or Google Secret Manager.

In the Google Cloud console for the same project, provision a **dedicated intake service account** with only the Firestore read/write role (`roles/datastore.user`, Cloud Datastore User). No Owner, Editor, or broad Firebase Admin role. Verify organizational policy permits a key; create a JSON service-account key only if allowed. A service-account credential is privileged and bypasses public Firestore security rules; keep it out of the repository, screenshots, chat, shell history and public files. Use a local private download location and transfer it directly into Vercel Secrets. Remove the downloaded copy securely when no longer needed and rotate/revoke the key if exposed. Consider federated short-lived credentials as future hardening.

Retain an appropriate data retention and backup/export policy for actual inquiries. The worker only prunes rate-limit counters, never customer inquiries.

## 3. Import the API-only project on Vercel

Open the existing paid Vercel team, not a new billable team. Import `vvsCodeDev/vvsCodeWebDev` from GitHub. Create a dedicated project for the intake (suggested name `vvscode-intake`, subject to availability). Keep the production branch `main` and set the **Root Directory** to `functions`. Use the Other preset, Node.js 24.x, and the committed `functions/vercel.json`: no build step, locked production-only install, and static output restricted to `vercel-public`. Do not use the whole functions directory as public output.

Before deployment, add these variables to the new project's Production environment as Secret/write-only values. Do not give previews access to production credentials.

- `FIREBASE_SERVICE_ACCOUNT_JSON`: the complete JSON file for the dedicated account, entered in the secret field (not the file path).
- `IP_SALT`: 32 random bytes as hex, generated locally.
- `CRON_SECRET`: a different 32 random bytes as hex, generated locally. Vercel sends it as a bearer token on scheduled requests.
- `SENDGRID_API_KEY`: a restricted SendGrid Mail Send key.
- `ALERT_EMAIL_TO`: confirmed vvsCode recipient.
- `ALERT_EMAIL_FROM`: verified SendGrid sender.

The two random values can each be generated locally with `openssl rand -hex 32`; never share them in chat/commits. Verify the email provider's active plan and sender identity.

Deploy the project on the existing Vercel account. Verify the production alias/domain belongs to the new project and the production API permits external requests; keep preview deployment protection enabled. No change to vvscode.net DNS or Firebase Hosting is needed. Inspect deployment logs, Node runtime and scheduled-job registration in Vercel. Vercel Cron Jobs are currently supported and scheduled to migrate automatically to Schedules in 2027.

## 4. Controlled smoke test, then switch the existing form

Use the actual verified Vercel production alias from the dashboard in place of the placeholder below. Never use a guessed alias. Preflight and wrong-origin tests do not store anything:

```sh
INTAKE_URL='https://YOUR-VERIFIED-PRODUCTION-ALIAS/api/contact'
curl -i -X OPTIONS "$INTAKE_URL" \
  -H 'Origin: https://vvscode.net' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: Content-Type'
curl -i -X POST "$INTAKE_URL" \
  -H 'Origin: https://not-vvscode.example' \
  -H 'Content-Type: application/json' -d '{}'
```

Expect 204 from preflight (including allowed origin) and 403 for the other origin. An unauthenticated GET to the new project's `/api/retry-contact` must return 401.

With owner approval, send one clearly marked real test submission from an allowed origin (include the owner's controlled reply-to so reply can be verified). Inspect its Firestore record by the returned message ID, confirm the notification worker processes it within a scheduled run, confirm `notification_sent` and actual inbox arrival. Test retry by simulated provider failure in a non-production environment; the offline suite already covers that logic. Check the client IP header and hashed storage, and ensure browser clients cannot read/write the records directly.

After the verified production URL is known, replace only the `endpoint` constant in `public/assets/contact.js` with the full verified HTTPS API URL, review/commit the one-line change and deploy hosting:

```sh
npx -y firebase-tools@latest deploy --only hosting --project vvscodeweb-c0453
```

Then submit one controlled inquiry through the actual website, confirm receipt, Firestore persistence, inbox delivery and reply-to. Check invalid input, failure feedback, mobile usability, and the demo links. Do not claim the form live until all checks pass. Existing frontend displays the email fallback if the endpoint is unavailable. If needed, roll back only the frontend configuration without changing data or opening Firestore rules.

## Cost and monitoring

Existing Vercel paid-team usage credit should cover modest intake traffic, but an additional cost of zero is a target, not a guarantee. Vercel usage, SendGrid plan/fees, and remaining Firestore quotas must be verified. Spark-mode Firestore rejects requests when quotas are exhausted; the application returns an error rather than false success. Five-minute scheduling creates about 8,640 invocations in a 30-day month even with no leads, and uses queries on Firestore. Monitor the Vercel project usage and worker results; check for pending messages regularly. Protect the public API against distributed abuse at the edge, using supported Vercel Firewall controls if included in the existing subscription.

## Official references

- https://vercel.com/docs/functions/runtimes/node-js
- https://vercel.com/docs/headers/request-headers
- https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs
- https://vercel.com/docs/environment-variables/sensitive-environment-variables
- https://firebase.google.com/docs/firestore/pricing
- https://firebase.google.com/docs/admin/setup
