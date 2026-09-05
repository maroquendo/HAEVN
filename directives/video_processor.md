# Directive: Clean Video Processing & Isolated Playback

## Goal
Process supported shared video links (YouTube, Instagram, TikTok, Twitter/X,
Facebook), extract metadata, and download/transcode private MP4s for isolated
playback by authorized child profiles. Avoid provider player controls, comments,
links, and recommendations in Strict Privacy mode. A downloaded video can still
contain embedded promotions or unsuitable content; processing is not a content
safety certification or a guarantee that every advertisement is removed.

## Inputs
- `url`: The raw video URL or share intent string (e.g. from Android share sheet).
- `family_id`: The ID of the family receiving the shared video; the server verifies membership independently.
- `contentGeneration`: The current non-negative family content generation, required for authenticated extract/download/playback-URL requests.
- `recipients`: Active child IDs selected by the parent for the saved video record. These are not a download API field; application writes enforce sharing permissions and child playback checks the saved recipients.
- A valid Firebase ID token for authenticated operations, plus App Check when enforcement is enabled.

## Tools
- `execution/server.py`: FastAPI server; local default port 9123, overridable by `PORT`. The production container uses port 8080.
  - Endpoint `POST /api/haevn/extract-url`: Parses supported URLs from `{text}`.
  - Endpoint `POST /api/haevn/extract`: Returns clean title, description, duration, and thumbnail.
  - Endpoint `POST /api/haevn/download`: Accepts `{url, family_id, contentGeneration, upload_to_firebase}` and invokes bounded `yt-dlp` + `ffmpeg` processing. Authenticated production uses durable cloud storage.
  - Endpoint `POST /api/haevn/media-url`: Accepts `{media_reference, video_id, contentGeneration}` and returns a refreshed short-lived playback URL after family, generation, and saved-video authorization checks.
  - Endpoint `GET /media/{family_id}/{filename}`: Family-scoped local streaming with HTTP 206 range support and signed URL/authentication checks. Cloud deployments normally stream from the signed Storage URL instead.
- `services/mediaApi.ts`: Frontend authenticated media calls and playback URL refresh.
- `execution/DEPLOYMENT.md`: Deployment, resource limits, CORS, quotas, and required secrets/IAM.

## Outputs
- H.264/yuv420p video and AAC audio in a fast-start MP4, suitable for the Android/iPad browser playback path; verify actual devices before release.
- Production objects at `families/{familyId}/media/{filename}.mp4` in the configured Cloud Storage bucket. A stable `mediaReference` identifies the object; short-lived signed URLs are refreshed for playback. Local development defaults to `execution/media/{family_id}/`; the container's `/tmp/haevn-media` is ephemeral and not authoritative storage.
- Clean playback in HAEVN after processing succeeds. Metadata/downloads can fail or take time; the UI must surface progress, errors, and retry rather than promise instant playback.

## Edge Cases
- **Messy Android Share Text**: If a provider shares text like *"Check out this video: https://youtu.be/dQw4w9WgXcQ?si=123"*, `sanitize_url` extracts the URL and trims trailing punctuation. It does not strip tracking parameters; `validate_media_url` separately checks the HTTPS host and video path.
- **Short Links / Redirects**: Accept only the HTTPS provider hosts supported by server URL validation; `yt-dlp` resolves supported short links. Unsupported, restricted, deleted, or unavailable videos must return a handled error.
- **Sponsor Removal**: The first download attempt requests SponsorBlock removal. If that attempt fails within the shared deadline, the server retries without SponsorBlock. Missing segment coverage and the fallback mean embedded sponsorships can remain; parents must review the result.
- **Strict Privacy / Offline**: Strict Privacy defaults to enabled for new/default controls; saved explicit `false` remains honored. In strict mode, unavailable clean media fails closed with an error/retry state, not a provider embed. A valid authorized local cache may support offline playback; cache loss is recoverable and never replaces the authoritative database.
- **Reset / Revocation**: Every authenticated media operation checks the captured `contentGeneration`; a family reset, removal, or stale generation must stop new work/URL issuance. A child's URL refresh must also verify that the saved video is assigned to that child.
- **Comments**: Children cannot read/write adult notes. Notes are stored in `families/{familyId}/videoNotes/{videoId}`, not on child-readable video records; migrate existing embedded comments before deploying the matching rules/client.
