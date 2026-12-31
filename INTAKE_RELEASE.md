# Contact intake release

> **Deployment decision (December 31, 2026):** The Firebase Functions deployment below is retained as historical/fallback documentation. The active intake release plan is now [VERCEL_INTAKE_RELEASE.md](VERCEL_INTAKE_RELEASE.md), using the existing Firestore database with Vercel Functions. Do not deploy the two Firebase contact functions alongside the Vercel notification worker.

The redesigned website was independently published in hosting-only PR #4 on December 31, 2026. This follow-up contains contact-specific server changes. It leaves every file in `public/` and the Hosting configuration unchanged, as well as product deployments and existing contact data.

## What changes

- Validate and trim input on the server; enforce field types, lengths, email format and content type.
- Reject unapproved request origins, drop honeypot submissions, throttle accepted messages using a Firestore transaction and hashed IP.
- Record inquiries durably; track asynchronous email-provider acceptance separately from form receipt.
- Keep contact data private through Firestore rules; the Admin SDK continues to write it.
- Send plain text with visitor reply-to, avoid logging visitor contents, retry failed notifications.

## Offline tests

Use Node.js 24 (24.12.0 or newer to satisfy all locked production package engines). The Functions runtime now targets Node 24. From a clean checkout of the approved branch in the existing website repository:

```sh
npm --prefix functions ci
npm --prefix tests run test:contact
npm --prefix functions audit --omit=dev
```

On December 31, 2026, the final dependency lockfile was installed and the TypeScript build and eleven isolated backend tests passed on the owner's Mac using Node 24.24.0; the production-only npm audit reported zero known vulnerabilities and no unsupported-engine warnings. Firebase Admin 14.7.0, Firebase Functions 7.4.1, and Firebase Functions Test 4.0.0 are pinned. The full dependency audit still reported 12 development-only findings (one critical, eight high, two moderate, one low); handle these separately, before claiming that the entire tooling chain is clean. Do not use a forced audit fix. Tests use simulated Firestore and SendGrid adapters, so no live inquiries are sent. They cover validation, CORS, honeypot, payload limits, rate limit and reset, storage failure, durable receipt, reply-to, plain text, email retry and duplicate-event suppression after status update. Actual runtime, transaction behavior and inbox delivery still require authorized integration testing.

## Authorized release checklist

1. Confirm this branch and the existing Firebase project `vvscodeweb-c0453`. Use Node 24.12.0 or newer (tested with 24.24.0). Verify metadata for existing secrets IP_SALT, SENDGRID_API_KEY, ALERT_EMAIL_TO and ALERT_EMAIL_FROM without printing secret values. Confirm that the intended vvsCode mailbox is receiving SendGrid mail and sender verification remains valid.
2. Deploy only the contact Firestore rules and the two contact functions. Do not deploy hosting or unrelated databases or functions.

```sh
npx -y -p node@24 -c 'npx -y firebase-tools@latest deploy --only firestore:rules,functions:contactForm,functions:onContactMessageCreated --project vvscodeweb-c0453'
```

3. Inspect the new function revision and verify direct client writes/reads to contact collections are denied. On the actual production website, send a single clearly labeled test inquiry with a controlled reply-to. Confirm a receipt ID, locate its Firestore record, verify status becomes `notification_sent`, and verify the message arrives in the intended inbox and that reply-to works. A successful form response or email-provider acceptance alone is not proof of inbox delivery.
4. Verify invalid input is rejected. Check platform client IP resolution and throttle behavior in an authorized test environment. Configure a Firestore TTL policy for `contactRateLimits.expiresAt` through the Firebase console if desired; without it, records still enforce window resets but accumulate.
5. Monitor for duplicate notifications: provider acceptance followed by a crash before status persists can result in retry duplication. Resolve through a delivery-idempotency design if traffic requires it. Use selective rollback only; do not reopen the previous public client-write rule.

Retain PR #3 for historical context, but do not merge it directly because it predates the hosting release. This branch supersedes its *backend* portion.
