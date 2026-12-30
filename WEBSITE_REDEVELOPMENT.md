# vvsCode website redevelopment
## Architecture
The corporate website is a multi-page, static HTML/CSS website, not a single-page app or PWA. Each public entry point has a real HTML document and canonical URL; Firebase Hosting serves `public/` directly. No client framework, service worker, manifest, database download, or runtime rendering is needed to read the website. The existing product applications remain separate at their own domains.
- `public/index.html`: home, demos, services, about and contact anchors retained.
- `public/demos/`: showcase catalog and individual SAV Adventure and ShoreScore detail pages.
- `public/services/`: service catalog and all existing service detail URL paths (including productownership).
- `public/about/`, `public/contact/`, `public/updates/`: shareable pages including public product and release notes.
- `public/assets/site.css`: common responsive styling; legacy service content uses compatibility CSS for existing W3 markup.
- `public/assets/contact.js`: accessible form UX and submission to the existing Cloud Functions endpoint.
- `functions/src/index.ts`: validation, rate limiting and durable Firestore writes; async SendGrid notification.
- `firestore.rules`: denies client reads/writes for contact and rate-limit collections; functions use the Admin SDK.
No changes to SAV Adventure or ShoreScore source, live demos, domain settings, or product data. Existing imagery and service text were retained; the brand typography and layout are updated, and About spelling/punctuation is corrected. The old Twitter widget test is archived at `docs/legacy-tweets-testing.html`; the public Tweets page and social links are removed. The historical URL redirects to the first-party Updates page, reserved for product announcements and release notes. Headings, taglines, marketing copy, and form labels use the requested no-terminal-period style; functional punctuation is preserved. Existing placeholder/diagnostic source remains in Git; diagnostic files are excluded from Hosting. 
ShoreScore's screenshot is an authentic captured prototype view. Its pictured metrics and conditions are explicitly labeled illustrative; the original shoreline artwork remains available in the repository. SAV Adventure's actual existing opening screenshot is retained.

## Verification
The release candidate was compiled successfully (`npm run build` in `functions/`). The existing Functions lockfile originally failed `npm ci`; repaired lockfile adds missing dependency metadata without changing any previously locked package versions. Test installation used Node 24; production Functions target Node 22. Browser smoke: 18 routes at 390, 768, and 1440 px (54 checks; functional local links and images, no horizontal overflow, exactly one H1 per page). Browser form tests mocked the API: required fields, trimmed values, successful receipt/reset, HTTP 429 and server failure retained input. The smoke test did not submit actual contact data.
 
## Release procedure (existing Firebase project)
Confirm that `vvscodeweb-c0453` is the active project associated with `vvscode.net` before deployment. Perform from a clean checkout of the approved branch.
1. Use Node 22 for Functions. Run:
   ```sh
   npm --prefix functions ci
   npm --prefix functions run build
   npm --prefix tests ci
   npm --prefix tests exec -- playwright install chromium
   npm --prefix tests test
   npx -y firebase-tools@latest login:list
   npx -y firebase-tools@latest projects:list
   ```
2. Create a temporary Hosting preview with the existing project. Do not use its contact form for real inquiry delivery; its preview domain is deliberately not on the production API CORS list.
   ```sh
   npx -y firebase-tools@latest hosting:channel:deploy redevelopment --project vvscodeweb-c0453 --expires 7d
   ```
3. Verify preview visually and confirm the two existing demo domains are unchanged. Confirm the production secrets IP_SALT, SENDGRID_API_KEY, ALERT_EMAIL_TO, and ALERT_EMAIL_FROM exist, using secret metadata only; do not print or store their values.
4. On approval, deploy only the contact-specific rules and functions, then hosting:
   ```sh
   npx -y firebase-tools@latest deploy --only firestore:rules,functions:contactForm,functions:onContactMessageCreated --project vvscodeweb-c0453
   npx -y firebase-tools@latest deploy --only hosting --project vvscodeweb-c0453
   ```
   This changes contact rules/functions and corporate website hosting only. Do NOT deploy unrelated database rules or modify DNS. No new Firebase project or other hosting provider required.
5. Submit one clearly labeled test inquiry from the production form. Confirm response says **received**, Firestore document exists and becomes `notification_sent`, and that the corresponding email actually arrives in the configured vvsCode inbox. Verify reply-to address. Also test invalid fields and check no public client writes bypass the function. The form's success message is not proof of email inbox delivery; this requires the live test. 
6. Review release history and keep prior Firebase Hosting release available for rollback; keep the previous source commit and roll back selected Functions/rules with an approved redeployment if needed. Do not restore the known-open contact write rule unless an alternative protection is already in place.

## Operations notes
Rate limit is five accepted inquiries per hashed IP per 10-minute window. Configure the `expiresAt` Firestore TTL policy on `contactRateLimits` to clear inactive rate-limit documents; without the policy records remain and still enforce window resets. Verify platform IP handling, rate limiting, Firestore transaction, SendGrid secrets, email notification and rules in an authorized environment. Notification trigger retries on delivery-provider errors; crash between provider acceptance and status update can result in duplicate notifications. Provider acceptance is not inbox delivery. Consider stronger bot protection and delivery idempotency as traffic grows.
The legacy public Git repository contains non-website environment/setup dotfiles. No attempt was made to inspect their contents or change Git history; schedule a separate repository hygiene and credential-exposure review. Deploy only `public/` and selected Functions.
