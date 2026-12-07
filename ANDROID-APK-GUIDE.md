# Android APK build and signing guide

This project uses Capacitor 8. The Android project is generated reproducibly by the included build script and GitHub Actions workflow.

## Compatibility target

- Minimum Android SDK: 24 (Android 7.0).
- Compile SDK: 36.
- Target SDK: 36 (Android 16 target baseline for current Google Play new-app submissions).
- Native package ID: `com.lifefarm.shareanything`.

Capacitor and Android tooling requirements can change. Capacitor 8 support policy: https://capacitorjs.com/docs/v8/main/reference/support-policy

Google Play target API policy: https://support.google.com/googleplay/android-developer/answer/11926878

## Why no APK is attached in this ZIP

A release APK must be signed with a private release keystore controlled by the app publisher. This ZIP contains the reproducible Android build configuration and automated workflow, but not somebody else's signing identity. The workflow produces a signed APK and AAB after you add the private key as GitHub Actions secrets. The Android back button closes open dialogs first, returns to Overview from other pages, and exits from Overview.

## Fastest path: GitHub Actions

1. Deploy the website/backend to Render first.
2. Add repository variable `SHARE_ANYTHING_WEBSITE_URL` with the deployed HTTPS root, e.g. `https://your-service.onrender.com`.
3. Generate a permanent `.jks` release key. On your Android phone in Termux, first install Java and create a private key folder:

   ```bash
   pkg update -y
   pkg install openjdk-21
   mkdir -p ~/share-anything-signing
   cd ~/share-anything-signing
   keytool -genkeypair -v -keystore share-anything-release.jks -keyalg RSA -keysize 4096 -validity 10000 -alias share-anything
   ```

   Choose a strong keystore password and key password. Save them in a secure password manager. Keep `share-anything-release.jks` backed up privately; never upload it to GitHub.

4. Base64 encode the JKS file. In Termux/Linux use `base64 share-anything-release.jks | tr -d '\n' > keystore-base64.txt` then view it with `cat keystore-base64.txt`. On macOS use the same command. In Windows PowerShell use `[Convert]::ToBase64String([IO.File]::ReadAllBytes('share-anything-release.jks'))`.
5. Add GitHub Actions secrets:
   - `ANDROID_KEYSTORE_BASE64`
   - `ANDROID_KEYSTORE_PASSWORD`
   - `ANDROID_KEY_ALIAS`
   - `ANDROID_KEY_PASSWORD`
6. GitHub → Actions → **Build SHARE ANYTHING for Android** → Run workflow.
7. Download artifact `share-anything-android-public-release`. It contains the signed `app-release.apk` and signed `app-release.aab`.

The workflow also builds a debug APK without release secrets. Do not distribute the debug APK as your public product.

## Local build

Install Node.js 22, Java 21, Android Studio and Android SDK Platform 36. Then:

```bash
npm install
npm run build:web
npm run android:prepare
cd android
./gradlew assembleDebug
```

Debug APK path:

`android/app/build/outputs/apk/debug/app-debug.apk`

For a signed release build, set these environment variables before Gradle:

- `SA_KEYSTORE_PATH`
- `SA_KEYSTORE_PASSWORD`
- `SA_KEY_ALIAS`
- `SA_KEY_PASSWORD`

Then run `./gradlew assembleRelease bundleRelease` from the `android` directory.

## Important signing rules

- The release certificate is not device-specific. One public release APK can be installed on compatible Android devices.
- Keep the same keystore for direct APK updates. A different key generally cannot update an already-installed app with the same package ID.
- Back up the keystore in at least two secure offline locations.
- Do not commit the keystore or passwords to GitHub.
- Google Play App Signing is recommended for Play distribution. The AAB and direct APK are different distribution artifacts.

## Runtime connection

For Android, the build workflow embeds `wss://YOUR-SERVICE.onrender.com/signal` from `SHARE_ANYTHING_WEBSITE_URL`. The website itself uses its own same-origin WebSocket endpoint automatically. The app requires internet access for cross-device pairing and sharing.
