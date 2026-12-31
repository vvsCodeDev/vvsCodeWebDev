# Hosting-only website release

This release publishes the redesigned corporate website, separate demo pages, original imagery and first-party Updates page. It does not deploy Cloud Functions or database/Firestore rules. PR #3 retains the backend intake changes for the next phase.

## Verify and publish
From a clean checkout of the hosting release, confirm Firebase project `vvscodeweb-c0453` is the existing project serving `vvscode.net`. Use your existing authorized Firebase CLI session; do not share credentials or tokens in chat.

```sh
npm --prefix tests ci
npm --prefix tests exec -- playwright install chromium
npm --prefix tests test
npx -y firebase-tools@latest login:list
npx -y firebase-tools@latest projects:list
npx -y firebase-tools@latest hosting:sites:list --project vvscodeweb-c0453
npx -y firebase-tools@latest hosting:channel:deploy redevelopment --project vvscodeweb-c0453 --expires 7d
```

Review the preview: homepage, Demos, SAV Adventure, ShoreScore, About, Services, Updates, Contact and imagery. The preview is not permitted to submit to the production contact endpoint. The live SAV Adventure beta at https://sav-adventure.vvscode.net/ was verified to load on December 31, 2026; ShoreScore remains explicitly marked Coming soon, with an actual prototype illustration and dedicated product page.

Once preview and project/domain ownership are confirmed, publish **Hosting only** from that same checkout:

```sh
npx -y firebase-tools@latest deploy --only hosting --project vvscodeweb-c0453
```

Then verify https://vvscode.net/, https://vvscode.net/demos/, SAV Adventure Play now link, ShoreScore product page, and /updates/. Keep the previous Hosting release available for rollback. Do not change DNS, the SAV Adventure deployment, or any database or Functions resources. Existing contact endpoint continues as before and is not verified for actual message delivery; the published direct email option remains available. Complete the intake backend review and live inbox test separately. 
