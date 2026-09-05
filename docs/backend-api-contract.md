# HAEVN client/backend API contract

The browser reads the API origin from `VITE_API_BASE_URL`. An empty value means
same-origin requests, which is the production web default. A native build uses
`VITE_NATIVE_API_BASE_URL` instead. Protected requests send `Authorization:
Bearer <Firebase ID token>` and JSON bodies.

User-facing links use `VITE_APP_BASE_URL` (production:
`https://gotohaevn.com`) so copied child credentials, email-verification
continuations, and invitations never expose a Capacitor `localhost` origin.
When App Check is configured, API requests also send its current token in
`X-Firebase-AppCheck`.

Errors should use `{ "code": "stable_code", "message": "Safe message" }` with
an appropriate HTTP status. The backend must derive caller identity and family
permissions from the verified ID token rather than trusting identifiers alone.

## Child sessions

`POST /api/child-sessions` is the only unauthenticated child-login exchange. It
accepts `{ "firstName": "parent-created name", "pin": "123456" }`. Both values
are required: a PIN alone does not identify a child, and no session can exist
until a parent has created the child profile. Names are trimmed, repeated
whitespace is collapsed, and matching is case-insensitive. The server performs a
keyed HMAC lookup over that normalized name plus PIN; it does not query a
client-readable PIN document or store the raw PIN in the normalized model.

New credentials are generated as six digits. The endpoint also accepts four- or
five-digit PINs so profiles migrated from the legacy model remain usable. A
successful response contains a Firebase custom token whose claims bind the
session to the family, child, role, and current credential version. PIN reset,
rename, suspension, and deletion invalidate old credentials; reset and
suspension also remove that child's registered notification tokens.

`POST /api/families/:familyId/children` and
`POST /api/families/:familyId/children/:childId/pin` are parent-only. They return
the newly generated raw PIN once so the parent can deliver it to the child. There
is no PIN-retrieval endpoint; losing it requires a reset, which replaces the HMAC
lookup, increments the credential version, revokes refresh tokens, and removes
the child's registered notification tokens.

## Family invitations

`POST /api/invitations` creates a single-use, expiring invitation and attempts
email delivery.

```json
{
  "familyId": "family-id",
  "email": "adult@example.com",
  "familyName": "The Family",
  "relationship": "Grandma",
  "expiresInHours": 72
}
```

```json
{
  "invitationId": "invite-id",
  "inviteUrl": "https://gotohaevn.com/?invite_token=opaque-token",
  "expiresAt": "2026-09-03T12:00:00.000Z",
  "deliveryStatus": "sent"
}
```

`deliveryStatus` is `sent`, `pending`, or `failed`. A `failed` response still
contains a valid secure URL so the owner can use the mail client fallback. If
the backend cannot be reached, the client deliberately does not create an
unsigned family-id invitation.

`GET /api/invitations/:token` is the unauthenticated inspection endpoint,
`POST /api/invitations/:token/accept` is the authenticated transactional
exchange, and `DELETE /api/invitations/:token` revokes an invitation. Tokens are
stored only by SHA-256 hash in `familyInvites/{tokenHash}`, are bound to the
invited normalized email, and expire server-side. Only one current invitation is
tracked for a family/email pair at
`activeFamilyInvites/{sha256(familyId + NUL + normalizedEmail)}`; creating a
replacement revokes the previous token. Exchange and revocation clear that
active pointer transactionally when it still points at the affected token.

## Push devices

`POST /api/notifications/devices` associates an FCM registration token with the
authenticated family member:

```json
{
  "token": "fcm-registration-token",
  "platform": "web",
  "permission": "granted",
  "userAgent": "browser user agent"
}
```

It returns `{ "registered": true }`. The token itself is stored only in the
server-owned family record
`families/{familyId}/notificationTokens/{sha256(token)}`. A global
`notificationTokenOwners/{sha256(token)}` document records its current family,
member, and Firebase UID so registering the same device for another family can
atomically move ownership and delete the old family record.

`DELETE /api/notifications/devices` with `{ "token": "..." }` removes the
association and matching ownership pointer and returns HTTP 204; it rejects an
attempt to delete another account's family token. Fan-out revalidates live
membership, removes stale or provider-invalid family token records, and removes
the ownership pointer for provider-invalid tokens. The service worker and native
listener consume a push payload containing `title`, `body`, and optional `data`
fields; `data.link` drives notification-tap routing.

## Owner account and family deletion

`DELETE /api/families/:familyId/account` accepts
`{ "confirmation": "exact family name" }`; the literal `DELETE` is also
accepted. The authenticated caller must be the current `ownerId` and an active
owner member. The endpoint returns `other_adults_present` without deleting the
family when another active adult remains, so those accounts can be removed or
handled first.

An accepted request first sets `deletionPending` and creates a backend-only,
expiring retry marker. Firestore, Storage, Functions, invitation acceptance, and
the media service reject new family activity while quarantined. Cleanup uses
explicit, capped collection scans and bounded batches—never an unbounded
recursive delete—to remove child credentials and Auth users, invitations,
notification tokens/ownership, stored media, normalized and legacy family
documents, and user mappings. The adult owner's Firebase Auth user is removed
last. `{ "deleted": true }` is sent only after the workflow completes; errors
remain retryable and must never be presented as success by the client.

## Owner family-content reset

`DELETE /api/families/:familyId/content` is owner-only and accepts a stable
per-action idempotency key:

```json
{ "confirmation": "RESET", "requestId": "4e6d8fb4-4b11-4df7-94fc-4212cb449774" }
```

The client must reuse that UUID when retrying the same reset. The server first
increments `families/{familyId}.contentGeneration` and sets
`contentResetInProgress`, `contentResetStartedAt`, and a backend worker lease in
one transaction. It then removes videos, wishes, subscriptions, playback,
usage, and stored media in bounded batches while retaining family members and
their credentials. Parental controls are restored to defaults with the new
generation, and the retained legacy `data/appData` rollback aggregate is
overwritten with empty content/history arrays. Client writes to that legacy
document are permanently denied. Only after every step succeeds does a
transaction clear the active
marker and set `contentResetAt`; the response is
`{ "reset": true, "contentGeneration": 4 }`.

A retry with the same `requestId` resumes the same generation after a handled
failure (the exiting worker releases only its own lease), after an uncertain
worker lease expires, or returns the already completed result. It never
increments the generation twice. A live worker returns
`content_reset_in_progress` with a `retryAfterSeconds` detail; a different
request cannot replace the active one.

## Content-generation write contract

Legacy families with no generation field are generation `0`. Parent and child
session family objects expose `contentGeneration` and
`contentResetInProgress`. Every video, wish, subscription, playback, usage, and
controls document created or changed by the v2 client carries that captured
generation. Firestore rules reject direct creates/updates when the reset marker
is active or the submitted generation differs from the live family generation.

Direct Firestore deletes are denied for videos, wishes, and subscriptions.
Parents delete them through these authenticated transaction endpoints with the
strict body `{ "contentGeneration": 4 }`:

- `DELETE /api/families/:familyId/videos/:videoId`
- `DELETE /api/families/:familyId/wishes/:wishId`
- `DELETE /api/families/:familyId/subscriptions/:subscriptionId`

They return `{ "deleted": true, "contentGeneration": 4 }`; deleting an already
absent current-generation record returns `deleted: false`. The transaction
rechecks the family marker/generation and the existing record generation before
deleting, so an offline generation-3 delete cannot remove a generation-4 record
that reused the same ID.

`GET /api/families/:familyId/playback/status` returns the current
`contentGeneration`. Both
`POST /api/families/:familyId/playback/progress` and
`PUT /api/families/:familyId/videos/:videoId/interaction` require that value in
their JSON body. Progress also requires its original ISO `occurredAt`. A queued
pre-reset progress event receives `stale_playback_event` instead of recreating
usage/playback history. All playback commits read the family root in the same
transaction as their writes.

## AI proxy

Provider credentials and prompts stay on the backend. All endpoints require an
active family membership and consume both a per-member quota (20 requests per
10 minutes) and family quota (200 requests per hour), stored in backend-only
`apiRateLimits`. Requests have endpoint-specific input limits, Gemini calls time
out after 25 seconds, configured safety categories block at the low threshold,
and output is parsed/validated before use.

- `POST /api/ai/summarize`, body `{ "content": "..." }`, response `{ "summary": "..." }`.
- `POST /api/ai/description`, body `{ "title": "..." }`, response `{ "description": "..." }`.
- `POST /api/ai/recommendations`, body `{ "wishText": "...", "limit": 3 }`, response `{ "recommendations": [{ "videoId": "...", "title": "..." }] }`.
- `POST /api/ai/chat`, body `{ "videoTitle": "...", "videoSummary": "...", "chatHistory": [{ "author": "user", "text": "..." }], "userQuestion": "..." }`, response `{ "answer": "..." }`.

`GEMINI_API_KEY` is a Functions secret and `GEMINI_MODEL` is non-secret runtime
configuration. If the key is absent the API returns `ai_not_configured`; upstream
or empty safe responses are returned as stable 5xx/422 errors. Recommendation
video IDs are checked against YouTube oEmbed before being returned. Chat history
is supplied by the caller for the request and is not persisted by these routes.

## Channel subscriptions

`POST /api/subscriptions/resolve` accepts `{ "channelUrl": "https://..." }` and
returns canonical public metadata. YouTube is the only provider currently
accepted because it is the only implemented feed importer:

```json
{
  "name": "Channel name",
  "avatarUrl": "https://...",
  "description": "...",
  "platform": "youtube",
  "externalChannelId": "provider-id",
  "canonicalUrl": "https://...",
  "feedUrl": "https://..."
}
```

`POST /api/families/:familyId/subscriptions/:subscriptionId/refresh` with
`{ "contentGeneration": 4 }` refreshes
metadata and imports new YouTube Atom entries for the subscription's active,
unsuspended child recipients. If the subscription has a `recipientIds` array,
the importer intersects it with the currently active children; otherwise every
active child in the family receives the imported items.

Refresh returns `subscription_requires_clean_media` while Strict Privacy is
enabled. Imported feed items use provider playback, so HAEVN refuses to deliver
them in a mode that requires a private clean stream instead of creating an
unplayable child library.

```json
{
  "subscription": {
    "id": "UC-provider-channel-id",
    "platform": "youtube",
    "feedUrl": "https://www.youtube.com/feeds/videos.xml?channel_id=UC-provider-channel-id",
    "lastRefreshedAt": "2026-08-31T12:00:00.000Z"
  },
  "videosImported": 3,
  "refreshedAt": "2026-08-31T12:00:00.000Z",
  "contentGeneration": 4
}
```

`videosImported` is the number committed during this request, not the number
returned by the provider. Repeating a refresh returns zero unless the feed has
new source video IDs. Imported records use deterministic document IDs and are
also deduplicated against existing `sourceVideoId` values, so a manually shared
copy is not imported again.

The endpoint enforces family-parent membership. Outbound feed access accepts
only HTTPS `youtube.com/feeds/videos.xml?channel_id=...` URLs, follows at most
two redirects through the same validator, has an eight-second total timeout,
requires an XML response, reads at most 512 KB, and parses at most 30 entries.
Provider URLs and thumbnails in Atom XML are ignored; canonical YouTube and
YouTube-nocookie URLs are constructed from validated video IDs.

The importer captures the generation before provider I/O and rechecks it in
both the video-import and subscription-update transactions. The hourly worker
passes the subscription document's captured generation into the same path.
Delayed wish/video/subscription notification triggers compare the event
generation to the live family generation and suppress notifications during a
reset, deletion quarantine, or generation mismatch.
