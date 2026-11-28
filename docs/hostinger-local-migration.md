# HAEVN on the existing Hostinger VPS

This release moves the website, accounts, family data and private video service
onto Hostinger. PostgreSQL replaces Firestore and Better Auth replaces the
Firebase authentication runtime. Google remains an optional sign-in provider;
the core app does not require a Google billing account. Existing VPS and domain
renewals remain payable. Optional AI and email providers retain their own limits.

## Release layout

- Immutable source: `/opt/haevn/releases/<release>`.
- Immutable website: `/opt/haevn/web/<release>`.
- Private configuration: `/opt/haevn/shared/local-secrets`, root-owned, mode 0700;
  populated environment files are mode 0600 and never included in source archives.
- Durable database: `haevn_postgres_local` Docker volume; network `haevn_local`,
  alias `postgres`, with administration bound only to `127.0.0.1:55433`.
- Durable files: `/opt/haevn/shared/local-media` and `local-state`, owned by UID
  10001, mode 0700. Containers run without root privileges and use read-only roots.
- API and media listen on localhost ports 3102 and 9124. Only Nginx exposes them.
  `/internal/` must return 404 externally.

Use `deploy/hostinger/compose.postgres.yml` for the database and
`compose.local.yml` for the application. The existing `compose.yml`, `nginx.conf`,
`nginx-http.conf`, `runtime.env.example`, and old release images belong to the
Firebase-backed rollback deployment. Do not run the new source through them.

## Verification and packaging

The GitHub workflow checks the frontend, backend, Python service, Android build,
and Chromium/WebKit browser flows. All four PostgreSQL integration suites run
against separate disposable databases. The workflow produces a source archive,
production website archive, commit identifier and SHA-256 manifest. It does not
publish a website or hold server credentials. A green run means the inputs passed
CI; use the release procedure below to make them live.

For a preview, build the website with `VITE_API_BASE_URL`, `VITE_MEDIA_API_URL`,
`VITE_NATIVE_API_BASE_URL`, `VITE_NATIVE_MEDIA_API_URL`, and `VITE_APP_BASE_URL`
set to its HTTPS origin. Production uses `https://gotohaevn.com` for all five.
Keep Firebase App Check and push variables unset for this runtime. Existing native
builds that use the old API require a newly built application before that API can
be retired. Preserve any published Android App Links metadata; do not invent a
release signing fingerprint.

Native Google sign-in uses the existing Capacitor plugin with `skipNativeAuth`
and exchanges its Google ID token for a local HAEVN session. The server verifies
the provider token and preserves the imported Google account's user ID. Device
verification remains required: `android/app/google-services.json` is currently
absent and must be restored from the existing Android app configuration, with its
existing signing registration and the same web OAuth client used by the server.
No iOS project is present in this checkout. These SDK files do not require a new
billing account; do not treat an Android compile check as a successful device login.

## Go/no-go preflight

`execution/cutover_preflight.py` performs read-only checks from any machine:
DNS against the VPS address, TLS validity and expiry, API readiness, media
health, hidden `/internal/` routes, cache headers for the entry HTML, hashed
assets and service worker, and (with `--check-google-oauth`) whether Google
accepts the origin's `/api/auth/callback/google` redirect. It exits non-zero
on any failure and prints no secrets.

```powershell
# Preview (before cutover)
python execution/cutover_preflight.py --origin https://haevn-preview.srv1306301.hstgr.cloud --check-google-oauth
# Production (after DNS change)
python execution/cutover_preflight.py --origin https://gotohaevn.com `
  --hostnames gotohaevn.com www.gotohaevn.com --expected-host srv1306301.hstgr.cloud --check-google-oauth
```

Status recorded 2026-11-28: preview passed all infrastructure checks, but Google
still returned `redirect_uri_mismatch` for the preview callback.
`gotohaevn.com` and `www` still resolve to Firebase Hosting (`199.36.158.100`)
and serve the September 6 release. The Firebase apex certificate is now valid.

The preflight complements, and does not replace, `smoke_local.py` and real
parent/child sign-in on devices.

### Preview release record — 2026-11-28

- Release `20261128-local-04`, source commit `7f2e27e` (CI run 46125390518
  green, including PostgreSQL suites, Android build and browser flows).
- Images `haevn-api:20261128-local-04` (`e7daccec1b17`, better-auth 1.7.28) and
  `haevn-media:20261128-local-04` (`32495aba0841`, yt-dlp 2026.11.23).
- Website `/opt/haevn/web/20261128-preview-04`, entry asset `index-vN6att-8.js`.
- Pre-deploy backup `/opt/haevn/backups/local/20261128T081912Z`. Previous Nginx
  file kept at `/opt/haevn/nginx-haevn-preview.before-20261128-local-04.conf`.
- Rollback: `HAEVN_RELEASE=20260909-local-03 docker compose -f compose.local.yml up -d --no-build --wait`
  from `/opt/haevn/releases/20260909-local-03/deploy/hostinger`, restore the saved
  Nginx file, `nginx -t`, reload.
- Verified: preflight infrastructure checks, `smoke_local.py` (all six checks,
  cleanup complete), and the new `/api/auth/error` page. Google OAuth still
  returned `redirect_uri_mismatch`.
- Observed: the legacy Firebase-backed `haevn-api-1` container (production API
  for `gotohaevn.com`) has reported unhealthy for about five weeks because its
  Firestore readiness check times out.

## Initial migration and cutover

1. Back up the old release, runtime secrets, media and database. Export Firebase
   users and all nested documents using `functions/scripts/export-legacy.cjs`
   inside the old authenticated container. Its `--output` must be an absolute,
   private path outside the source checkout. Keep the project's private Firebase
   scrypt hash configuration separately; never commit it.
2. Create an isolated PostgreSQL destination. Import with
   `node scripts/import-legacy.cjs --input /protected/export.json --import` inside
   the candidate API image, then run it again without `--import` to verify.
   Imports require an empty destination. They preserve account identifiers,
   provider identifiers and password hashes. Existing password hashes upgrade
   after successful sign-in. Never overwrite an established live destination.
3. Configure the existing OAuth client with the preview and production redirect
   URIs ending in `/api/auth/callback/google`; preserve the old Firebase callback.
   Test real Google sign-in, especially for a Google-only family owner. No Cloud
   billing setup is needed for the OAuth redirect change.
4. Build immutable API/media image tags using `HAEVN_RELEASE=<release>` and the
   local compose file. Start with `up -d --no-build --wait`. Point preview Nginx
   at that release's website. Verify `/api/ready`, `/api/haevn/health`, login,
   browser edits and reloads. Run `python /app/smoke_local.py --api-base <origin>`
   inside the media container. It uses disposable accounts and a generated video,
   then deletes only its own fixture family through the application API.
5. Configure an outbound email sender and verify password recovery and email
   verification before treating those features as available. Without a sender,
   the app reports them unavailable. Do not send test mail to real users without
   authorization. Cross-device push is not configured by this migration.
6. Obtain certificates for the apex and `www` before changing web DNS. DNS-01 can
   issue the first certificate without interrupting the old site. A certificate
   issued manually is **not automatically renewable** until the renewal method
   has been reconfigured and tested after the domain points to Hostinger.
7. Briefly freeze writes on the old deployment, export again and reconcile any
   changes into a fresh verified destination. Stop any preview writes first.
   Keep the old deployment available for rollback. Never let both databases
   independently accept real family writes during propagation.
8. Set `AUTH_BASE_URL`, `APP_BASE_URL`, and `MEDIA_PUBLIC_BASE_URL` to production;
   install the production web build and Nginx configuration. Change only the
   Namecheap apex A record and `www` web record to Hostinger. Preserve mail,
   verification and other unrelated DNS records. Confirm both public HTTPS
   hostnames, login, saved edits, media ranges and certificate coverage.
9. Reconfigure the certificate to the existing ACME webroot and verify a dry run:
   `certbot reconfigure --cert-name gotohaevn.com --webroot -w /var/www/haevn-acme`.
   Ensure the Certbot timer is enabled and the deployment hook reloads Nginx.
   Remove only the two temporary certificate TXT records after issuance.
10. Record the active commit, image IDs, web hash, Nginx config and database
    backup. Enable the private backup timer and perform an isolated restore test.

## Subsequent updates and rollback

Before updating, make a verified backup, upload the exact CI artifacts, check
their hashes, and create new release directories and image tags. Never overwrite
an existing release. Start the new application, validate readiness, test the
preview and then change Nginx to the new web root. Compare the live HTML and
service worker with the selected artifact. Entry HTML must use `no-cache,
no-store, must-revalidate`; hashed assets may be immutable. A local Git save or
green CI run alone does not publish the website.

After PostgreSQL accepts real writes, rollback normally means using an earlier
compatible **local** API image and web build against the current PostgreSQL data.
Changing DNS back to the Firebase site would lose visibility of new local writes.
A cross-backend rollback therefore needs a write freeze and explicit data
reconciliation; preserve both sources until that is complete. Do not delete the
old Google project, credentials, media or Docker volumes merely because preview
checks passed. Restores are performed into a separate database first and verified
before any production target is replaced.
