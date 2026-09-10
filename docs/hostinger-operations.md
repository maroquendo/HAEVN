# HAEVN Hostinger operations

This page records the legacy deployment from September 6, 2026. For the local
PostgreSQL/Better Auth runtime and current release process, follow
[Hostinger local migration](hostinger-local-migration.md). The historical status
below does not describe the current domain certificate or prove a later cutover.

At that checkpoint, HAEVN used the
existing Hostinger VPS for the API and private video processing, with free-plan
Firebase Hosting, Authentication, and Firestore. The updated website is live at
`https://www.gotohaevn.com` and the Firebase default hostname. The apex
`https://gotohaevn.com` still has an unresolved Firebase certificate: DNS was
corrected, but Firebase continues to report stale conflict/expired-certificate
state. Do not bypass certificate validation or call the apex repaired yet.

Backend HTTPS readiness was verified on September 6: Node `/api/ready` returned
`{"ok":true,"service":"haevn-api"}`, and media health confirmed authenticated
local storage was configured. The first deployed backend source is
`/opt/haevn/releases/20260906-hostinger-01`, running containers `haevn-api-1` and
`haevn-media-1`. Firestore rules and indexes were submitted; composite indexes
were still building at this checkpoint. Application smoke checks and website
publication were still pending.

## Services and data

| Component | Active configuration |
| --- | --- |
| Website and public app links | `https://gotohaevn.com`, Firebase Hosting site `gen-lang-client-0636949609` |
| API and private media origin | `https://haevn-api.srv1306301.hstgr.cloud` |
| Hostinger project | Docker Compose project `haevn`; isolated API and media containers |
| Node API | `/api/*`, Nginx to `127.0.0.1:3101`, then container port `8080` |
| Python media service | `/api/haevn/*` and `/media/*`, Nginx to `127.0.0.1:9123`, then container port `8080` |
| Firebase project | `gen-lang-client-0636949609` (number `525364614633`) |
| Firestore | Default database, created September 6, 2026 in `us-central1`; resource reports `freeTier: true` |
| Google Cloud billing | Disabled; no billing account attached for this release |

The Hostinger hostname resolves independently of Namecheap. `api.gotohaevn.com`
is not the production backend address. Web and native builds use the same
Hostinger origin for `VITE_API_BASE_URL`, `VITE_MEDIA_API_URL`,
`VITE_NATIVE_API_BASE_URL`, and `VITE_NATIVE_MEDIA_API_URL`. Public invitation and
app links still use `VITE_APP_BASE_URL=https://gotohaevn.com`.

Firestore remains the authoritative family database, including membership,
video references, child credentials, playback progress, and quotas. Media uses
`MEDIA_STORAGE_BACKEND=local` on the VPS. Firebase Functions, Cloud Run, Cloud
Storage, Cloud Scheduler, and managed Firestore TTL are not part of this release.
The existing VPS subscription, domain renewal, and Firebase free quotas still
apply; reuse does not make the server or unlimited storage free.

Firebase Hosting serves the static bundle only. Its only app rewrite is the exact
root `/`; invitations, notification views, and shares use root query parameters.
`/api` and `/media`, including their subpaths, return 404 on the website origin.
The homepage and service worker use `no-cache, no-store, must-revalidate`; hashed
assets remain immutable. A negative wildcard that worked in the local emulator
did not exclude routes on actual Hosting, so do not restore that configuration.
The client's direct backend requests retain Firebase authorization headers, and
the Hosting CSP permits the Hostinger origin. API and media responses remain
excluded from the service worker's static cache.

## Runtime files and limits

The checked-in configuration is in [`deploy/hostinger`](../deploy/hostinger/).
`compose.yml` binds backend ports only to loopback. Host Nginx provides TLS and
routes to those ports; it never serves the private media directory as static
files. The HTTP-only Nginx template is for certificate bootstrap and returns 503
outside the ACME challenge path. The TLS configuration redirects HTTP to HTTPS,
uses the matching Let's Encrypt certificate directory, and disables routine
access logging so signed media query strings are not retained in access logs.

| Resource | Configured limit |
| --- | --- |
| API memory / CPU | 768 MiB / 0.5 CPU |
| Media memory / CPU | 2 GiB / 1 CPU |
| Combined container memory | 2.75 GiB |
| Active media jobs / ffmpeg threads | 1 / 1 |
| One output file | 200 MiB (`209715200` bytes) |
| One video's duration | 30 minutes (`1800` seconds) |
| Total local media | 20 GiB |
| Local media per family | 5 GiB |
| Minimum free filesystem space | 5 GiB |
| Container log retention | Three 10 MB log files per container |

These are protective limits, not reserved extra capacity. Existing VPS workloads
share the host. Review Docker health, disk use, and media refusals before raising
limits. A successful request must also satisfy Firestore's per-parent and
per-family media quotas.

Persistent host paths are independent of release images:

| Host path | Container use |
| --- | --- |
| `/opt/haevn/shared/media` | `/data/media` in both services: private files, immutable object metadata, and storage coordination |
| `/opt/haevn/shared/state` | `/data/state` in the API: durable background checkpoint and pending work |
| `/opt/haevn/shared/secrets/runtime.env` | Docker environment file; host mode `0600` |
| `/opt/haevn/shared/secrets/firebase-admin.json` | Read-only bind at `/run/secrets/firebase-admin.json` in both services |

Both application containers run as UID/GID `10001`. Restore media and state with
write access for that identity, and make the credential file readable by it
through the read-only mount. Root filesystems are read-only, temporary directories
are bounded tmpfs mounts, Linux capabilities are dropped, and privilege
escalation is disabled. The containers restart unless explicitly stopped.

The VPS uses the dedicated service account
`haevn-hostinger@gen-lang-client-0636949609.iam.gserviceaccount.com`, with
`roles/datastore.user`, `roles/firebaseauth.admin`, `roles/firebasecloudmessaging.admin`,
and `roles/serviceusage.serviceUsageConsumer`. Its private credential file is the
read-only host mount above; it is separate from GitHub's keyless deploy identity.
`FIREBASE_ADMIN_KEY_FILE` points to that mount in the Node service so Firebase
custom child tokens are signed locally. The keyless cloud fallback remains
available when this setting is absent. A temporary self-scoped IAM signing role
used during diagnosis was removed after local signing was verified.

`runtime.env.example` documents names and non-secret defaults. The actual runtime
file and Firebase credential JSON stay outside source and image layers.
`init-runtime.py` creates the runtime environment only when absent, uses exclusive
creation, and refuses to replace existing secrets. Retain `CHILD_LOGIN_PEPPER`
across releases and restores: changing it invalidates existing child login
lookups. Retain `MEDIA_SIGNING_SECRET` as well; rotating it invalidates previously
issued local playback URLs. Neither value belongs in GitHub variables, browser
build variables, logs, or this document.

Back up media, metadata, background state, and secrets securely outside the VPS,
with compatible Firestore recovery data. Preserve ownership and a consistent
snapshot while writers are paused. Container recreation and retained Docker
images are not backups of these mounted data directories. A backup schedule and
restore exercise must be established separately; none is implied by this runbook.

## Readiness and private playback

Use HTTPS requests that require HTTP 200 JSON and do not follow redirects:

```text
https://haevn-api.srv1306301.hstgr.cloud/api/ready
https://haevn-api.srv1306301.hstgr.cloud/api/haevn/health
```

Node `/api/ready` checks that its Firestore read succeeds and background listeners
are initialized and healthy. Firestore success is cached for 30 seconds. It
returns 503 during shutdown or worker failure. `/api/health` is only the basic
process identity response (`service: "haevn-api"`, `ok: true`); use readiness for
operational decisions and the Docker healthcheck.

Media health must report `status: "ok"`, `service: "haevn-media-server"`,
`authenticationRequired: true`, `durableMediaQuotasRequired: true`,
`ytDlpAvailable: true`, `ffmpegAvailable: true`, `firebaseAdminAvailable: true`,
`firebaseFirestoreAvailable: true`, `storageBackend: "local"`, and
`localStorageConfigured: true`. `cloudStorageConfigured: false` is expected.

Downloads and metadata requests require Firebase authentication and current
family access. Saved videos contain a stable `mediaReference`, not the preparing
parent's signed playback URL. The player exchanges a reference and saved video ID
for a short-lived URL authorized for its current viewer. Local streaming verifies
the signed principal, current family access, recipient and credential status,
family content generation, and immutable object generation. A fresh saved parent
URL is never used as fallback when a child is denied. The separate offline cache
remains scoped to the current family, viewer, and content generation.

After an application release, verify actual parent and child sign-in, save and
reload behavior, permitted private playback, recipient denial, and family reset
in addition to health responses. Health alone does not prove these flows.

## Background work on the VPS

One Node API process owns the background worker. Do not scale API replicas without
adding coordinated worker ownership. It watches `videos`, `wishes`, and
`subscriptions` collection groups, bounded to 2,000 documents per group. Crossing
the bound fails readiness instead of treating a partial snapshot as complete.
The snapshot queue is limited to 100 work items; the durable pending outbox is
limited to 10,000 events and the checkpoint to 32 MiB.

The worker saves checkpoints and pending work atomically in
`/data/state/background.json`. Its first complete snapshot establishes a baseline;
later restarts compare against retained state and detect changes during downtime.
It dispatches at most 25 due events per tick, with failed events retained and
retried with increasing delays. Notification delivery is retryable and may
duplicate around a process failure; it is not an exactly-once guarantee.

Hourly maintenance runs invitation expiry cleanup, subscription refresh, expired
rate-limit cleanup, and bounded orphaned-media cleanup. Subscription refresh walks
a persisted cursor over at most 10 candidates per run and refreshes entries at
least six hours old. Expired rate-limit deletion is limited to 100 documents per
collection per pass and rechecks within transactions. Orphan cleanup examines a
bounded family directory and deletes at most 50 unreferenced objects older than
24 hours. Persistent cursors and hourly attempt timestamps prevent restarts from
causing repeated full scans. This replaces paid scheduled functions and TTL
housekeeping for the current small deployment.

## Releases and rollback

Backend releases use separate source directories and versioned image names
`haevn-api:${HAEVN_RELEASE}` and `haevn-media:${HAEVN_RELEASE}`. Assign each release
a unique identifier, record its source commit and resulting Docker image IDs,
and do not rebuild or overwrite a tag already used for a release. Docker tags
are mutable by default; this retention policy is what makes rollback reproducible.

The verified backend release is `20260906-hostinger-04` at
`/opt/haevn/releases/20260906-hostinger-04`. `/opt/haevn/current` points there.
The API image is `sha256:4eaf27174d31670b658b3666d37ef8099ed0722d29ffb799709cca782db298c0`;
the media image is `sha256:17a35dab5de631da306306aba8c3b77f2200685455d2c392d8e2fbcf9d87a0e1`.
The earlier `01` and `02` candidates lacked working child-token signing and are
not suitable rollback targets. Keep secrets and persistent data independent of
all release directories.

Build and validate a candidate without touching the existing shared directories.
Use its own Compose file and `HAEVN_RELEASE` when starting the `haevn` project.
Verify both container healthchecks and public readiness before publishing the
compatible website. Keep the previous source directory and both previous image
IDs until the new release has passed application checks.

To roll back, select the retained previous source directory and release value,
confirm its image IDs match the release record, and recreate the same Compose
project with those existing images (`docker compose up -d --no-build`). Keep the
shared media, state, and secrets mounts. Recheck readiness and compatibility with
the hosted website and Firestore rules. Never use `down -v`, delete shared data,
or regenerate the login pepper as part of a code rollback. A code rollback does
not reverse database mutations; those require a separately reviewed restore.

The GitHub workflow verifies pull requests and pushes to `main`. Publishing is
manual: dispatch `deploy.yml` on `main` with `deploy_static=true`. It reruns the
verification job, checks production identity configuration, preserves or generates
real Android App Links metadata, checks Firestore privacy/credential migration
readiness, requires healthy Hostinger services, builds the website, and deploys
only Firebase Hosting plus Firestore rules and indexes. It then compares the
hosted index and service worker with the release files and verifies that website
`/api` and `/media` paths return 404. It neither builds nor deploys VPS containers.

The `production` GitHub environment allows only `main` and contains these public
identity references:

| Variable | Value |
| --- | --- |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | `projects/525364614633/locations/global/workloadIdentityPools/haevn-github/providers/github` |
| `GCP_DEPLOY_SERVICE_ACCOUNT` | `haevn-deploy@gen-lang-client-0636949609.iam.gserviceaccount.com` |

Workload Identity Federation uses GitHub's OIDC issuer and accepts only repository
ID `1084033539`, owner ID `200554394`, ref `refs/heads/main`, and subject
`repo:maroquendo/HAEVN:environment:production`. The repository principal can assume
the deploy service account using `roles/iam.workloadIdentityUser`; no long-lived
GitHub service-account key is used. Always pass
`--project gen-lang-client-0636949609` to Google Cloud operator commands rather
than relying on a machine's default project.

## Providers still requiring setup

App Check providers, the web-push VAPID key, and Resend email delivery are not
configured for this release. `REQUIRE_APP_CHECK=false` and
`MEDIA_REQUIRE_APP_CHECK=false` remain explicit; Firebase authentication and
family authorization are still required. Register web/native App Check providers
and release compatible clients before enabling enforcement. Configure the public
VAPID build key before expecting browser push, and configure Resend plus a
verified sending identity before expecting invitation emails.

AI credentials belong only in backend `GEMINI_API_KEY`. A local
`VITE_GEMINI_API_KEY` was privately compared against all production build files on
September 6: it was configured locally and was not present in the bundle. Repeat
that check after changes that could expose server credentials. Provider setup and
real email, push, App Check, and AI behavior need their own verification; a static
website deployment does not establish them.

## Verified release record — September 6, 2026

- Firebase Hosting version `58afc97e4f832fed`, released at `15:34:28 UTC`.
- Main application asset: `/assets/index-6KdVGl4m.js`.
- Both `www.gotohaevn.com` and the Firebase default hostname serve exactly the
  local release index, service worker, and preserved empty App Links statement
  array. Root invite/view queries work; website API/media paths return 404.
- Actual homepage responses have the expected no-store policy. Authenticated
  requests from the `www` origin pass the backend CORS preflight.
- The live disposable-family smoke test passed parent bootstrap and PIN,
  child PIN/custom-token login, child write restrictions, private signed byte
  ranges, immediate unassignment/suspension denial, generation fencing, and
  family reset deleting the old media file, sidecar, and saved video.
- All disposable family/Auth records were cleaned up. No real provider
  downloads, email, or push messages were sent by the smoke test.
- All six Firestore composite indexes are ready. The read-only migration gate
  found no existing families or migration blockers before release.
- Runtime secrets were backed up to a restricted local deployment directory
  outside the repository and OneDrive. No automated media/database backup or
  restore exercise is claimed.
- Existing Hostinger applications remained running and healthy. Google billing
  was verified disabled after deployment.

The manual GitHub release workflow also verifies the apex hostname. Its final
domain checks require the outstanding Firebase certificate issue to be resolved.
