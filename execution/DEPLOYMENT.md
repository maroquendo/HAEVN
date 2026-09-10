# HAEVN media service deployment

**Hostinger migration, September 9, 2026:** the website, Better Auth accounts,
PostgreSQL data and private video service can run on the existing VPS. Follow
[the local migration and release runbook](../docs/hostinger-local-migration.md)
and `compose.local.yml`, `compose.postgres.yml`, `runtime.local.env.example`, and
`nginx-local.conf.template`. A successful preview does not establish that the
main domain has moved; the runbook lists the cutover gates.

**Legacy deployment for rollback, September 6, 2026:** use
[Hostinger operations](../docs/hostinger-operations.md) and
[`deploy/hostinger`](../deploy/hostinger/). The Python service runs on the existing
VPS with `MEDIA_STORAGE_BACKEND=local`, persistent private media, one processing
job at a time, and public origin
`https://haevn-api.srv1306301.hstgr.cloud`. Firebase ID-token and family/video
authorization remain required. Google Cloud billing is disabled; neither Cloud
Run nor Cloud Storage is used by the active deployment. This page does not
establish that the website update has been published.

## Local identity and database backend

The Hostinger migration supports `AUTH_BACKEND=local` together with
`MEDIA_STORAGE_BACKEND=local` and `MEDIA_AUTH_REQUIRED=true`. Configure
`MEDIA_INTERNAL_API_URL=http://api:8080/internal/media` and a dedicated
`MEDIA_INTERNAL_API_SECRET` of at least 32 characters, shared only with the Node
API. Disable Firebase App Check for this backend (`MEDIA_REQUIRE_APP_CHECK=false`).
No Firebase credentials are used in local mode; `AUTH_BACKEND=firebase` remains
available for an explicit rollback while the optional libraries remain installed.

The private Node API verifies bearer sessions, freshly checks family membership
and saved-video assignments, validates content generations, and atomically charges
the existing per-user/per-family processing quotas in PostgreSQL. Python never
performs direct database reads or writes in local mode. Every signed playback and
range request repeats authorization, so previously issued links stop working after
child suspension, unassignment or family reset.

Keep `/internal/` inaccessible at the public reverse proxy. The Python client uses
the Docker service address, authenticates each request with the shared secret,
ignores HTTP proxies and refuses redirects. The health endpoint probes the private
API's actual database readiness; use a 10-second HTTP healthcheck timeout and a
12-second container healthcheck timeout to accommodate its 8-second control call.
An authorization/database outage fails closed and never falls back to an anonymous
session or a per-process quota.

## Historical Cloud Run / Cloud Storage alternative — inactive

The material below documents the earlier cloud-hosted proposal. Its bucket,
Cloud Run, IAM, workflow, same-origin routing, and cloud health expectations are
**not current deployment instructions**. Consult the active runbook for current
storage limits, readiness fields, secret handling, and rollback.

The media service verifies Firebase ID tokens, confirms family and saved-video
access in Firestore, downloads supported video URLs under fixed resource limits,
normalizes them to fast-start H.264/AAC MP4, and stores finished files below
`families/{familyId}/media/` in Firebase/Google Cloud Storage. The object is
durable; playback URLs are short-lived and refreshed from a stable, non-secret
media reference. The checked-in production bucket name is
`gen-lang-client-0636949609.firebasestorage.app`; confirm its physical location
in Google Cloud before choosing a Cloud Run region.

## Local development

Install `ffmpeg`, then run:

```powershell
cd execution
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements.txt
$env:MEDIA_AUTH_REQUIRED = "false"
.venv\Scripts\python server.py
```

The Vite development build uses `http://localhost:9123` only when
`VITE_MEDIA_API_URL` is unset. Local files are written below `execution/media/` and
served from family-scoped routes. Authentication must never be disabled in a
public environment.

To exercise authentication locally, omit `MEDIA_AUTH_REQUIRED=false`, provide
Application Default Credentials (`gcloud auth application-default login`), and set
`FIREBASE_PROJECT_ID`.

## Required production configuration

Set these environment variables on the service; do not put them in the Vite build:

| Variable | Purpose |
| --- | --- |
| `MEDIA_AUTH_REQUIRED=true` | Reject requests without a valid Firebase ID token. |
| `MEDIA_REQUIRE_APP_CHECK=true` | Optionally require a valid Firebase App Check token before verifying the ID token. Defaults to `false`. |
| `FIREBASE_PROJECT_ID` | Firebase/Google Cloud project used to verify membership. |
| `MEDIA_STORAGE_BUCKET` | Firebase Storage bucket receiving durable media. |
| `MEDIA_CORS_ORIGINS` | Comma-separated exact web/native origins. Capacitor 8 Android uses `https://localhost`; production also permits the exact hosted origins. |
| `MEDIA_PUBLIC_BASE_URL` | Public HTTPS service URL; useful for signed local URLs. |
| `MEDIA_SIGNING_SECRET` | Strong random secret for protected local media URLs. Cloud Storage deployments do not normally use it. |
| `MEDIA_EXTRACT_USER_QUOTA_LIMIT` | Metadata extractions allowed per parent in each window (default 60). |
| `MEDIA_EXTRACT_FAMILY_QUOTA_LIMIT` | Metadata extractions allowed per family in each window (default 240). |
| `MEDIA_EXTRACT_QUOTA_WINDOW_SECONDS` | Extraction fixed-window duration (default 3600; minimum 60). |
| `MEDIA_DOWNLOAD_USER_QUOTA_LIMIT` | Download jobs allowed per parent in each window (default 12). |
| `MEDIA_DOWNLOAD_FAMILY_QUOTA_LIMIT` | Download jobs allowed per family in each window (default 48). |
| `MEDIA_DOWNLOAD_QUOTA_WINDOW_SECONDS` | Download fixed-window duration (default 86400; minimum 60). |

Optional limits include `MEDIA_MAX_DURATION_SECONDS` (default 7200),
`MEDIA_MAX_FILE_BYTES` (default 524288000), `MEDIA_MAX_CONCURRENT_JOBS` (default 2),
`MEDIA_EXTRACT_TIMEOUT_SECONDS` (default 45), and
`MEDIA_DOWNLOAD_TIMEOUT_SECONDS` (default 900). Authenticated deployments delete
the ephemeral local copy after cloud upload by default; set
`MEDIA_KEEP_LOCAL_CACHE=true` only when the service has a persistent, size-managed
local volume.

Transcoding temporarily needs both the provider file and the normalized output.
Size memory/ephemeral storage for at least
`2 × MEDIA_MAX_FILE_BYTES × MEDIA_MAX_CONCURRENT_JOBS`, plus application and
ffmpeg headroom. The example below uses 4 GiB for two 500 MiB jobs.

`MEDIA_SIGNED_URL_TTL_SECONDS` controls Cloud Storage playback URL lifetime
(default 3600 seconds). Keep it short; the app refreshes URLs when playback opens
and again if a range request encounters an expired URL.

When authentication is enabled, `/extract` and `/download` atomically consume
both a per-parent and a per-family quota in Firestore's server-only
`apiRateLimits` collection before invoking yt-dlp. A valid authorized attempt is
charged even if the provider or later processing fails, preventing expensive
failure paths from becoming unlimited. URL parsing, playback URL refresh,
streaming, and health probes are not charged. Exhausted windows return 429 with
`Retry-After`; Firestore or transaction failures return 503 and no media process
starts. Invalid quota environment values fail service startup rather than
silently disabling enforcement. Enabling Firestore TTL on field `expiresAt` for
the `apiRateLimits` collection group is recommended for inactive records, but
correctness does not depend on prompt TTL cleanup.

## Family reset generation precondition

Authenticated calls to `/api/haevn/extract`, `/api/haevn/download`, and
`/api/haevn/media-url` must include the non-negative integer
`contentGeneration` captured from the active family session. A legacy family
without the root field is generation `0`. The service returns 409 without doing
or returning new private media work when the value is missing or differs from
`families/{familyId}.contentGeneration`, or while `contentResetInProgress` or
`deletionPending` is true. Auth-disabled local development may omit the field.

Extraction rechecks the family after provider metadata completes. Download jobs
recheck before upload, after upload, and immediately before returning. Uploaded
objects record `contentGeneration` in private Cloud Storage metadata; if the
post-upload check fails, the service deletes only the exact object generation it
just wrote, so it cannot delete a newer concurrent writer's object. Playback URL
refresh also rechecks before returning the signed URL and refuses a stored
object from another generation. Successful responses echo `contentGeneration`.
Playback/usage mutations are owned by the Functions API and must enforce the
same generation precondition in their Firestore transaction.

The runtime service account needs permission to read `families` in Firestore and
the relevant member/video records, and to create/read/update objects in the
configured Storage bucket. Scope bucket IAM to that bucket rather than the whole
project when practical. To create V4 signed URLs from a keyless Cloud Run
identity, grant that identity permission to sign as itself (normally
`roles/iam.serviceAccountTokenCreator` on the service account). It does not need
a JSON service-account key; use the workload's attached service account.

Enable `MEDIA_REQUIRE_APP_CHECK=true` only after the production web and native
apps have registered App Check providers. The frontend sends the token in
`X-Firebase-AppCheck`; missing, expired, or invalid tokens then receive 401 before
the Firebase ID token is accepted. Local development can leave enforcement off,
or use a Firebase App Check debug token registered for that development app.

Apply the checked-in bucket CORS policy so the PWA can place an authorized video
in its bounded IndexedDB offline cache:

```bash
gcloud storage buckets update gs://BUCKET --cors-file=storage-cors.json
```

The policy grants only `GET`/`HEAD` from HAEVN's production, local development,
and Capacitor app origins; it does not make objects public and does not grant
bucket IAM. Reapply it whenever the allowed production/native origins change.

The production workflow reads `MEDIA_STORAGE_BUCKET` and
`MEDIA_RUNTIME_SERVICE_ACCOUNT` from the GitHub `production` environment,
deploys this service with Firebase authentication required, and applies the same
CORS file. Its deploy identity uses Workload Identity Federation and must be able
to deploy Cloud Run, act as the runtime service account, and update this bucket's
CORS metadata.

## Cloud Run example

Run the following from the `execution` directory after selecting the correct
Google Cloud project. Substitute the service account and bucket for the deployed
environment.

```bash
gcloud builds submit --tag us-central1-docker.pkg.dev/PROJECT/haevn/media-service:VERSION .
gcloud run deploy haevn-media \
  --image us-central1-docker.pkg.dev/PROJECT/haevn/media-service:VERSION \
  --region us-central1 \
  --service-account haevn-media@PROJECT.iam.gserviceaccount.com \
  --allow-unauthenticated \
  --concurrency 4 \
  --cpu 2 \
  --memory 4Gi \
  --timeout 1500 \
  --set-env-vars "^@^MEDIA_AUTH_REQUIRED=true@MEDIA_REQUIRE_APP_CHECK=true@FIREBASE_PROJECT_ID=PROJECT@MEDIA_STORAGE_BUCKET=BUCKET@MEDIA_CORS_ORIGINS=https://gotohaevn.com,https://www.gotohaevn.com,https://localhost"
```

Cloud Run IAM authentication and Firebase authentication are separate. A browser
cannot normally mint a Google-signed Cloud Run identity token, so the example
allows requests through Cloud Run ingress while every application operation stays
protected by this service's Firebase token checks. Alternatively, put an
authenticated gateway that understands Firebase tokens in front of it. Do not
remove the Firebase checks.

Set the frontend build variable to the resulting HTTPS base URL:

```text
VITE_MEDIA_API_URL=https://haevn-media-....run.app
VITE_NATIVE_MEDIA_API_URL=https://haevn-media-....run.app
VITE_NATIVE_API_BASE_URL=https://gotohaevn.com
VITE_APP_BASE_URL=https://gotohaevn.com
```

When `VITE_MEDIA_API_URL` is omitted in production, the app uses same-origin
`/api/haevn/*` routes and the hosting layer must proxy those routes to this service.
Set the direct Cloud Run URL for production download jobs when the hosting proxy's
request timeout is shorter than the media-processing limit.

Cloud Run is deployed with `--allow-unauthenticated` at the infrastructure layer
so browsers and Capacitor can reach it; this is intentional only while
`MEDIA_AUTH_REQUIRED=true` remains enforced by the service. CORS is not an
authorization boundary, and direct non-browser callers still need a valid
Firebase ID token and family/video access.

## Verification

1. `GET /api/haevn/health` should report `ytDlpAvailable: true`,
   `authenticationRequired: true`, `appCheckRequired: true`, and
   `durableMediaQuotasRequired: true`, `firebaseFirestoreAvailable: true`, and
   `cloudStorageConfigured: true`. Health remains public so Cloud Run can probe it.
2. A request without `Authorization: Bearer <Firebase ID token>` should return 401.
3. When App Check enforcement is enabled, a missing or invalid
   `X-Firebase-AppCheck` token should return 401 without verifying the ID token.
4. A signed-in non-member requesting another family's ID should return 403.
5. A successful download should return `storage: "firebase"`, a stable
   `mediaReference`, and a short-lived `videoUrl` with `videoUrlExpiresAt`.
6. `POST /api/haevn/media-url` must require
   `{media_reference, video_id, contentGeneration}` and deny a child when that
   saved video's `recipientIds` does not include their child ID.
7. Repeated valid `/extract` and `/download` calls should return 429 with
   `Retry-After` at their configured limits; `/media-url` and `/media/*` must not
   consume those counters.
8. Start a download at generation `N`, then set `contentResetInProgress: true`
   or advance the family to `N + 1`; the job must return 409 and any object it
   just uploaded must be deleted with an object-generation precondition.

## Revoke legacy permanent links

Earlier builds wrote permanent `firebaseStorageDownloadTokens` metadata. Inspect
and then revoke those links after deploying URL refresh support:

```bash
python revoke_legacy_media_tokens.py --bucket BUCKET
python revoke_legacy_media_tokens.py --bucket BUCKET --apply
```

The script only removes token metadata from path-safe HAEVN MP4 objects; it never
deletes media. The service also removes a legacy token automatically whenever it
touches an existing object.
