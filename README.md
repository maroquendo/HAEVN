# HAEVN

The current code supports the website, accounts, database and private media on
the existing Hostinger VPS. See [the local release runbook](docs/hostinger-local-migration.md)
and [backup and recovery](deploy/hostinger/BACKUP.md). CI tests and packages releases;
publishing is a separate verified Hostinger operation. Google billing is not
required by this runtime. Cross-device push and outgoing account emails require
their own configured delivery services.

HAEVN is a family video-sharing app with parent-managed child profiles. A parent
must create the profile before it can be used. The backend issues a child session
only when the supplied name (trimmed, internal whitespace collapsed, and matched
case-insensitively) and PIN produce the same server-only credential lookup as the
parent-created profile. New profiles receive a six-digit PIN; migrated legacy
profiles may retain a four-to-six-digit PIN.

## Android parent, iPad browser

The intended setup is an Android phone for the parent and the hosted website in
Safari on each child's iPad. There is no native Apple app to build or submit.
Open the website and sign in with the child name and PIN the parent created;
parent preview mode is only a UI preview, not a separate child-authenticated
session.

Adding the website to the iPad Home Screen is optional for ordinary use. Web Push
on iPadOS 16.4 or newer requires a Home Screen web app and permission requested
from a user action; it does not require Apple Developer Program membership.
See [WebKit's Web Push guidance](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).

Strict Privacy defaults to enabled for new/default controls. It requires a
successfully processed private MP4 and does not fall back to an external provider
player when processing or playback fails. Keep it enabled to avoid provider
comments, links, and recommendations; existing families that explicitly disabled
it retain that choice. Children cannot post family comments. Adult notes are
stored separately from child-readable video records.

## Where data lives

The production data plane is Firebase project `gen-lang-client-0636949609`:

- Cloud Firestore stores families, members, videos, wishes, subscriptions,
  playback, usage, settings, invitations, and device registrations. Adult-only
  notes live at `families/{familyId}/videoNotes/{videoId}`. Family
  records live below `families/{familyId}`; child login lookups, invitations,
  rate limits, and notification-token ownership are backend-only global records.
- Firebase Authentication stores adult accounts and accepts backend-issued
  custom tokens for child sessions.
- Cloud Storage bucket `gen-lang-client-0636949609.firebasestorage.app` stores
  downloaded media below `families/{familyId}/media/`.
- Cloud Functions exposes authenticated application routes plus narrowly scoped
  public health, invitation-inspection, and child-session exchanges, and sends
  FCM events.
- Cloud Run hosts the bounded media download/transcode service.

Firestore's physical region is a deployed-resource setting and **cannot be
determined from this repository's configuration**. Confirm it in the Firebase
console before deploying another environment. Browser IndexedDB/local storage is
only a cache or preference store, not the authoritative family database.

## Local development

Prerequisites: Node.js 22 or newer, Java 21 for the Capacitor Android project, Firebase CLI, Python
3.12, and `ffmpeg` for the media service.

```powershell
npm ci
npm --prefix functions ci
npm test
npm run build
npm --prefix functions run build
firebase emulators:start --only auth,functions,firestore,hosting,storage
```

Run Vite separately with `npm run dev`. The media service has its own setup in
[`execution/DEPLOYMENT.md`](execution/DEPLOYMENT.md). Gemini and email credentials
belong in backend secrets, never in `.env.local` or a `VITE_*` variable.

## Legacy data migration

The migration is read-only unless `--apply` is explicitly supplied:

```powershell
npm run migrate:firestore -- --project gen-lang-client-0636949609
$env:CHILD_LOGIN_PEPPER = "the-same-secret-used-by-functions"
npm run migrate:firestore -- --project gen-lang-client-0636949609 --apply
```

Take a Firestore export first and review the dry-run counts. The migration
accepts legacy four-to-six-digit child and parent PINs. It is safe to retry and
writes its completion marker only after normalized writes succeed. At that final
step it scrubs embedded PIN fields, rewrites the embedded member list without
credential fields, and deletes `families/{familyId}/private/secrets`; other
legacy application data is retained for rollback.

Before deploying the current rules and client, also run this migration on
families already migrated to schema version 2. It transactionally moves nonempty
legacy `videos/{videoId}.comments` into adult-only `videoNotes/{videoId}` and
removes that field from the child-readable video. This privacy pass runs before
the completed-v2 skip check. A new client hiding the notes is not sufficient to
protect old database records. Review the dry run, apply after backup, and repeat
the dry run to confirm no note moves remain.

Family owners also have a server-enforced self-service deletion flow in the
Settings danger zone. It requires an exact typed confirmation, rejects deletion
while another active adult remains, quarantines the family, removes child Auth
accounts and all known family data/media with capped batches, and deletes the
owner Auth account only after cleanup succeeds.

The owner-only Reset Family Data action is also server-orchestrated and safe to
retry: it removes content, history, subscriptions, and stored media while
retaining family identities and child credentials. A reset advances a monotonic
family `contentGeneration` before cleanup. Firestore rules and backend
transactions reject old-generation writes, deletes, playback queues,
subscription refreshes, and delayed notification work so an offline client
cannot recreate the content that was just removed.

## Production operations

See [`docs/production-readiness.md`](docs/production-readiness.md) for provider
setup, secrets, deployment order, verification, physical-device gates, migration, and
rollback. API request/response contracts are in
[`docs/backend-api-contract.md`](docs/backend-api-contract.md).

The latest local audit results and remaining real-device/release checks are in
[`docs/audit-2026-09-05.md`](docs/audit-2026-09-05.md).
