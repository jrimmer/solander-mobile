# Releasing Solander Mobile

How to ship a build of the Solander app to testers, on both platforms:

- **iOS** → **TestFlight** (Apple)
- **Android** → **Play Console internal testing track** (Google)

The repo automates the build + upload part. You do the one-time account
setup, then every release is: **bump version → push a `v*` tag**.

This repo is **public** — nothing secret is ever committed. Secrets live
in GitHub Actions secrets and (for Android) a gitignored local file.

---

## 0. What already exists in the repo

| Piece | Where | Purpose |
|---|---|---|
| Store publish workflow | `.github/workflows/store-publish.yml` | Tag-triggered (`v*`): builds signed iOS archive + signed Android AAB, uploads to TestFlight and Play internal testing |
| Dev build workflow | `.github/workflows/release.yml` | Also tag-triggered: builds **unsigned** dev builds and drafts a GitHub release (works even with no store secrets) |
| iOS export options | `ios/App/exportOptions.plist` | `app-store-connect` export method for the archive |
| iOS entitlements | `ios/App/App/App.entitlements` | `aps-environment` = `$(APS_ENVIRONMENT)` → `production` for Release, `development` for Debug |
| Android signing config | `android/app/build.gradle` | Signs release builds from `keystore.properties` (local) or `ANDROID_KEYSTORE_*` env vars (CI); unsigned if neither present |
| Upload keystore | `android/upload-keystore.jks` (**gitignored, on the dev machine**) | Play Console upload key, alias `solander` |
| Keystore credentials | `android/keystore.properties` (**gitignored, on the dev machine**) | `STORE_PASS`, `KEY_PASS`, `KEYSTORE`, `KEY_ALIAS` |
| Bundle ID / app ID | `app.solander.mobile` | Same on iOS and Android |

---

## 1. One-time Apple setup (TestFlight)

You need an **Apple Developer Program** membership (paid, $99/yr) — the
app's `DEVELOPMENT_TEAM` is already `SPKZTCVC54`.

### 1a. Create the app record in App Store Connect

1. Go to <https://appstoreconnect.apple.com> → **Apps** → **+** → **New App**.
2. Platform: **iOS**.
3. Name: **the store listing name — NOT the home-screen name.**

   The home-screen icon keeps the short name **Solander** (set by
   `CFBundleDisplayName` in `ios/App/App/Info.plist` — no code change
   needed). But the listing name must differ from anything already in
   the store: plain **"Solander"** was rejected as a naming conflict
   (Apple's uniqueness check also considers similar names such as the
   existing **Solendar** app). Use a qualified listing name instead,
   e.g. **Solander Chat** or **Solander Mobile**. Testers will see this
   name in App Store Connect, TestFlight, and the App Store listing,
   while the icon on the home screen still reads "Solander".
4. Primary language: your choice.
5. Bundle ID: select **`app.solander.mobile`** from the dropdown.
   - If it's not listed, register it first in
   <https://developer.apple.com/account/resources/identifiers> →
   **Identifiers** → **+** → **App IDs** → select **App** → bundle ID
   `app.solander.mobile` → enable **Push Notifications** capability →
   save. Then come back and the dropdown will have it.
6. SKU: anything unique, e.g. `solander-mobile-001`.
7. Save.

> The bundle ID `app.solander.mobile` is unaffected by the naming
> conflict — bundle IDs are unique per account; only the display name
> collides. Keep the bundle ID exactly as-is.

### 1b. Generate an App Store Connect API key (for CI upload)

1. <https://appstoreconnect.apple.com/access/integrations> → **API Keys**.
2. **+ Generate API Key**.
3. Name it (e.g. `solander-ci`), access level **App Manager** (needs
   permission to upload builds — Developer or App Manager both work).
4. Download the `.p8` file — **this is the only time you can download
   it**. Store it in a password manager or secure location.
5. Note the **Key ID** (10-char, e.g. `AB12CD3EF4`) and the **Issuer ID**
   (UUID shown at the top of the Integrations page).

> The `.p8` is a private key. Never commit it, never paste it in a
> public place. The repo `.gitignore` already blocks `*.p8`.

> **Xcode version requirement:** Apple only accepts uploads built with the
> latest **stable** Xcode (26.x). Beta Xcode (27) builds are rejected with
> "Unsupported SDK or Xcode version". The CI workflow pins a stable Xcode 26
> on its runner; if you build locally, use stable Xcode 26 for the archive.

### 1c. (Optional but recommended) TestFlight first-run notes

- The first build you upload becomes available after Apple processes it
  (usually 5–30 min). It appears under **TestFlight** → **iOS Builds**.
  As of 2026-08-02 two VALID builds (1 and 2) are already uploaded.
- **How the upload works:** `store-publish.yml`'s export step does the
  upload. `ios/App/exportOptions.plist` sets
  `method=app-store-connect` + `destination=upload`, so
  `xcodebuild -exportArchive` itself pushes the build to App Store
  Connect (the export log shows "Upload succeeded / Uploaded App").
  Do **not** add a separate `altool --upload-app` step — the
  upload-destination export doesn't leave an .ipa on disk, so altool
  fails with "File does not exist".
- Add testers under **TestFlight → Testers & Groups** (email invites;
  they need the **TestFlight app** on their device and to accept).
- You need at least one **Internal Group** or **External Group** for
  testers. External groups require a short beta review (first time
  only, usually fast for a simple app).

---

## 2. One-time Google setup (Play Console internal testing)

You need a **Google Play Console** developer account (one-time $25).

### 2a. Create the app

1. <https://play.google.com/console> → **All apps** → **Create app**.
2. App name: e.g. **Solander Chat** or **Solander Mobile** — use the
   same qualified listing name as iOS. The launcher label under the
   icon stays the short **Solander** (`@string/app_name` in
   `android/app/src/main/res/values/strings.xml` — no code change).
3. Default language: your choice.
4. App or game: **App**.
5. Free or paid: **Free** (or your choice).
6. Declarations: agree to the target audience + policies.
7. Create.

### 2b. Register the upload key

Play uses **Play App Signing**: you upload an app signed with your
*upload key*; Google re-signs for distribution.

1. Your upload keystore already exists: `android/upload-keystore.jks`
   (alias `solander`) on the dev machine. Its SHA-256 fingerprint is:

   ```
   32:AA:B3:01:2E:2C:E1:C8:9D:BF:3A:55:44:04:87:89:EB:97:70:E1:29:1C:E7:A0:9F:D7:AA:9B:51:F1:D4:84
   ```

   (Re-derive any time with:
   `keytool -list -v -keystore android/upload-keystore.jks -alias solander`)
2. In Play Console: **Setup → App signing** → **App signing key** →
   choose **Use the same key as the upload key** (or upload the
   certificate as the *app signing key* — either is fine for a new app;
   for a first release the simplest is letting Google's key be the app
   signing key and your key be the upload key).
3. Follow the prompts — you may need to generate a **PEPK** (Play
   Encrypted Private Key) file with `pepk` if you opt to upload your key
   as the app-signing key. For a brand-new app you can skip this and just
   let Google manage the app signing key while your key stays the upload
   key.

> **Back up `android/upload-keystore.jks` + `keystore.properties`** to a
> password manager / offline storage. Losing the upload key means
> contacting Google support for a key reset.

### 2c. Create a service account for CI uploads

1. <https://console.cloud.google.com> → your Play-project →
   **IAM & Admin → Service Accounts** → **Create service account**
   (name e.g. `solander-play-ci`).
2. Grant it access to the Play project (add yourself as owner on the
   service account if needed).
3. Go to **Play Console → Setup → API access** and **Create new service
   account** link (or link your existing one):
   - Grant the service account **Release to production, testing tracks,
     and app signing** permission (or the narrower
     **Release apps to testing tracks** if you want to limit it).
4. Back in Cloud Console, select the service account →
   **Keys → Add Key → Create new key → JSON** → download.
5. That JSON is the service account credential — store it securely.

> The JSON contains a private key. Never commit it.

### 2d. Testers for internal testing

1. Play Console → your app → **Testing → Internal testing**.
2. **Create new release** (or use the uploaded one — see below).
3. **Testers → Create email list** → add tester emails (up to 100 for
   internal).
4. Tester devices must be added via the **opt-in link** Play shows —
   testers install the app through that link and use **"Become a
   tester"** first. Google Play Protect may ask testers to acknowledge
   they trust the app.

---

## 3. Configure GitHub secrets

Repo → **Settings → Secrets and variables → Actions** → **New repository
secret** for each of:

| Secret | Value |
|---|---|
| `APP_STORE_CONNECT_API_KEY` | The `.p8` file **contents** (the whole PEM text) |
| `APP_STORE_CONNECT_API_KEY_ID` | Key ID from step 1b (e.g. `AB12CD3EF4`) |
| `APP_STORE_CONNECT_API_KEY_ISSUER_ID` | Issuer ID (UUID) from step 1b |
| `IOS_DIST_P12_BASE64` | Base64 of the exported **distribution identity** p12 (Apple Distribution cert + private key). Export from Keychain Access: select the identity, File → Export Items → .p12; then `base64 < dist.p12`. Keep the password below safe. |
| `IOS_DIST_P12_PASSWORD` | The password set when exporting the p12 above. |
| `GOOGLE_SERVICE_INFO_PLIST_B64` | Base64 of `ios/App/App/GoogleService-Info.plist` (Firebase config, gitignored). CI materializes it before the archive: `base64 < ios/App/App/GoogleService-Info.plist` and paste. |
| `ANDROID_KEYSTORE_BASE64` | `base64 < android/upload-keystore.jks` output |
| `ANDROID_KEYSTORE_PASSWORD` | `STORE_PASS` from `android/keystore.properties` |
| `ANDROID_KEY_ALIAS` | `solander` |
| `ANDROID_KEY_PASSWORD` | `KEY_PASS` from `android/keystore.properties` |
| `PLAY_SERVICE_ACCOUNT_JSON` | The service-account JSON from step 2c |

Only configure the secrets for the platform(s) you're publishing. A job
with missing secrets is skipped with a notice (the dev `release.yml`
still drafts a GitHub release).

---

## 4. Do a release

### 4a. Bump versions

Edit **both**:

- iOS: `ios/App/App.xcodeproj/project.pbxproj`
  - `MARKETING_VERSION` (user-facing, e.g. `1.0` → `1.1`)
  - `CURRENT_PROJECT_VERSION` (increments per build, e.g. `1` → `2`).
    TestFlight requires a **new** build number per upload.
- Android: `android/app/build.gradle`
  - `versionName` (user-facing, e.g. `"1.0"` → `"1.1"`)
  - `versionCode` (integer, increment per build, e.g. `1` → `2`).
    Play requires a **new** versionCode per upload.

Keep them in sync (`MARKETING_VERSION` == `versionName`, and both build
numbers increment together).

### 4b. Commit + tag + push

```bash
git add -A
git commit -m "chore(release): v0.1.0"
git tag v0.1.0
git push origin main --tags
```

Pushing the `v*` tag triggers **both** workflows:

- `release.yml` → builds unsigned dev builds, drafts a GitHub release.
- `store-publish.yml` → builds signed artifacts and uploads to
  **TestFlight** and/or **Play internal testing** (whichever secrets are
  configured).

Watch the run at **Actions → Store Publish**.

### 4c. Post-upload, per platform

- **TestFlight**: the build shows in App Store Connect → TestFlight →
  iOS Builds once processed. Add it to a group to notify testers.
- **Play**: the build lands on the **internal testing** track as a
  completed release. Testers using the opt-in link get it
  automatically (check **Testing → Internal testing → Releases**).

---

## 5. Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Store Publish job skipped with a notice | Missing GitHub secret(s) for that platform — configure them (section 3) |
| `altool` upload fails: "No suitable application records" | App record not created in App Store Connect (step 1a) |
| `altool` upload fails: auth | Key ID / Issuer ID wrong, or key lacks App Manager role |
| xcodebuild archive fails on signing | `-allowProvisioningUpdates` needs a valid ASC API key; confirm the `.p8` has no extra whitespace when pasted |
| Play upload rejects | versionCode already used (bump it, step 4a); or upload-key fingerprint mismatch (step 2b) |
| TestFlight says "missing compliance" | Answer the export-compliance question in App Store Connect (uses standard HTTPS; mark "uses encryption, exempt" per Apple's guidance) |

---

## 6. Keeping secrets safe (public repo)

- The repo `.gitignore` blocks: `*.p8`, `*.p12`, `*.mobileprovision`,
  `*.jks`, `*.keystore`, `keystore.properties`, `google-services.json`,
  `GoogleService-Info.plist`, `proxy/creds/`, `.env*`.
- The upload keystore and `keystore.properties` exist **only on the dev
  machine** and in your backups — never in git.
- The SHA-256 fingerprint above is public (it's a certificate thumbprint,
  needed by Play Console) — it is not a secret.
- If you ever suspect a key leaked, rotate it: Apple — delete the API
  key in App Store Connect and generate a new one; Google — create a new
  service account key and/or new upload key.
