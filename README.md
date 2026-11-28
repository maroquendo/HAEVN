# HAEVN

HAEVN is a private family video-sharing app with parent-managed child profiles.
Parents curate videos; the backend downloads and transcodes them into private
MP4 files so children never see provider comments, links, or recommendations.

| Who | Device | How |
| --- | --- | --- |
| Parent | Android phone | Capacitor app (`android/`) or the website |
| Child | iPad | The website in Safari (no native Apple app) |

> **Release status (November 2026):** the PostgreSQL/Better Auth release runs as
> a preview at `https://haevn-preview.srv1306301.hstgr.cloud`. `gotohaevn.com`
> still serves the September 6 Firebase-backed release until the domain cutover
> in [the Hostinger runbook](docs/hostinger-local-migration.md) is completed.
> Run `python execution/cutover_preflight.py --help` for the go/no-go checks.

## Product rules

- A parent must create a child profile before it can be used. The backend issues
  a child session only when the supplied name (trimmed, internal whitespace
  collapsed, matched case-insensitively) and PIN match the parent-created
  profile. New profiles receive a six-digit PIN; migrated legacy profiles may
  keep a four-to-six-digit PIN. Parent **Child View** is a PIN-gated UI preview,
  not a child-authenticated session.
- **Strict Privacy** is on by default. It requires a successfully processed
  private MP4 and never falls back to a provider player. Families that
  explicitly disabled it keep that choice.
- Children cannot post family comments. Adult notes are stored separately from
  child-readable video records.
- Adding the website to the iPad Home Screen is optional. Web Push on iPadOS
  16.4+ needs a Home Screen web app and a user-initiated permission request; see
  [WebKit's Web Push guidance](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).

## Architecture (Hostinger VPS)

Everything runs on the existing Hostinger VPS; no Google Cloud billing is
required. Google remains an optional sign-in provider.

| Component | Location |
| --- | --- |
| Website | Static Vite build served by host Nginx from `/opt/haevn/web/<release>` |
| API (`functions/`) | Node/Express container `haevn-api:<release>`, localhost port 3102, `/api/*` |
| Accounts | Better Auth inside the API (email/password, optional Google) |
| Database | PostgreSQL container `haevn-postgres-local`, volume `haevn_postgres_local` |
| Media service (`execution/`) | Python container `haevn-media:<release>`, localhost port 9124, `/api/haevn/*` and `/media/*` |
| Private media and worker state | `/opt/haevn/shared/local-media`, `/opt/haevn/shared/local-state` |
| Secrets | `/opt/haevn/shared/local-secrets/runtime.env` (root, mode 0600) |
| Backups | `execution/backup_local.py` via `haevn-backup.timer`, see [BACKUP.md](deploy/hostinger/BACKUP.md) |

Configuration: [`compose.postgres.yml`](deploy/hostinger/compose.postgres.yml),
[`compose.local.yml`](deploy/hostinger/compose.local.yml),
[`nginx-local.conf.template`](deploy/hostinger/nginx-local.conf.template) and
[`runtime.local.env.example`](deploy/hostinger/runtime.local.env.example).
The files without `local` in their name (`compose.yml`, `nginx.conf`,
`nginx-http.conf`, `runtime.env.example`) belong to the Firebase-backed
rollback deployment only.

Browser IndexedDB/local storage is only a cache or preference store, never the
authoritative family database.

### Legacy Firebase deployment (rollback only)

Until cutover, `gotohaevn.com` uses Firebase Hosting, Firebase Authentication and
Firestore in project `gen-lang-client-0636949609` (`us-central1`, free tier,
billing disabled), with the API at `https://haevn-api.srv1306301.hstgr.cloud`.
See [hostinger-operations.md](docs/hostinger-operations.md). Do not delete that
project, its credentials, or its data until the new deployment has accepted
real writes and a rollback window has passed.

## Local development

Prerequisites: Node.js 22.12+ (below 23), Python 3.12, `ffmpeg`, and Java 21
plus the Android SDK for the Capacitor project. PostgreSQL is needed only for the
backend integration suites.

```powershell
npm ci
npm --prefix functions ci
python -m pip install -r execution/requirements.txt

npm test                                   # frontend unit/component tests
npx tsc --noEmit                           # frontend types
npm --prefix functions test                # backend tests
npm --prefix functions run build           # backend TypeScript build
python -B -m unittest discover -s execution -p "test_*.py"
npm run build                              # production website
npm run test:browser                       # Chromium + WebKit flows (npx playwright install chromium webkit)
```

The four PostgreSQL integration suites run when `HAEVN_TEST_DATABASE_URL`,
`HAEVN_AUTH_TEST_DATABASE_URL`, `HAEVN_DATA_TEST_DATABASE_URL` and
`HAEVN_MEDIA_TEST_DATABASE_URL` point at disposable databases (CI provides
them). Run Vite with `npm run dev`.

**Credentials never use a `VITE_` prefix.** Every `VITE_*` value can be compiled
into the public website; the Vite config refuses to start when a server-only
credential (Gemini, Resend, secrets, peppers) uses that prefix. Put
`GEMINI_API_KEY`, `RESEND_API_KEY` and similar values in the server
`runtime.env`.

## Release process

CI ([`deploy.yml`](.github/workflows/deploy.yml)) verifies the frontend, backend,
Python service, Android build and browser flows, then packages a source archive,
website archive and SHA-256 manifest. It holds no server credentials and does
not publish. Publishing follows the
[Hostinger local migration runbook](docs/hostinger-local-migration.md): new
immutable release directories and image tags, readiness and smoke checks on the
preview, then an Nginx switch. A green CI run or a Git push alone does not change
the live website.

## Family data operations

Family owners have a server-enforced self-service deletion flow in the Settings
danger zone. It requires an exact typed confirmation, rejects deletion while
another active adult remains, quarantines the family, removes child accounts and
all known family data/media in capped batches, and deletes the owner account only
after cleanup succeeds.

The owner-only **Reset Family Data** action removes content, history,
subscriptions and stored media while keeping family identities and child
credentials. It advances a monotonic family `contentGeneration` first, so stale
offline clients and delayed work cannot recreate removed content.

## Further documentation

- [Hostinger local migration and release runbook](docs/hostinger-local-migration.md) (current)
- [Backup and restore](deploy/hostinger/BACKUP.md)
- [Backend API contract](docs/backend-api-contract.md)
- [Media service deployment](execution/DEPLOYMENT.md)
- [September 5 audit](docs/audit-2026-09-05.md)
- [Legacy Firebase operations](docs/hostinger-operations.md) and
  [production readiness (historical design)](docs/production-readiness.md)
