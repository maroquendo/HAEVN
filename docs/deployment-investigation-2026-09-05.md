# Deployment investigation — September 5, 2026

## Current outcome — September 6, 2026

The owner selected the existing Hostinger VPS. The active design and operational
instructions are now in [Hostinger operations](hostinger-operations.md): Node API
and private local media at `https://haevn-api.srv1306301.hstgr.cloud`, with static
Firebase Hosting, Authentication, and Firestore. The default Firestore database
was created in `us-central1` and reports `freeTier: true`; billing remains
disabled. The GitHub `production` environment, main-only deployment policy, and
short-lived Workload Identity Federation identity are now configured.

The updated website is now live at `https://www.gotohaevn.com` and the Firebase
default hostname. Hosting version `58afc97e4f832fed` was released at September 6,
15:34:28 UTC, serving `/assets/index-6KdVGl4m.js`. Hosted index/service worker
bytes match the local build, root query links work, API/media paths return 404,
and the homepage explicitly prevents stale caching.

The verified backend release is `20260906-hostinger-04`; both services have valid
HTTPS and healthy readiness responses. All six Firestore indexes are ready.
A live disposable-family test passed actual parent/child login, private signed
playback, suspension/unassignment denial, and generation-safe reset/deletion.
All test data was cleaned up. Source is saved on GitHub main.

The remaining domain issue is the apex `gotohaevn.com` certificate. Authoritative
and Google public DNS return only the correct A record and verification TXT,
but Firebase still reports an old DNS check with `HOST_CONFLICT` and
`CERT_EXPIRED`. HTTPS validation still fails there; use the working `www` URL.
Namecheap's session expired before adding a proposed API subdomain, so the
backend uses Hostinger's existing hostname and requires no new Namecheap record.

The frontend and manual static-release workflow target the Hostinger backend.
The source changes passed 190 frontend tests, TypeScript, and production build;
29 affected tests and the build were rerun after selecting the final backend
hostname. Publication and live application verification are now recorded above.

The findings and recovery order below are the September 5 investigation record.
They describe the old release and the then-unprovisioned Google Cloud design;
they are not current provisioning instructions. In particular, the absent
production environment and unavailable Firestore findings have been superseded,
and the active client requires the Hostinger API rather than deployed Functions.

## Original investigation record

The current source changes existed on disk but were absent from GitHub and
production when this investigation started. The earlier audit tested local
source; it did not publish a release.

## Verified findings

- Local `main` and remote `main` both pointed to `b232b0f` (August 16). Recent
  application changes were uncommitted, including the new backend, rules,
  migration scripts, and Firebase deployment workflow.
- The latest application deployment failed at **Run Automated Tests**:
  <https://github.com/maroquendo/HAEVN/actions/runs/31967727429>.
  Its committed workflow targeted GitHub Pages. GitHub's separate Pages build
  succeeded, but that does not establish a Firebase release.
- `https://gen-lang-client-0636949609.web.app/` returned HTTP 200 with
  `Last-Modified: Sat, 06 Jun 2026 05:49:15 GMT` and JavaScript asset
  `index-1IckwWH5.js`. The September 5 local build used `index-CtvU4Wwq.js`.
- `https://www.gotohaevn.com/api/health` returned the same old HTML instead of
  JSON. The current application's same-origin backend route is not available
  through that live host.
- DNS for `www.gotohaevn.com` pointed to the Firebase Hosting hostname. Apex DNS
  returned `199.36.158.95` and `199.36.158.100`; apex HTTPS requests failed, and
  apex HTTP returned an unknown-domain error. Verify the apex custom-domain
  association and required records in Firebase before changing DNS. Authoritative
  nameservers were `dns1.registrar-servers.com` and `dns2.registrar-servers.com`.
- GitHub had only the `github-pages` environment. The new workflow's
  `production` environment and its variables were absent, and no repository
  variables were listed.
- Firebase management requests failed with HTTP 401. Google Cloud commands
  failed refreshing the configured account with `invalid_grant`. Production
  resource, secret, and migration state could not be verified with that access.

### Findings after restoring Google Cloud sign-in

Sign-in for the existing HAEVN account was restored. Firebase REST calls using
the Google Cloud token also require `x-goog-user-project` set to the HAEVN project;
without that quota-project header they fail even when the account is authorized.
Never print or save access tokens in investigation output.

- Firebase confirms the last Hosting release was June 6 at 05:49:15 UTC,
  version `d0aeecc88c73ab57`. Its only rewrite serves `index.html` for every path.
- `gotohaevn.com` is registered but has `HOST_CONFLICT` and `CERT_EXPIRED`.
  Its certificate expired August 13, 2026. Firebase explicitly requires removing
  apex A record `199.36.158.95`, retaining `199.36.158.100`, and adding apex TXT
  `hosting-site=gen-lang-client-0636949609`. Preserve unrelated records.
- `www.gotohaevn.com` has an active host association and certificate.
- The HAEVN project has **billing disabled**. The enabled API inventory excludes
  Cloud Firestore, Cloud Functions, and Secret Manager. Cloud Run has no services
  in `us-central1`; the expected Firebase media bucket is absent (the bucket list
  contains only an AI Studio bucket). The backend described in the local source
  has therefore not been provisioned as configured.
- Enabling billing requires the owner's selection/authorization of a billing
  account. No billing account was attached and no paid backend was provisioned
  during this investigation. Firestore data/migration state remains unverified
  while its API is disabled; do not assume existing family data is empty.

### DNS correction completed

After the owner signed in to Namecheap, the obsolete apex A record
`199.36.158.95` was changed to an apex TXT record containing
`hosting-site=gen-lang-client-0636949609`. The correct A record
`199.36.158.100`, the `www` CNAME, and the existing email SPF record were retained.
Namecheap confirmed the saved record; direct queries to its authoritative DNS
server confirmed both the single correct A address and the new TXT value.
The immediate HTTPS check still failed certificate validation, so certificate
renewal/propagation must be verified separately. This DNS repair does not publish
the saved application update and did not enable billing.

## Local verification during this investigation

Frontend tests passed (181 tests in 28 files), `npx tsc --noEmit` passed, and the
production build passed. The build reproduced `index-CtvU4Wwq.js`; its existing
large-bundle advisory remains. A credential-pattern scan of the candidate source
files found no private-key or supported secret-token patterns. Ignored local
credentials and build output are excluded from the source checkpoint.

## Recovery order

1. Preserve the full source on a recovery branch, including previously untracked
   backend files. Keep credentials, local environment files, build output, and
   generated caches excluded. A source checkpoint is not a deployment.
2. Restore Google Cloud and Firebase authentication. Inspect the existing
   Firebase custom domains, Functions, Cloud Run service, secret **names**, and
   Firestore migration state without exposing credentials or family records.
3. Repair the apex-domain configuration based on Firebase's actual requirements.
   Configure the production deployment identity and workflow variables. A web
   release does not require inventing an Android signing fingerprint.
4. Follow `production-readiness.md`: export Firestore, review a dry run, and
   coordinate the required privacy/credential migration before deploying the
   normalized-data client and rules. The login pepper must match the backend.
5. Deploy the compatible backend, rules, and web release. Confirm that health
   routes return JSON and that hosted asset hashes match the release. Verify
   actual adult and child sign-in, saved data, and playback.

Do not publish only the new static bundle over the old deployment: the current
client requires the Functions API and normalized Firestore data. Refreshing a
browser cannot make an unpublished release appear.
