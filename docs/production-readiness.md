# HAEVN production readiness and operations

**Current release procedure:** follow [Hostinger local migration](hostinger-local-migration.md)
for PostgreSQL, Better Auth, backups, preview verification and domain cutover.
The current CI packages tested releases and has no Firebase publishing job.

**Legacy deployment record, September 6, 2026:** follow
[Hostinger operations](hostinger-operations.md). The existing VPS runs the Node
API and private local media service at
`https://haevn-api.srv1306301.hstgr.cloud`. Firebase supplies static Hosting,
Authentication, and the default `us-central1` Firestore database with
`freeTier: true`; Google Cloud billing remains disabled. The current GitHub
workflow verifies changes and publishes only Hosting plus Firestore rules/indexes
through a guarded manual run on `main`. Website publication must be verified
separately; this document does not declare the updated site live.

## Historical Google Cloud alternative — inactive

The sections below preserve the earlier Functions, Cloud Run, and Cloud Storage
proposal and its migration design for reference. Their cloud-provisioning,
scheduled-function, TTL, IAM, and deployment commands are **not current Hostinger
instructions**. Statements below about an unknown Firestore location or required
Cloud Storage and Functions reflect that earlier design. Use the active runbook
for present infrastructure, limits, secrets, readiness, and rollback.

## 1. Data location and ownership

The checked-in Firebase configuration targets project
`gen-lang-client-0636949609` and the default Firestore database. Firestore is the
authoritative database. Normalized family data lives at:

```text
users/{adultAuthUid}
families/{familyId}
families/{familyId}/members/{memberId}
families/{familyId}/videos/{shareId}
families/{familyId}/videoNotes/{shareId}                # adults only
families/{familyId}/playback/{childId}_{shareId}
families/{familyId}/wishes/{wishId}
families/{familyId}/subscriptions/{subscriptionId}
families/{familyId}/settings/controls
families/{familyId}/usage/{childId}_{YYYY-MM-DD}
families/{familyId}/privateCredentials/{childId}       # server only
families/{familyId}/private/parentPins                 # server only
families/{familyId}/notificationTokens/{tokenHash}     # server only; contains FCM token
childCredentials/{nameAndPinHmac}                      # server only
familyInvites/{tokenHash}                              # server only
activeFamilyInvites/{familyAndEmailHash}               # server only
notificationTokenOwners/{tokenHash}                    # server only; ownership pointer
authRateLimits/{scopeHash}                             # server only
apiRateLimits/{scopeHash}                              # server only
```

The legacy `families/{familyId}/data/appData` aggregate and non-credential member
fields are retained during migration for rollback. The migration rewrites the
embedded `families/{familyId}.members` array without PIN fields, deletes root
`pin`/`parentPin`, and deletes `families/{familyId}/private/secrets` only after
all normalized writes succeed. These legacy documents are not the long-term
write model. Child PINs are never the key of a readable Firestore document in
v2; the server stores a keyed HMAC of the normalized name plus PIN and issues a
Firebase custom token only after both match a parent-created profile.
New child PINs are six digits and are returned only by create/reset responses;
they cannot be retrieved later. Migrated four- or five-digit PINs remain valid so
families are not locked out during the transition.

Video records accessible to children must have an absent or empty `comments`
field. Adult notes live in the separate `videoNotes` collection, which child
sessions cannot read or write. Parent video/note saves use one atomic batch, and
notes carry the current family `contentGeneration`. The migration's separate
notes-privacy pass also runs for families whose v2 credential migration is
already complete; deploying new rules alone cannot hide notes still embedded in
a readable video document.

Downloaded media belongs in bucket
`gen-lang-client-0636949609.firebasestorage.app` under
`families/{familyId}/media/{filename}.mp4`. A Cloud Run container's `/tmp`
filesystem is ephemeral and is not a database. Browser IndexedDB (Firestore
persistence and the bounded offline-media cache) and local storage are device
caches/preferences and must not be treated as a backup.

The repository identifies the project, bucket name, and deployed compute region,
but **the physical Firestore database region cannot be determined from repository
configuration**. Confirm the database and bucket locations in **Firebase console
→ Firestore Database / Storage** (or the corresponding `gcloud` resource
description) before enabling services in another region. The checked-in Functions
and Cloud Run configuration uses `us-central1`; that does not prove Firestore is
in the same location.

## 2. Accounts, APIs, and provider setup

Use separate Firebase projects for development/staging and production. For each:

1. Enable Firebase Authentication providers used by the UI (Google and
   email/password), add the deployed host to Authorized domains, and configure
   email-verification templates.
2. Create the default Firestore database and Cloud Storage bucket, then enable
   Cloud Functions, Cloud Run, Cloud Build, Artifact Registry, Firebase Cloud
   Messaging, IAM Credentials, and the Gemini API.
3. Configure the Firebase web app and create an FCM Web Push certificate. Supply
   its public key at frontend build time as `VITE_FIREBASE_VAPID_KEY`.
4. Register the web app in Firebase App Check with a score-based reCAPTCHA
   Enterprise key. Register Android package `com.haevn.app` with Play Integrity
   and the SHA-256 fingerprint of the certificate that signs the installed app.
   Supply the public web site key as `VITE_RECAPTCHA_ENTERPRISE_SITE_KEY`.
5. In Resend, verify the sending domain and choose a production `EMAIL_FROM`
   address on that domain. Invitations should not rely on `mailto:` links.
6. Create least-privilege deploy and runtime service accounts. Functions needs
   Firebase Admin capabilities required by its routes/triggers. The media runtime
   needs to verify Firebase users, read family membership/video records in
   Firestore, create/read/update media objects in its bucket, and sign short-lived
   URLs. For keyless V4 signing, grant the runtime identity permission to sign as
   itself (normally `roles/iam.serviceAccountTokenCreator` on that service
   account). Do not create a downloadable JSON key.
7. Set budget alerts, Cloud Logging retention, error reporting, and provider
   quota alerts before inviting real families.

The public Firebase web API key in `services/firebase.ts` identifies a web app;
security comes from Auth, App Check where enabled, and Firestore/Storage rules.
Server keys and service-account JSON files are secrets and must never be checked
in or exposed through `VITE_*` variables.

## 3. Configuration and secrets

Select the intended project before every operator command:

```powershell
firebase use gen-lang-client-0636949609
gcloud config set project gen-lang-client-0636949609
```

Create a high-entropy login pepper once and keep it stable. Changing it without
resetting/migrating every child credential makes all existing child name/PIN
pairs stop working.

```powershell
firebase functions:secrets:set CHILD_LOGIN_PEPPER
firebase functions:secrets:set RESEND_API_KEY
firebase functions:secrets:set GEMINI_API_KEY
```

The project-specific `functions/.env.gen-lang-client-0636949609` is checked in
because it contains only non-secret runtime configuration. Keep secret values out
of it:

```dotenv
APP_BASE_URL=https://gotohaevn.com
CORS_ORIGINS=https://gotohaevn.com,https://www.gotohaevn.com,https://localhost,http://localhost,capacitor://localhost
EMAIL_FROM=HAEVN <hello@gotohaevn.com>
GEMINI_MODEL=gemini-2.5-flash
FIREBASE_STORAGE_BUCKET=gen-lang-client-0636949609.firebasestorage.app
FUNCTION_REGION=us-central1
REQUIRE_APP_CHECK=false
```

Frontend build variables are public. The production workflow uses same-origin
Functions calls, supplies the just-deployed Cloud Run URL as
`VITE_MEDIA_API_URL` and `VITE_NATIVE_MEDIA_API_URL`, supplies
`https://gotohaevn.com` as both `VITE_NATIVE_API_BASE_URL` and
`VITE_APP_BASE_URL`, and supplies the public FCM Web Push key and reCAPTCHA
Enterprise site key as `VITE_FIREBASE_VAPID_KEY` and
`VITE_RECAPTCHA_ENTERPRISE_SITE_KEY`. `VITE_APP_BASE_URL` prevents copied child
credentials and invitation continuations from resolving to a Capacitor localhost
origin. Local builds may omit
`VITE_MEDIA_API_URL` to use the local media service. A different host must use
explicit HTTPS endpoints and be added deliberately to both Functions and media
CORS allowlists. Capacitor 8 Android's WebView origin is `https://localhost`;
removing it from either API allowlist or the private-media bucket CORS policy
breaks native API calls and offline caching.

Cloud Run media configuration and resource limits are documented in
[`../execution/DEPLOYMENT.md`](../execution/DEPLOYMENT.md). Production essentials
are `MEDIA_AUTH_REQUIRED=true`, project/bucket IDs, an exact
`MEDIA_CORS_ORIGINS` allowlist, and an attached service account. Do not deploy
with authentication disabled.

Create the GitHub **production** environment under **Settings → Environments**
and configure its environment variables before enabling the `main` deployment.
The workflow checks the four required infrastructure variables before cloud
authentication or any deployment and reports every missing name together:

| Variable | Purpose |
| --- | --- |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | Required: Workload Identity Federation provider accepted by Google auth. |
| `GCP_DEPLOY_SERVICE_ACCOUNT` | Required: keyless deploy identity trusted by that provider. |
| `MEDIA_STORAGE_BUCKET` | Required: bucket name without `gs://`, passed to Cloud Run and updated with `execution/storage-cors.json`. |
| `MEDIA_RUNTIME_SERVICE_ACCOUNT` | Required: service account attached to the Cloud Run revision. |
| `FIREBASE_VAPID_KEY` | Required for Web Push; the website can deploy without this public key. |
| `FIREBASE_RECAPTCHA_ENTERPRISE_SITE_KEY` | Required before web App Check enrollment/enforcement; optional for the initial website release while enforcement is disabled. |
| `ANDROID_APP_LINK_SHA256_CERT_FINGERPRINT` | Optional for website deployment: colon-separated SHA-256 fingerprint of the actual Android release signing certificate. |

A supplied Android fingerprint must be valid before any deployment starts. When
it is absent, the workflow first inspects the live
`https://gotohaevn.com/.well-known/assetlinks.json` without following redirects.
It preserves a valid existing statement array byte for byte in the new web
build. A 404 or an exact match to the site's HTML SPA index confirms that no
metadata exists, allowing the first website release to proceed without an App
Links file. Network failures, other HTTP errors, malformed/unsupported metadata,
and ambiguous HTML responses stop the release before cloud changes; this avoids
silently removing existing Android links. Repair/verify the hosted file or
supply the actual release fingerprint before retrying. Do not use a placeholder
certificate. Generated and preserved files are checked against the hosted JSON
after deployment; that check is skipped only when no metadata exists.

The deploy identity needs only the roles required to build/deploy Cloud Run,
update the selected bucket CORS policy, act as the media runtime identity, and
deploy Firebase Hosting, Functions, rules, and indexes. Workload Identity
Federation must grant GitHub's intended repository/environment principal access;
`id-token: write` in the workflow is necessary but is not an IAM grant by itself.
Functions secrets (`CHILD_LOGIN_PEPPER`, `RESEND_API_KEY`, and `GEMINI_API_KEY`)
must already exist in the target Firebase project.

### App Check rollout

The client initializes reCAPTCHA Enterprise on the web and the native Firebase
App Check plugin on Android, then attaches `X-Firebase-AppCheck` to Functions and
media API calls. Enforcement is deliberately staged and is currently disabled by
the checked-in `REQUIRE_APP_CHECK=false` and workflow
`MEDIA_REQUIRE_APP_CHECK=false` values. Before changing either to `true`:

1. configure the web and Android providers above, add a registered debug token
   for emulator/CI builds that call protected services, and release the
   App-Check-capable clients;
2. monitor Firebase App Check metrics until legitimate web and installed Android
   traffic is consistently verified;
3. enable enforcement for Firestore, Storage, Authentication, and the applicable
   Firebase products in the console; then set `REQUIRE_APP_CHECK=true` for the
   custom Functions API and `MEDIA_REQUIRE_APP_CHECK=true` for Cloud Run; and
4. verify that an omitted/invalid token fails while registered web, Android, child,
   and parent sessions still complete all critical flows.

Do not switch enforcement on before the production site key, Play Integrity
registration, and installed client rollout exist; doing so blocks legitimate
clients rather than gradually enrolling them.

### Firestore TTL housekeeping

Authentication/API quota correctness does not depend on deletion timing, but
inactive counter documents should have TTL enabled on their `expiresAt` field:

```powershell
gcloud firestore fields ttls update expiresAt --collection-group=authRateLimits --enable-ttl --project=gen-lang-client-0636949609
gcloud firestore fields ttls update expiresAt --collection-group=apiRateLimits --enable-ttl --project=gen-lang-client-0636949609
gcloud firestore operations list --project=gen-lang-client-0636949609
```

TTL enablement is asynchronous. Verify both policies in the selected default
database before relying on them for storage housekeeping.

### AI and subscriptions

AI routes require a live family membership and enforce backend-only quotas of 20
requests per member per 10 minutes and 200 per family per hour. Gemini requests
use endpoint-specific input caps, a 25-second timeout, restrictive safety
settings, and validated output. Recommendations are suggestions for parent review,
not a safety certification. The selected model comes from `GEMINI_MODEL`; the API
key is the `GEMINI_API_KEY` Functions secret.

Subscription resolution currently accepts YouTube HTTPS channel URLs only and
returns public metadata. A parent-only refresh re-resolves that metadata,
validates and reads the bounded Atom feed, imports new entries with deterministic
document IDs, and targets only active, unsuspended configured child recipients.
`videosImported` is the number committed by that refresh and is zero on a replay
with no new source video IDs. Subscription-imported video creates suppress
per-video pushes; the subscription update trigger sends at most one child-audience
digest for a refresh, scoped to the subscription's child recipients. Adding a
channel performs an initial refresh. The scheduled `refreshDueSubscriptions`
function runs hourly, walks a persistent document-path cursor through at most ten
subscriptions per invocation, and refreshes entries at least six hours old. It
isolates provider failures, skips deletion-pending families, and uses the same
bounded import path as the parent-only manual refresh. Monitor its cursor and
failure counts in `systemState/subscriptionRefresh`; larger installations should
raise cadence/capacity deliberately rather than removing the cap.

Automatic imports are rejected while Strict Privacy is enabled. Imported feed
items use provider playback and do not yet have a private clean stream, so this
guard prevents an apparently subscribed family from receiving videos children
cannot play. Social providers remain ordinary manually shared videos and require
successful clean-media processing before they are saved for playback.

Strict Privacy is enabled for new/default controls; an explicitly saved `false`
is preserved. In strict mode, unavailable clean media produces an error or retry
state, never a provider-player fallback. Keep this enabled for children who must
not reach provider comments, external links, or recommendations. Clean playback
does not certify the content itself: embedded promotions can remain when no
SponsorBlock segment exists or that processing is unavailable. Parents still
need to review videos before sharing them.

## 4. Test and emulator gate

Install Node.js 22 or newer (required by Capacitor 8), both JavaScript
workspaces, and the Python environment:

```powershell
npm ci
npm --prefix functions ci
python -m venv execution/.venv
execution/.venv/Scripts/python -m pip install -r execution/requirements.txt
```

Run the deterministic checks:

```powershell
npm test
npx tsc --noEmit
npm run build
npm --prefix functions test
npm --prefix functions run build
npx playwright install chromium webkit
npm run test:browser
npm run test:rules
execution/.venv/Scripts/python -B -m unittest discover -s execution -p "test_*.py"
node --check scripts/migrate-firestore.mjs
npx cap sync android
android/gradlew.bat -p android assembleDebug --no-daemon
```

The Gradle command requires a configured Android SDK. Playwright exercises the
real UI in Android-sized Chromium and
iPad-sized WebKit against isolated test authentication/data adapters. It does
not contact the production database or prove real-device push, native share
intents, signed-app integration, or deployed provider availability. The rules
test command uses the `demo-haevn-rules` Firestore emulator project.

Start the Firebase suite with `firebase emulators:start`. Test at least these
flows with two clean browser profiles:

- a parent creates a child, and only that normalized parent-created name plus the
  issued six-digit PIN starts the child's Firebase session (also test one migrated
  four- or five-digit legacy PIN);
- a wrong name, wrong PIN, suspended child, and pre-reset token all fail;
- a child reads only videos addressed to them and cannot read private credentials
  or another child's playback/usage; a child also cannot read adult `videoNotes`
  or submit a comment through the API or Firestore;
- playback progress survives a second device, increments usage atomically, and
  respects schedule/time limits;
- an invited adult must sign in with the invited, verified email before joining;
- video/wish triggers reach registered FCM devices; invalid/revoked tokens are
  handled without blocking the originating write;
- AI requests and media downloads fail without Firebase auth and reject
  unsupported/unsafe URLs.

Use emulator-only credentials and data. Setting both
`FIRESTORE_EMULATOR_HOST=127.0.0.1:8080` and
`FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099` makes the migration tool use the
emulated services, but also pass a non-production `--project` value so logs are
unambiguous.

## 5. Legacy Firestore migration

### Backup and dry run

This is a deployment prerequisite for the adult-notes privacy change, including
families already on schema version 2. Use a controlled maintenance window to
prevent older clients from adding embedded notes again during migration. Do not
deploy the new rules/client until backup, reviewed dry run, apply, and a clean
post-apply inventory have completed. No production migration is performed by the
local test suite or by the deployment workflow.

Create a dedicated, versioned Cloud Storage backup location and export Firestore
with an operator identity that has export permissions:

```powershell
gcloud firestore export gs://YOUR_BACKUP_BUCKET/haevn-pre-v2-YYYYMMDD-HHMM --project gen-lang-client-0636949609
```

Install the Functions dependencies (the migration intentionally reuses its
pinned Admin SDK), authenticate with Application Default Credentials, and run a
read-only inventory:

```powershell
npm --prefix functions ci
gcloud auth application-default login
npm run migrate:firestore -- --project gen-lang-client-0636949609
```

You can limit both the rehearsal and apply step with
`--family <exact-family-id>`. Review invalid identities, credential collisions,
the number of eligible families, and every planned document count before apply.

### Apply

Export the exact deployed `CHILD_LOGIN_PEPPER` value into the current shell; do
not generate a different migration-only pepper.

```powershell
$env:CHILD_LOGIN_PEPPER = "same-value-as-the-Functions-secret"
npm run migrate:firestore -- --project gen-lang-client-0636949609 --apply
Remove-Item Env:CHILD_LOGIN_PEPPER
```

The tool:

- first scans existing normalized videos for nonempty `comments`, atomically
  merges them into adult-only `videoNotes/{videoId}`, and removes the public
  field; this runs even when a family's v2 completion marker is already present;
- accepts legacy four-to-six-digit child and parent PINs, but refuses apply when
  it finds a non-empty credential outside that range because it cannot scrub it
  safely;
- writes stable normalized document IDs and creates only missing documents, so a
  failed run is safe to retry without overwriting existing normalized records
  (the notes-privacy pass deliberately updates the existing public/private pair);
- migrates valid child PINs to server-only HMAC lookup documents and
  refuses apply if the pepper is unavailable;
- creates `/users` mappings only after Firebase Auth confirms an active parent's
  UID and normalized email;
- retains `families/{familyId}/data/appData` for rollback but, only after every
  normalized write commits, rewrites the root embedded member array without
  credential fields, deletes root `pin`/`parentPin`, and deletes the legacy
  `families/{familyId}/private/secrets` document;
- writes `schemaVersion: 2` and a completion marker with
  `credentialsScrubbed: true` in that same final batch; and
- prints planned and committed counts.

After apply, repeat the dry run: v2 credential work should be skipped and the
`videoNotes` count should be zero. Inspect sampled video records for absent/empty
comments and matching private notes, run the two-profile acceptance test, and
inspect Security Rules denials/errors before moving to the next family or
deploying the current client/rules.

Run the read-only release gate after migration and again after restrictive rules
are deployed:

```powershell
npm run migrate:firestore -- --project gen-lang-client-0636949609 --check-video-notes
```

CI runs this gate before and after deployment; it never applies a migration. It
fails on public video comments, leftover plaintext credentials, and unsealed
legacy aggregate data. Intentionally retained rollback notes in parent/server-only
documents are counted but allowed. Keep legacy writes quiesced throughout rollout:
a successful point-in-time scan cannot stop an older client from writing later.

## Self-service deletion operations

The owner-only Reset Family Data action calls
`DELETE /api/families/:familyId/content` with the explicit `RESET` sentinel and
a UUID idempotency key that is reused for retries of the same action.
The server removes videos, adult notes, wishes, subscriptions, playback, usage, and private
media in idempotent batches, then restores default controls; members and child
credentials remain. Before deleting anything it transactionally increments the
family `contentGeneration`, raises `contentResetInProgress`, and acquires a
short worker lease. Firestore rules block direct content writes during the
reset and permanently deny legacy `data/appData` client writes; reset replaces
that retained aggregate with empty/default state. Backend playback,
subscription imports, server deletes, media uploads,
and delayed notification/cleanup work recheck the captured generation so work
queued before the reset cannot recreate or mutate post-reset records. A timeout
or `content_reset_incomplete` response is safe to retry with the same request
UUID. A handled failure releases its worker lease for an immediate retry; after
an uncertain timeout, honor `retryAfterSeconds` so a still-running worker cannot
overlap its replacement. The client must not report completion until the server
succeeds.

The owner-only danger zone calls
`DELETE /api/families/:familyId/account` only after the owner types the exact
family name or `DELETE`. It intentionally refuses whole-family deletion while
another active adult member exists. Remove that adult from the family first;
their independent Firebase Auth account is preserved.

Deletion quarantines the family through `deletionPending` before removing any
entry point. The implementation enumerates each supported family subcollection,
global credential/invitation/token record, and `families/{familyId}/media/`
object with hard caps and bounded batches. A cap conflict leaves the family
quarantined and the retry marker intact for support-assisted cleanup. Child Auth
users are removed during cleanup and the owner's Auth user is removed only after
family content and mappings are gone. Do not manually clear
`accountDeletionRequests/{ownerUid}` while a deletion is incomplete; that marker
is what makes a retry safe if the family root has already been removed.

The marker carries an `expiresAt` field. Enable Firestore TTL for this collection
in addition to the rate-limit TTL policies:

```powershell
gcloud firestore fields ttls update expiresAt --collection-group=accountDeletionRequests --enable-ttl --project=gen-lang-client-0636949609
```

Before production launch, test a completed deletion, an `other_adults_present`
conflict, a forced mid-cleanup retry, removal of child sign-in credentials, FCM
tokens, invitations, and Storage objects, and confirm that no client shows a
success message after a failed response.

## 6. Deployment workflow and order

Use a tagged source commit and deploy staging first. The checked-in
`.github/workflows/deploy.yml` runs the JavaScript, Functions, and Python gates on
pull requests, pushes to `main`, and manual dispatch. The `deploy` job runs only
for `main` after verification and uses the GitHub `production` environment.

Complete the notes-privacy migration in section 5 before allowing this release's
new rules/client deployment. The workflow does not run a production data migration
or take a Firestore backup automatically.

Its release order is:

1. Validate required production variables and any supplied Android fingerprint.
   Generate App Links metadata when that fingerprint is present; otherwise
   preserve the live file or confirm its absence as described in section 3.
2. Exchange GitHub's OIDC token for short-lived Google credentials; no stored
   service-account key is used. Run the read-only migration release check.
3. Build and deploy `execution/` as the authenticated-at-the-application-layer
   `haevn-media` Cloud Run service in `us-central1`, attached to
   `MEDIA_RUNTIME_SERVICE_ACCOUNT`.
4. Apply `execution/storage-cors.json` to `MEDIA_STORAGE_BUCKET`.
5. Build the web bundle with the deployed media URL, public app
   URL, native API base, App Check site key, and public VAPID key. Pull-request
   verification separately syncs Capacitor and assembles a debug-signed APK;
   the deploy job does not create or sign a release APK/AAB.
6. Deploy Firestore indexes/rules, Storage rules, Functions, and Firebase Hosting.
7. Recheck the migration gate, require successful Cloud Run and hosted Functions
   health checks, and verify any generated or preserved App Links file. Health
   checks require HTTP 200 JSON without redirects and the expected HAEVN service
   identity/readiness fields; the media check also requires authentication,
   quotas, storage configuration, and its runtime dependencies. An HTML SPA
   fallback with status 200 fails this check. Repair apex-domain TLS or Hosting
   rewrites when those checks fail; a working `www` page alone is insufficient.

For an authorized manual recovery deployment, reproduce the Cloud Run, CORS, and
App Links generation/preservation steps from the workflow first. If the media service and generated
web assets are already verified, the Firebase portion is:

```powershell
npm ci
npm --prefix functions ci
npm test
npm run build
npm --prefix functions run build
firebase deploy --only firestore:indexes,firestore:rules,storage,functions,hosting --project gen-lang-client-0636949609
```

Then verify `https://gotohaevn.com/api/health`, registration/sign-in, invitation
delivery, exact-name-plus-PIN child login, a complete playback session, an FCM
notification, AI proxying, and a Cloud Storage media upload. Watch Functions/Run
error rate, latency, FCM invalid-token volume, Firestore rule denials, Storage
growth, Gemini spend, Resend bounces, and media job resource use during rollout.

## 7. Android parent and iPad browser release requirements

The target is an Android phone for the parent and the hosted web app in Safari
for children on iPads. Do not create an iOS Capacitor project for this deployment.
The iPad workflow does not require Xcode, an Apple App Store submission, a Firebase
iOS plist, native entitlements, or a native APNs signing key.

### iPad Safari

Open the deployed HTTPS site and use the child name plus PIN that the parent
created. Test with an actual child sign-in, not a parent's preview profile: a
preview keeps the parent authentication token and is not a child security
boundary. Ordinary browser use does not require installation. For optional
push notifications on iPadOS 16.4 or newer, use Safari's Share menu to add HAEVN
to the Home Screen, launch it there, and enable notifications through the app's
button. Web Push does not require Apple Developer Program membership; see
[WebKit's documentation](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).

Before release, use a physical iPad to verify portrait/landscape layout, the
on-screen PIN keyboard, family-tree touch controls, inline video play/pause and
seeking, browser fullscreen behavior, visibility/background pause, screen-time
accounting, logout, and cache clearing. Also check Home Screen notification
delivery separately when push is enabled. WebKit automation is useful regression
coverage but is not a substitute for these device and production-integration
checks.

### Android

The repository includes an Android Capacitor project and implementation for
native push and link routing, but it is not store-ready:

- `android/app/google-services.json` is absent. Download the file for package
  `com.haevn.app` from the intended Firebase Android app, place it locally for the
  native build, and do not commit it or any service-account material.
- The manifest declares Android 13+ `POST_NOTIFICATIONS`, verified HTTPS App Links
  for `gotohaevn.com` and `www.gotohaevn.com`, and the fallback custom scheme
  `haevn://open`. The app consumes cold-start and runtime links through Capacitor
  and only trusts those hosts/scheme before routing invitations or views.
- When `ANDROID_APP_LINK_SHA256_CERT_FINGERPRINT` is supplied, the workflow
  generates `/.well-known/assetlinks.json` for package `com.haevn.app` before the
  Firebase Hosting build. Website releases may omit it: existing valid live
  metadata is preserved, or a confirmed first release proceeds without Android
  App Links. That value must be the SHA-256 certificate fingerprint
  of the key that actually signs the installed release (Play App Signing's app
  signing certificate when applicable), not a debug/upload key by accident.
  Verify the file is served as JSON over HTTPS without a redirect and run Android
  domain-verification/device tests for both hosts.
- `@capacitor/push-notifications` requests native permission, sends the issued
  platform token to the authenticated device endpoint, displays foreground
  notifications, and routes notification actions through `data.link`. Supplying
  `google-services.json`, enabling FCM for the Android app, and testing foreground,
  background, terminated, token rotation, logout, and Android-version behavior on
  signed physical devices remain release gates.
- The checked-in Gradle release build has no signing configuration. Provision and
  protect the keystore/Play signing workflow outside source control, then verify
  that the asset-links fingerprint and installed certificate agree.
- The App Check client/plugin and token forwarding are implemented. Linking Play
  Integrity, registering the release SHA-256 fingerprint, monitoring attestation,
  and enabling enforcement remain operator work, as do privacy declarations,
  data-safety forms, screenshots, and store review metadata.

## 8. Rollback and recovery

Most normalized migration writes are additive, but credential scrubbing is
deliberately not: the final batch removes embedded/root PIN fields and the legacy
private secrets document. The notes-privacy pass also removes comments from
child-readable video documents; do not restore them there during rollback or
redeploy a client that writes adult notes into those public records. The safest
application rollback is to route Firebase
Hosting/Cloud Run traffic to a known-good tagged release and redeploy the matching
Functions and rules from source control. Cloud Run can shift traffic back to a
retained revision. Firebase Hosting releases can be rolled back from the Firebase
console.

Do not run an improvised recursive delete of v2 collections. The legacy app-data
aggregate remains available, but a legacy client that depends on embedded raw
PINs cannot simply be redeployed after the scrub. Restore credential-bearing
documents only from the protected pre-migration export, or reset credentials
through the current backend. A Firestore import restores exported documents but
does not necessarily remove documents created after the export, so treat restore
as an incident procedure, not a one-command schema rollback. Before any cleanup:

1. stop writes or place the app in maintenance mode;
2. export the current database as well as retaining the pre-migration export;
3. identify post-migration videos, playback, wishes, and memberships that would
   be lost by a legacy rollback;
4. rehearse the restore/merge in a separate Firebase project; and
5. have a second operator review exact project and family IDs.

Keep the migration completion marker during ordinary application rollback; it
prevents accidental duplicate operator work. Remove or alter it only as part of a
reviewed data-recovery plan.
