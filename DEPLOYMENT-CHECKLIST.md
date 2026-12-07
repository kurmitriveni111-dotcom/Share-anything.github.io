# SHARE ANYTHING release checklist

## Website/backend
- [ ] GitHub repository root contains `server.js`, `package.json`, `render.yaml` and `public/`.
- [ ] Render deploy succeeds with `npm install` and `npm start`.
- [ ] `/health` returns `{"ok":true,...}`.
- [ ] Website connects to the signaling service.
- [ ] Two-device room creation, join request and approval succeed.
- [ ] Direct DataChannel opens.
- [ ] Small file transfer works in both directions.
- [ ] Group transfer works with 3 devices.
- [ ] TURN is configured and tested for mobile carrier / restrictive Wi-Fi paths.

## Android
- [ ] `SHARE_ANYTHING_WEBSITE_URL` GitHub repository variable is set.
- [ ] Private signing keystore is generated and backed up.
- [ ] Four Android signing secrets are configured.
- [ ] GitHub Actions workflow completes successfully.
- [ ] Signed APK installs on multiple supported Android versions.
- [ ] Native save/share flow works.
- [ ] Android back navigation, keyboard, file picker, battery/background behavior tested.
- [ ] AAB is validated before Play Console submission.

## Public launch
- [ ] Privacy policy published and linked from the website/store listing.
- [ ] Data safety/store disclosures reviewed.
- [ ] Abuse reporting/contact information prepared.
- [ ] Rate limits and monitoring reviewed.
- [ ] TURN provider limits/costs reviewed.
- [ ] Security review completed.
